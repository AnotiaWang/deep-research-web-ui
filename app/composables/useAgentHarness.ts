import { computed, shallowReactive, type ComputedRef } from 'vue'
import type { AgentLoopController } from '~~/lib/agent/loop'
import type { AgentTransport } from '~~/lib/agent/transport'
import { isExcludedSource, searchPlanKey } from '~~/lib/core/research-blackboard'
import type {
  AgentToolCall,
  AssistantMessagePart,
  ResearchGraphNode,
  ResearchThread,
  ThreadMessage,
  UserMessageKind,
} from '~~/shared/types/agent-thread'
import { isAiApiKeyRequired } from '~~/shared/utils/ai-model'
import { createRuntimeId } from '~~/shared/utils/id'
import { normalizeReadableUrl } from '~~/shared/utils/source-url'
import { useAccessPassword } from '~/composables/useAccessPassword'
import { useThreadsStore } from '~/stores/threads'
import { prepareResumeContext } from '~/utils/thread-migration'

export interface AuditedSourceItem {
  url: string
  title?: string
  domain: string
  publishedAt?: string
  readStatus: 'full_page' | 'excerpt_only' | 'unread'
  verifiedCount: number
  firstLearningIndex?: number
  sourceNodeIds: string[]
}

export interface BudgetUsage {
  usedSearches: number
  maxSearches: number
  usedReads: number
  maxReads: number
  verifiedLearnings: number
}

export interface ClarificationAnswerPayload {
  requestId: string
  answers: Array<{ questionId: string; selectedOptions: string[]; customText: string }>
  skipped?: boolean
}

export interface AgentHarness {
  activeThread: ComputedRef<ResearchThread | undefined>
  isRunning: ComputedRef<boolean>
  hasResumableCheckpoint: ComputedRef<boolean>
  budgetUsage: ComputedRef<BudgetUsage>
  auditedSources: ComputedRef<AuditedSourceItem[]>
  streamingReportMarkdown: ComputedRef<string>
  sendOrQueue(
    text: string,
    options?: { kind?: Exclude<UserMessageKind, 'clarification'>; onAccepted?: () => void },
  ): Promise<void>
  submitClarification(payload: ClarificationAnswerPayload): Promise<void>
  editQueuedSteering(id: string, content: string): Promise<void>
  removeQueuedSteering(id: string): Promise<void>
  interruptAndSteer(queueItemId?: string): Promise<void>
  stop(): Promise<void>
  resumeFromCheckpoint(): Promise<void>
  retryLastStep(): Promise<void>
  retryGraphNode(nodeId: string): Promise<void>
  requestSourceRead(url: string, title?: string): Promise<void>
}

type ThreadStore = ReturnType<typeof useThreadsStore>
type Clarification = Extract<AssistantMessagePart, { type: 'clarification' }>
type RunningThread = { controller: AgentLoopController; commands: number; flushReport: () => void }
const SKIP_CLARIFICATION = 'Skip clarification and continue with the existing research request.'
const REPORT_PUBLISH_INTERVAL_MS = 16

export function readClarificationReply(
  clarification: Clarification,
  reply?: ThreadMessage,
): Pick<ClarificationAnswerPayload, 'answers' | 'skipped'> | undefined {
  if (
    !clarification.answered ||
    clarification.supersededBySteering ||
    reply?.role !== 'user' ||
    reply.kind !== 'clarification' ||
    (reply.replyToRequestId && reply.replyToRequestId !== clarification.requestId)
  )
    return
  const content = reply.content.trim()
  if (content === SKIP_CLARIFICATION) return { answers: [], skipped: true }

  const blocks = content.split(/\n\n(?=Q: )/u)
  const answers: ClarificationAnswerPayload['answers'] = []
  for (const question of clarification.questions) {
    const prefix = `Q: ${question.question}\nA: `
    const block = blocks[0]
    if (!block?.startsWith(prefix)) continue
    blocks.shift()
    let customText = block.slice(prefix.length)
    const selectedOptions: string[] = []
    const options = [...(question.options ?? [])]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)
    while (customText && question.kind !== 'text') {
      const option = options.find(
        (value) => customText === value || customText.startsWith(`${value}; `),
      )
      if (!option || selectedOptions.includes(option)) break
      selectedOptions.push(option)
      customText = customText.slice(option.length + 2)
      if (question.kind === 'single') break
    }
    if (selectedOptions.length || customText)
      answers.push({ questionId: question.id, selectedOptions, customText })
  }
  if (!blocks.length && answers.length) return { answers, skipped: false }
}

const workspaces = new WeakMap<
  ThreadStore,
  {
    runs: Map<string, RunningThread>
    reportDrafts: Map<string, { callId: string; markdown: string }>
    pendingClarifications: Set<string>
    creation?: Promise<ResearchThread>
  }
>()

function collectAuditedSources(
  discoveredSources: ResearchThread['blackboard']['discoveredSources'],
  learnings: ResearchThread['blackboard']['learnings'],
  nodes: ResearchGraphNode[],
): AuditedSourceItem[] {
  const sources = new Map<string, AuditedSourceItem>()
  function getSource(url: string, nodeId: string, title?: string, publishedAt?: string) {
    const normalized = normalizeReadableUrl(url)
    if (!normalized) return
    let source = sources.get(normalized)
    if (!source) {
      source = {
        url: normalized,
        title,
        domain: new URL(normalized).hostname,
        publishedAt,
        readStatus: 'unread',
        verifiedCount: 0,
        sourceNodeIds: [],
      }
      sources.set(normalized, source)
    }
    source.title ||= title
    source.publishedAt ||= publishedAt
    if (!source.sourceNodeIds.includes(nodeId)) source.sourceNodeIds.push(nodeId)
    return source
  }
  for (const { url, sourceNodeId, title, publishedAt, read } of discoveredSources) {
    const source = getSource(url, sourceNodeId, title, publishedAt)
    if (source && read) source.readStatus = 'full_page'
  }
  for (const node of nodes) {
    for (const { url, title, publishedAt, sourceType } of node.discoveredSources ?? []) {
      const source = getSource(url, node.id, title, publishedAt)
      if (source && sourceType === 'page') source.readStatus = 'full_page'
    }
    for (const index of node.learningIndices) {
      const learning = learnings[index - 1]
      if (learning) getSource(learning.url, node.id, learning.title)
    }
  }
  for (const [index, learning] of learnings.entries()) {
    const source = getSource(learning.url, learning.sourceNodeId, learning.title)
    if (!source) continue
    if (learning.evidence) {
      source.verifiedCount++
      source.firstLearningIndex ??= index + 1
    }
    if (learning.evidence?.sourceType === 'page') source.readStatus = 'full_page'
    else if (learning.evidence?.sourceType === 'search-result' && source.readStatus === 'unread')
      source.readStatus = 'excerpt_only'
  }
  return [...sources.values()]
}

function lastClarification(thread: ResearchThread): Clarification | undefined {
  for (let index = thread.messages.length - 1; index >= 0; index--) {
    const message = thread.messages[index]
    if (message?.role !== 'assistant') continue
    const pending = message.parts.find(
      (part): part is Clarification =>
        part.type === 'clarification' && !part.answered && !part.supersededBySteering,
    )
    if (pending) return pending
  }
}

function retryNodeCall(thread: ResearchThread, node: ResearchGraphNode): AgentToolCall | undefined {
  if (node.status !== 'error' && node.status !== 'interrupted' && node.status !== 'no_evidence')
    return
  const callId = createRuntimeId()
  const parentNodeId = node.parentId ?? thread.blackboard.anchorNodeId
  const researchGoal = node.researchGoal || node.label
  if (node.kind === 'read' && node.readUrls?.length) {
    return {
      callId,
      toolName: 'read_sources',
      args: { urls: node.readUrls, researchGoal, parentNodeId },
    }
  }
  if (node.kind !== 'search') return
  return {
    callId,
    toolName: 'research_search',
    args: {
      tasks: [{ ...(node.searchPlan ?? { query: node.label, researchGoal }), parentNodeId }],
    },
  }
}

/** A user-selected retry goes through the normal loop and checkpoints as a new tool call. */
function transportWithRetry(transport: AgentTransport, toolCall: AgentToolCall): AgentTransport {
  let pending = true
  return {
    async *runTurn(request) {
      if (!pending) {
        yield* transport.runTurn(request)
        return
      }
      pending = false
      yield { type: 'tool-call', toolCall }
      yield {
        type: 'turn-complete',
        result: {
          text: '',
          reasoning: '',
          toolCalls: [toolCall],
          finishReason: 'tool-calls',
          resolvedMode: request.mode === 'json' ? 'json' : 'tools',
        },
      }
    },
    runTool: (request) => transport.runTool(request),
  }
}

export function useAgentHarness(notifyWarning?: (message: string) => void): AgentHarness {
  const store = useThreadsStore()
  const runtimeConfig = useRuntimeConfig()
  const configStore = useConfigStore()
  const { locale, t, te } = useI18n()
  const transportContext = runtimeConfig.public.serverMode
    ? {
        access: useAccessPassword(),
        accessDeniedMessage: () => t('accessPassword.denied'),
        searchProvider: configStore.config.webSearch.provider,
      }
    : { nuxt: useNuxtApp() }
  let agentRuntime: ReturnType<typeof loadRuntime> | undefined

  async function loadRuntime() {
    // Nuxt prefetches the page's direct dynamic imports. Keep the loop and its
    // tokenizer behind the transport entry so they wait for an actual run.
    const { createWorkspaceAgentTransport, loadAgentLoop } =
      await import('~/composables/useAgentTransport')
    const { createAgentLoop } = await loadAgentLoop()
    return {
      createAgentLoop,
      transport: createWorkspaceAgentTransport(runtimeConfig, configStore, transportContext),
    }
  }

  let runtime = workspaces.get(store)
  if (!runtime) {
    runtime = {
      runs: new Map(),
      reportDrafts: shallowReactive(new Map()),
      pendingClarifications: new Set(),
    }
    workspaces.set(store, runtime)
  }
  const workspace = runtime
  const { runs, reportDrafts } = workspace
  const activeThread = computed(() => store.activeThread)
  const isRunning = computed(() => activeThread.value?.status === 'running')
  const hasResumableCheckpoint = computed(() => activeThread.value?.status === 'interrupted')
  const budgetUsage = computed<BudgetUsage>(() => ({
    usedSearches: 0,
    maxSearches: 0,
    usedReads: 0,
    maxReads: 0,
    ...activeThread.value?.blackboard.budget,
    verifiedLearnings:
      activeThread.value?.blackboard.learnings.filter(({ evidence }) => evidence).length ?? 0,
  }))
  const discoveredSources = computed(() => activeThread.value?.blackboard.discoveredSources)
  const learnings = computed(() => activeThread.value?.blackboard.learnings)
  const graphNodes = computed(() => activeThread.value?.graph.nodes)
  const auditedSources = computed(() => {
    const sources = discoveredSources.value
    const findings = learnings.value
    const nodes = graphNodes.value
    return sources && findings && nodes ? collectAuditedSources(sources, findings, nodes) : []
  })
  const streamingReportMarkdown = computed(
    () => reportDrafts.get(store.activeThreadId ?? '')?.markdown ?? '',
  )

  function canRun() {
    if (configStore.isConfigValid) return true
    const { ai, webSearch } = configStore.config
    const missingAi = isAiApiKeyRequired(ai.provider) && !ai.apiKey?.trim()
    const missingSearch =
      !webSearch.apiKey?.trim() &&
      (['tavily', 'serply', 'exa', 'google-pse'].includes(webSearch.provider) ||
        (['firecrawl', 'crw'].includes(webSearch.provider) && !webSearch.apiBase?.trim()))
    const missingKey = missingAi
      ? missingSearch
        ? 'missingBothKeys'
        : 'missingAiKey'
      : missingSearch
        ? 'missingSearchKey'
        : 'invalidSetup'
    notifyWarning?.(t(`workspace.config.${missingKey}`))
    configStore.showConfigManager = true
    return false
  }

  async function run(
    thread: ResearchThread,
    action: (loop: AgentLoopController) => Promise<void>,
    retry?: AgentToolCall,
  ): Promise<void> {
    const stored = store.getThread(thread.id)
    if (!stored) return
    const existing = runs.get(thread.id)
    if (existing) {
      if (!retry) await runCommand(thread.id, existing, action)
      return
    }
    if (stored.status === 'running') return
    if (!canRun()) return
    agentRuntime ??= loadRuntime().catch((error: unknown) => {
      agentRuntime = undefined
      throw error
    })
    const { createAgentLoop, transport } = await agentRuntime
    const capabilities = transport.getCapabilities()
    const { config } = configStore
    let pendingReport:
      | {
          callId: string
          deltas: string[]
          timer: ReturnType<typeof setTimeout>
        }
      | undefined

    function flushReport() {
      if (!pendingReport) return
      const { callId, deltas, timer } = pendingReport
      pendingReport = undefined
      clearTimeout(timer)
      const previous = reportDrafts.get(thread.id)
      reportDrafts.set(thread.id, {
        callId,
        markdown: (previous?.callId === callId ? previous.markdown : '') + deltas.join(''),
      })
    }

    const controller = createAgentLoop(
      thread,
      retry ? transportWithRetry(transport, retry) : transport,
      {
        fallbackLocale: locale.value,
        searchLanguage: config.webSearch.searchLanguage,
        searchProvider: capabilities.searchProvider,
        canReadSources: capabilities.canRead,
        toolConcurrency: capabilities.concurrencyLimit,
        contextSize: config.ai.contextSize,
        maxOutputTokens: config.ai.maxOutputTokens,
      },
      {
        onStateChange(snapshot) {
          if (
            pendingReport &&
            (snapshot.status !== 'running' ||
              snapshot.messages.some(
                (message) =>
                  message.role === 'assistant' &&
                  message.parts.some(
                    (part) =>
                      part.type === 'tool_call' &&
                      part.callId === pendingReport?.callId &&
                      part.status !== 'running',
                  ),
              ))
          )
            flushReport()
          store.publishThread(
            {
              ...snapshot,
              title: snapshot.title || snapshot.blackboard.rootQuery.trim().slice(0, 80),
            },
            true,
          )
          const draft = reportDrafts.get(thread.id)
          if (
            draft &&
            (snapshot.status !== 'running' ||
              snapshot.reports.some((report) => report.sourceToolCallId === draft.callId))
          )
            reportDrafts.delete(thread.id)
        },
        onCheckpoint: store.checkpointThread,
        onToolEvent(callId, event) {
          if (event.type === 'report_delta') {
            if (pendingReport && pendingReport.callId !== callId) flushReport()
            pendingReport ??= {
              callId,
              deltas: [],
              timer: setTimeout(flushReport, REPORT_PUBLISH_INTERVAL_MS),
            }
            pendingReport.deltas.push(event.delta)
          } else if (
            pendingReport?.callId === callId &&
            (event.type === 'report_complete' || event.type === 'worker_error')
          )
            flushReport()
        },
      },
    )
    const acquired = await store.beginThreadRun(thread.id, () => {
      flushReport()
      controller.stop()
    })
    if (!acquired) {
      const running = runs.get(thread.id)
      if (running && !retry) await runCommand(thread.id, running, action)
      return
    }
    if (store.getThread(thread.id) !== stored) {
      store.endThreadRun(thread.id)
      return
    }
    const running = { controller, commands: 0, flushReport }
    runs.set(thread.id, running)
    await runCommand(thread.id, running, action)
  }

  async function runCommand(
    threadId: string,
    running: RunningThread,
    action: (loop: AgentLoopController) => Promise<void>,
  ) {
    running.commands++
    try {
      await action(running.controller)
    } finally {
      running.commands--
      if (!running.commands) {
        running.flushReport()
        runs.delete(threadId)
        reportDrafts.delete(threadId)
        store.endThreadRun(threadId)
      }
    }
  }

  async function sendOrQueue(
    text: string,
    options?: { kind?: Exclude<UserMessageKind, 'clarification'>; onAccepted?: () => void },
  ) {
    const content = text.trim()
    if (!content) return
    await store.init()
    let thread = workspace.creation ? await workspace.creation : store.activeThread
    if (!thread) {
      if (!canRun()) return
      workspace.creation ??= store.createThread().finally(() => {
        workspace.creation = undefined
      })
      thread = await workspace.creation
    }
    await sendToThread(thread, content, options?.kind, options?.onAccepted)
  }

  function sendToThread(
    thread: ResearchThread,
    content: string,
    kind?: UserMessageKind,
    onAccepted?: () => void,
  ) {
    const snapshot = runs.has(thread.id) ? thread : prepareResumeContext(thread)
    return run(snapshot, (loop) => {
      const current = kind === 'steering' ? loop.getThread() : undefined
      if (current?.messages.length && current.status !== 'running') {
        loop.enqueueSteering(content)
        onAccepted?.()
        return loop.interruptAndSteer()
      }
      return loop.sendMessage(content, { onAccepted })
    })
  }

  async function submitClarification(payload: ClarificationAnswerPayload) {
    await store.init()
    const thread = store.activeThread
    if (
      !thread ||
      thread.status !== 'awaiting_user' ||
      workspace.pendingClarifications.has(thread.id)
    )
      return
    const clarification = lastClarification(thread)
    if (!clarification || clarification.requestId !== payload.requestId) return
    const answers = new Map(payload.answers.map((answer) => [answer.questionId, answer]))
    const content = clarification.questions
      .flatMap(({ id, question }) => {
        const answer = answers.get(id)
        const response = [...(answer?.selectedOptions ?? []), answer?.customText.trim()]
          .filter(Boolean)
          .join('; ')
        return response ? [`Q: ${question}\nA: ${response}`] : []
      })
      .join('\n\n')
    if (!payload.skipped && !content) return
    workspace.pendingClarifications.add(thread.id)
    try {
      await run(thread, (loop) => loop.sendMessage(payload.skipped ? SKIP_CLARIFICATION : content))
    } finally {
      workspace.pendingClarifications.delete(thread.id)
    }
  }

  async function updateQueuedSteering(id: string, content?: string) {
    await store.init()
    const thread = store.activeThread
    if (!thread || !thread.steeringQueue.some((item) => item.id === id)) return
    const controller = runs.get(thread.id)?.controller
    if (controller) {
      if (content === undefined) controller.removeSteering(id)
      else controller.editSteering(id, content)
      return
    }
    if (thread.status === 'running') return
    const now = new Date().toISOString()
    const snapshot = {
      ...thread,
      updatedAt: now,
      steeringQueue: thread.steeringQueue.flatMap((item) => {
        if (item.id !== id) return [item]
        return content === undefined ? [] : [{ ...item, content, updatedAt: now }]
      }),
    }
    store.publishThread(snapshot)
    await store.checkpointThread(snapshot)
  }

  async function interruptAndSteer(queueItemId?: string) {
    await store.init()
    const thread = store.activeThread
    if (!thread?.steeringQueue.length) return
    if (queueItemId && !thread.steeringQueue.some(({ id }) => id === queueItemId)) return
    await run(prepareResumeContext(thread), async (loop) => {
      if (queueItemId) {
        const queue = loop.getThread().steeringQueue
        if (!queue.some(({ id }) => id === queueItemId)) return
        if (queue[0]?.id !== queueItemId) loop.reorderSteering([queueItemId])
      }
      runs.get(thread.id)?.flushReport()
      await loop.interruptAndSteer(queueItemId)
    })
  }

  async function resumeFromCheckpoint() {
    await store.init()
    const thread = store.activeThread
    if (!thread?.messages.length || runs.has(thread.id)) return
    await run(prepareResumeContext(thread), (loop) => loop.resumeFromCheckpoint())
  }

  async function retryGraphNode(nodeId: string) {
    await store.init()
    const thread = store.activeThread
    if (!thread || runs.has(thread.id)) return
    const node = thread.graph.nodes.find(({ id }) => id === nodeId)
    if (!node) return
    const call = retryNodeCall(thread, node)
    if (!call) return
    const blackboard = { ...thread.blackboard }
    // Only this failed operation may bypass prior-attempt deduplication. Usage and earlier
    // evidence stay intact, so the retry is still charged against the remaining budget.
    if (
      call.toolName === 'research_search' &&
      node.searchPlan &&
      blackboard.usedSearches < blackboard.maxSearches
    ) {
      const key = searchPlanKey(node.searchPlan, blackboard.scopeConstraints.excludeDomains)
      blackboard.seenSearches = blackboard.seenSearches.filter((seen) => seen !== key)
    } else if (call.toolName === 'read_sources' && blackboard.usedReads < blackboard.maxReads) {
      const targets = new Set(node.readUrls?.map(normalizeReadableUrl).filter(Boolean))
      blackboard.attemptedReadUrls = blackboard.attemptedReadUrls.filter(
        (url) => !targets.has(normalizeReadableUrl(url)),
      )
      blackboard.discoveredSources = blackboard.discoveredSources.map((source) =>
        targets.has(normalizeReadableUrl(source.url)) ? { ...source, read: false } : source,
      )
    }
    const retry = prepareResumeContext({ ...thread, status: 'idle', blackboard })
    await run(retry, (loop) => loop.resumeFromCheckpoint(), call)
  }

  async function retryLastStep() {
    await store.init()
    const thread = store.activeThread
    if (!thread || runs.has(thread.id)) return
    const message = thread.messages.findLast(
      (item) => item.role === 'assistant' && item.parts.some((part) => part.type === 'tool_call'),
    )
    const failed =
      message?.role === 'assistant'
        ? message.parts.findLast(
            (part) =>
              part.type === 'tool_call' &&
              (part.status === 'error' || part.status === 'interrupted'),
          )
        : undefined
    if (failed?.type === 'tool_call') {
      if (failed.linkedNodeIds?.length) {
        const node = thread.graph.nodes.findLast(
          (node) => failed.linkedNodeIds?.includes(node.id) && retryNodeCall(thread, node),
        )
        if (node) return retryGraphNode(node.id)
      } else if (failed.toolName === 'write_report' || failed.toolName === 'patch_report') {
        return run(
          prepareResumeContext({ ...thread, status: 'idle' }),
          (loop) => loop.resumeFromCheckpoint(),
          { callId: createRuntimeId(), toolName: failed.toolName, args: failed.input },
        )
      }
    }
    return resumeFromCheckpoint()
  }

  async function requestSourceRead(url: string, title?: string) {
    await store.init()
    const thread = store.activeThread
    const normalized = normalizeReadableUrl(url)
    if (
      !normalized ||
      !thread ||
      isExcludedSource(normalized, thread.blackboard.scopeConstraints.excludeDomains)
    )
      return
    const key = 'workspace.sources.readUrlPrompt'
    const prompt = te(key)
      ? t(key, { title: title || normalized, url: normalized })
      : `Read the full text of this source and verify the evidence relevant to the current research: ${normalized}`
    await sendToThread(thread, prompt, 'followup')
  }

  return {
    activeThread,
    isRunning,
    hasResumableCheckpoint,
    budgetUsage,
    auditedSources,
    streamingReportMarkdown,
    sendOrQueue,
    submitClarification,
    editQueuedSteering: (id, content) =>
      content.trim() ? updateQueuedSteering(id, content.trim()) : Promise.resolve(),
    removeQueuedSteering: (id) => updateQueuedSteering(id),
    interruptAndSteer,
    async stop() {
      const id = store.activeThreadId
      if (!id) return
      const result = await store.requestThreadStop(id)
      if (result !== 'done' && store.activeThreadId === id) {
        notifyWarning?.(
          t(
            result === 'timeout'
              ? 'workspace.remoteRun.stopTimeout'
              : 'workspace.remoteRun.stopUnavailable',
          ),
        )
      }
    },
    resumeFromCheckpoint,
    retryLastStep,
    retryGraphNode,
    requestSourceRead,
  }
}
