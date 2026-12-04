import pLimit from 'p-limit'
import type { AutoReadPool } from '~~/lib/agent/workers'
import { buildAgentBlackboardContext, type ActiveReportSummary } from '~~/lib/agent/prompts'
import {
  askUserInputSchema,
  patchReportInputSchema,
  readSourcesInputSchema,
  researchSearchInputSchema,
  updatePlanInputSchema,
  writeReportInputSchema,
  type ToolAvailability,
} from '~~/lib/agent/tools'
import {
  mergeAgentTokenUsage,
  publicAgentModelId,
  reportRevisionWorkerError,
  type AgentToolRequest,
  type AgentTransport,
} from '~~/lib/agent/transport'
import { sourceReadLimits } from '~~/lib/core/read-source'
import {
  hydrateResearchBlackboard,
  isExcludedSource,
  type PlannedBlackboardTask,
  type PlannedReadTask,
  type ReadTaskSkip,
} from '~~/lib/core/research-blackboard'
import { resolveConversationLanguage } from '~~/lib/prompt'
import {
  FOLLOWUP_BUDGET_TOPUP,
  type AgentErrorCode,
  type AgentToolProgressEvent,
  type AgentTurnEvent,
  type AgentTurnResult,
  type AssistantMessagePart,
  type AssistantThreadMessage,
  type PlanStep,
  type ResearchGraphNode,
  type ResearchThread,
  type ToolOutputSummary,
  type ThreadRunMeta,
  type UserMessageKind,
  type WorkerNodeOutcome,
} from '~~/shared/types/agent-thread'
import type { ConfigWebSearchProvider } from '~~/shared/types/config'
import type { ExtractionReasoningPass } from '~~/shared/types/research-session'
import { isAbortError, isTimeoutError, throwIfAborted } from '~~/shared/utils/abort'
import { isSupportedAiProvider } from '~~/shared/utils/ai-model'
import { parseAiReasoningEffort } from '~~/shared/utils/ai-model-settings'
import {
  agentApiLimits,
  searchLanguageSchema,
  searchProviderSchema,
} from '~~/shared/utils/agent-api'
import { createRuntimeId } from '~~/shared/utils/id'
import { listReportHeadings } from '~~/shared/utils/report-revision'
import { normalizeReadableUrl } from '~~/shared/utils/source-url'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'

export interface AgentLoopCallbacks {
  /** Published snapshots are immutable and may share data with later snapshots. */
  onStateChange: (snapshot: ResearchThread) => void
  onCheckpoint: (snapshot: ResearchThread) => Promise<void> | void
  onModeFallback?: (mode: 'json', reason: string) => void
  /** Live tool output, including report drafts that are not part of a checkpoint. */
  onToolEvent?: (callId: string, event: AgentToolProgressEvent) => void
}

export interface AgentLoopOptions {
  fallbackLocale: string
  explicitLanguage?: string
  searchLanguage?: string
  toolConcurrency?: number
  maxTurnsPerRun?: number
  canReadSources: boolean
  searchProvider?: ConfigWebSearchProvider
  mode?: ThreadRunMeta['mode']
  contextSize?: number
  maxOutputTokens?: number
}

export interface AgentLoopController {
  getThread(): ResearchThread
  sendMessage(
    content: string,
    options?: { interrupt?: boolean; onAccepted?: () => void },
  ): Promise<void>
  enqueueSteering(content: string): string
  editSteering(id: string, content: string): void
  removeSteering(id: string): void
  reorderSteering(orderedIds: string[]): void
  interruptAndSteer(targetIdOrText?: string): Promise<void>
  stop(): void
  resumeFromCheckpoint(): Promise<void>
}

type ToolPart = Extract<AssistantMessagePart, { type: 'tool_call' }>
type ClarificationPart = Extract<AssistantMessagePart, { type: 'clarification' }>
type TurnError = Extract<AgentTurnEvent, { type: 'error' }>
type ReportOutcome = Extract<AgentToolProgressEvent, { type: 'report_complete' }>['outcome']
type EvidenceTask = {
  part: ToolPart
  task: PlannedReadTask | (PlannedBlackboardTask & { action: 'search' })
  node: ResearchGraphNode
}
type SkippedRead = { url: string; reason: ReadTaskSkip['reason'] | 'unavailable' }

/** Reservations are synchronous and survive worker completion for the lifetime of the batch. */
function createEvidenceReadPool(
  remainingReads: number,
  attemptedUrls: readonly string[],
  explicitUrls: readonly string[],
) {
  const inFlightReadUrls = new Set(explicitUrls)
  remainingReads = Math.max(0, remainingReads - inFlightReadUrls.size)
  const attempted = new Set(attemptedUrls.map(normalizeReadableUrl))
  const assigned = new Map<string, string[]>()
  function forNode(nodeId: string): AutoReadPool {
    return {
      remainingReads: () => remainingReads,
      reserve(candidates) {
        const previous = assigned.get(nodeId) ?? []
        const granted: string[] = []
        for (const candidate of candidates) {
          if (remainingReads <= 0 || previous.length + granted.length >= sourceReadLimits.perNode)
            break
          const url = normalizeReadableUrl(candidate)
          if (!url || attempted.has(url) || inFlightReadUrls.has(url)) continue
          inFlightReadUrls.add(url)
          granted.push(url)
          remainingReads--
        }
        if (granted.length) assigned.set(nodeId, [...previous, ...granted])
        return granted
      },
    }
  }
  return { forNode, reservedFor: (nodeId: string) => assigned.get(nodeId) ?? [] }
}

class SteeringInterruptError extends Error {
  override name = 'SteeringInterruptError'
}

class UserStopError extends Error {
  override name = 'UserStopError'
}

const now = () => new Date().toISOString()
const cloneThread = (thread: ResearchThread) => JSON.parse(JSON.stringify(thread)) as ResearchThread
const REASONING_BOUNDARY_LOOKAHEAD = 256
const STREAM_PUBLISH_INTERVAL_MS = 16
const UNSEGMENTED_SCRIPT =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Thai}|\p{Script=Lao}|\p{Script=Khmer}|\p{Script=Myanmar}/u
let reasoningSegmenter: Intl.Segmenter | undefined

function includesReportIntro(markdown: string, instruction: string, targets?: readonly string[]) {
  const normalizeHeading = (heading: string) =>
    heading
      .trim()
      .replace(/^#+\s*/, '')
      .toLowerCase()
  const headings = listReportHeadings(markdown, 1).map(normalizeHeading)
  const editOpening =
    /(?<!\b(?:do not |don't |never ))\b(?:update|revise|rewrite|edit|replace|shorten|expand|change)\s+(?:the\s+)?(?:(?:report|document)(?:'s)?\s+)?(?:intro(?:duction)?|opening paragraph|whole report|entire report)\b/iu
  const changeWholeReport =
    /\b(?:update|revise|replace|change|remove|add)\b[^.!?;\n]{0,100}\b(?:throughout|across)\s+(?:the\s+)?(?:entire\s+)?(?:report|document)\b/iu
  const editChineseReport =
    /(?<!不要|无需|不必|别|不)(?:调整|更新|修改|重写|改写|补充)(?:报告的?)?(?:导语|引言|开头段落|全文(?:的|中)?(?:比较对象|对比范围)?)|(?:在|将)全文(?:中|的)?(?:统一|替换|调整|改为)/u
  return (
    (targets?.some((target) => headings.includes(normalizeHeading(target))) ?? false) ||
    editOpening.test(instruction) ||
    changeWholeReport.test(instruction) ||
    editChineseReport.test(instruction)
  )
}

/** Detach changed JSON values from the working state, preserving unchanged snapshot branches. */
function shareSnapshot<T>(value: T, previous?: T): T
function shareSnapshot(value: unknown, previous: unknown): unknown {
  if (typeof value === 'number') return Number.isFinite(value) ? value || 0 : null
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (typeof value === 'bigint') throw new TypeError('Cannot serialize a BigInt in a thread')
  if (!value || typeof value !== 'object') return value

  // Tool inputs can contain opaque values; keep their existing JSON representation.
  if ('toJSON' in value && typeof value.toJSON === 'function') {
    const json = JSON.stringify(value)
    return json === undefined ? undefined : shareSnapshot(JSON.parse(json), previous)
  }
  if (Array.isArray(value)) {
    const old = Array.isArray(previous) ? previous : []
    let next: unknown[] | undefined =
      Array.isArray(previous) && value.length === old.length ? undefined : []
    for (let index = 0; index < value.length; index++) {
      const entry = shareSnapshot(value[index], old[index]) ?? null
      if (!next && entry !== old[index]) next = old.slice(0, index)
      next?.push(entry)
    }
    return next ?? old
  }

  const old =
    previous && typeof previous === 'object' && !Array.isArray(previous)
      ? (previous as Record<string, unknown>)
      : undefined
  const entries: [string, unknown][] = []
  let unchanged = !!old
  for (const [key, child] of Object.entries(value)) {
    const entry = shareSnapshot(child, old && Object.hasOwn(old, key) ? old[key] : undefined)
    if (entry === undefined) continue
    entries.push([key, entry])
    unchanged &&= Object.hasOwn(old!, key) && entry === old![key]
  }
  return unchanged && entries.length === Object.keys(old!).length
    ? old
    : Object.fromEntries(entries)
}

function reasoningTailStart(text: string, minimum: number): number | undefined {
  if (/\s/u.test(text[minimum - 1]!) && text.slice(minimum - 1, minimum + 1) !== '\r\n')
    return minimum

  const window = text.slice(minimum, minimum + REASONING_BOUNDARY_LOOKAHEAD)
  const newline = /\r\n|[\n\r\u2028\u2029]/u.exec(window)
  if (newline) return minimum + newline.index + newline[0].length
  const space = window.search(/\s/u)
  if (space >= 0) return minimum + space + 1

  if (UNSEGMENTED_SCRIPT.test(window)) {
    // Include context before the cut so it doesn't become an artificial word boundary.
    const contextStart = Math.max(0, minimum - 32)
    const context = text.slice(contextStart, minimum + REASONING_BOUNDARY_LOOKAHEAD)
    reasoningSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' })
    for (const { index } of reasoningSegmenter.segment(context)) {
      if (contextStart + index >= minimum) return contextStart + index
    }
  }

  const remainderStart = minimum + window.length
  const distantSpace = text.slice(remainderStart).search(/\s/u)
  if (distantSpace >= 0) return remainderStart + distantSpace + 1
}

function setToolResult(
  part: ToolPart,
  status: ToolOutputSummary['status'],
  message: string,
  details: Partial<Omit<ToolOutputSummary, 'status' | 'message' | 'toolResultPayload'>> = {},
  payload: Record<string, unknown> = {},
) {
  if (part.startedAtMs !== undefined) part.durationMs ??= Math.max(0, Date.now() - part.startedAtMs)
  part.status = status === 'error' || status === 'interrupted' ? status : 'completed'
  part.outputSummary = {
    status,
    message,
    ...details,
    toolResultPayload: { status, message, ...details, ...payload },
  }
}

function userUrls(thread: ResearchThread): string[] {
  const urls = new Set<string>()
  for (const message of thread.messages) {
    if (message.role !== 'user') continue
    for (const match of message.content.matchAll(/https?:\/\/[^\s<>"`]+/gi)) {
      const id = normalizeReadableUrl(match[0].replace(/[)\]},.;!?]+$/, ''))
      if (id) urls.add(id)
    }
  }
  return [...urls]
}

export function createAgentLoop(
  initialThread: ResearchThread,
  transport: AgentTransport,
  options: AgentLoopOptions,
  callbacks: AgentLoopCallbacks,
): AgentLoopController {
  const thread = cloneThread(initialThread)
  const searchLanguage =
    searchLanguageSchema.safeParse(thread.settings.searchLanguage).data ??
    searchLanguageSchema.safeParse(options.searchLanguage).data
  let blackboard = hydrateResearchBlackboard(thread.blackboard)
  const limit = pLimit(Math.max(1, Math.floor(options.toolConcurrency ?? 3)))
  const maxTurns = Math.max(0, Math.floor(options.maxTurnsPerRun ?? 24))
  const skippingReasoningWord = new WeakSet<ExtractionReasoningPass>()
  let checkpointTail = Promise.resolve()
  let activeRun: Promise<void> | undefined
  let step: AbortController | undefined
  let stopRequested = false
  let streamPublishTimer: ReturnType<typeof setTimeout> | undefined
  let published: ResearchThread | undefined
  let snapshotBlackboard: ResearchThread['blackboard'] | undefined
  let streamingAssistant: AssistantThreadMessage | undefined
  const streamingNodes = new Set<ResearchGraphNode>()
  let workerStateChanged = false
  const activeReport = () => thread.reports.find(({ id }) => id === thread.activeReportId)
  const skippedReads = new WeakMap<ToolPart, SkippedRead[]>()

  function recordUsage(usage: ThreadRunMeta['tokenUsage']) {
    if (!usage) return
    const tokenUsage = mergeAgentTokenUsage(thread.runMeta?.tokenUsage, usage)
    if (tokenUsage) thread.runMeta = { ...thread.runMeta, tokenUsage }
  }

  function capture(streamOnly = false) {
    clearTimeout(streamPublishTimer)
    streamPublishTimer = undefined
    if (streamOnly && published && !workerStateChanged) {
      // Turns and worker batches do not overlap; stream deltas only touch these paths.
      if (streamingAssistant) {
        const index = thread.messages.length - 1
        const assistant = shareSnapshot(streamingAssistant, published.messages[index])
        if (assistant !== published.messages[index]) {
          const messages = published.messages.slice()
          messages[index] = assistant
          published = { ...published, messages }
        }
      } else if (streamingNodes.size) {
        const previous = published.graph
        let nodes: ResearchGraphNode[] | undefined
        for (const [index, node] of thread.graph.nodes.entries()) {
          if (!streamingNodes.has(node)) continue
          const snapshot = shareSnapshot(node, previous.nodes[index])
          if (snapshot === previous.nodes[index]) continue
          nodes ??= previous.nodes.slice()
          nodes[index] = snapshot
        }
        if (nodes) published = { ...published, graph: { ...previous, nodes } }
      }
    } else {
      // Semantic events can also update older messages (clarification, plan, resume).
      // Checkpoint supplies an already detached blackboard; only compare it when replaced.
      const previous = published
      const next = shareSnapshot(
        { ...thread, blackboard: undefined },
        previous && {
          ...previous,
          blackboard: undefined,
        },
      )
      snapshotBlackboard ??= shareSnapshot(thread.blackboard)
      published = { ...next, blackboard: snapshotBlackboard }
    }
    streamingAssistant = undefined
    streamingNodes.clear()
    workerStateChanged = false
    return published
  }

  function publish(streamOnly = false) {
    callbacks.onStateChange(capture(streamOnly))
  }

  function schedulePublish() {
    streamPublishTimer ??= setTimeout(() => publish(true), STREAM_PUBLISH_INTERVAL_MS)
  }

  function flushStream() {
    if (streamPublishTimer !== undefined) publish(true)
  }

  function checkpoint() {
    thread.updatedAt = now()
    thread.blackboard = blackboard.serialize()
    snapshotBlackboard = shareSnapshot(thread.blackboard, snapshotBlackboard)
    const snapshot = capture()
    const write = checkpointTail.then(() => callbacks.onCheckpoint(snapshot))
    checkpointTail = write.catch(() => {
      /* Allow the next snapshot to persist after a failed write. */
    })
    callbacks.onStateChange(snapshot)
    return write
  }

  function appendUser(content: string, kind: UserMessageKind, replyToRequestId?: string) {
    thread.messages.push({
      id: createRuntimeId(),
      role: 'user',
      content,
      kind,
      createdAt: now(),
      replyToRequestId,
    })
  }

  function pendingClarification() {
    for (const message of [...thread.messages].reverse()) {
      if (message.role !== 'assistant') continue
      const part = message.parts.find(
        (part) => part.type === 'clarification' && !part.answered && !part.supersededBySteering,
      )
      if (part?.type === 'clarification') return part
    }
  }

  async function drainSteeringQueue() {
    const queued = thread.steeringQueue.splice(0)
    if (!queued.length) return false
    const clarification = pendingClarification()
    if (clarification) clarification.supersededBySteering = true
    appendUser(
      queued.length === 1
        ? queued[0]!.content
        : queued.map(({ content }, index) => `${index + 1}. ${content}`).join('\n\n'),
      'steering',
    )
    await checkpoint()
    return true
  }

  function availability(forceFinalize: boolean): ToolAvailability {
    const hasEvidence = blackboard.getLearnings().length > 0
    const hasReport = !!activeReport()
    const { excludeDomains } = blackboard.getScopeConstraints()
    const canUseUrl = (url: string) =>
      !blackboard.hasReadAttempt(url) && !isExcludedSource(url, excludeDomains)
    let readable = false
    if (options.canReadSources && blackboard.remainingReads() > 0 && !forceFinalize) {
      const readPages = new Set(
        blackboard
          .getAllSources()
          .filter(({ read }) => read)
          .map(({ url }) => url),
      )
      readable =
        blackboard.getUnreadSourceCandidates(1, canUseUrl).length > 0 ||
        userUrls(thread).some((url) => canUseUrl(url) && !readPages.has(url))
    }
    return {
      canSearch: !forceFinalize && blackboard.remainingSearches() > 0,
      canRead: readable,
      canWriteReport: hasEvidence && (!forceFinalize || !hasReport),
      canPatchReport: hasEvidence && hasReport,
      canAskUser: !forceFinalize,
      canUpdatePlan: !forceFinalize,
    }
  }

  async function leadTurn(
    signal: AbortSignal,
    available: ToolAvailability,
    language: string,
    retry: boolean,
    turn: number,
  ) {
    const report = activeReport()
    const activeReportSummary: ActiveReportSummary | undefined = report && {
      title: report.title,
      version: report.version,
      headings: report.headings,
      citationCount: report.citationCount,
    }
    const messages = cloneThread(thread).messages
    if (retry)
      messages.push({
        id: createRuntimeId(),
        createdAt: now(),
        role: 'user',
        kind: 'steering',
        content:
          'The previous response was empty, invalid, or truncated. Reply concisely or call a supported tool with complete arguments.',
      })
    const assistant: AssistantThreadMessage = {
      id: createRuntimeId(),
      role: 'assistant',
      parts: [],
      createdAt: now(),
    }
    thread.messages.push(assistant)
    let text: Extract<AssistantMessagePart, { type: 'text' }> | undefined
    let reasoning: Extract<AssistantMessagePart, { type: 'reasoning' }> | undefined
    let result: AgentTurnResult | undefined
    let failure: TurnError | undefined
    try {
      for await (const event of transport.runTurn({
        messages,
        blackboard: buildAgentBlackboardContext(blackboard.serialize()),
        currentPlan: thread.currentPlan,
        activeReportSummary,
        availability: available,
        language,
        searchLanguage,
        searchProvider: options.searchProvider,
        mode:
          thread.resolvedTransportMode === 'json'
            ? 'json'
            : (thread.settings.orchestratorMode ?? 'auto'),
        signal,
        onRunMeta(meta) {
          const extractorModel = publicAgentModelId(meta.extractorModel)
          const reasoningEffort = parseAiReasoningEffort(meta.reasoningEffort)
          const effectiveSearchLanguage = searchLanguageSchema.safeParse(
            meta.searchLanguage ?? searchLanguage,
          ).data
          thread.runMeta = {
            mode: meta.mode === 'server' || meta.mode === 'client' ? meta.mode : options.mode,
            aiProvider:
              meta.aiProvider && isSupportedAiProvider(meta.aiProvider)
                ? meta.aiProvider
                : undefined,
            aiModel: publicAgentModelId(meta.aiModel),
            ...(extractorModel && { extractorModel }),
            apiProtocol:
              meta.apiProtocol === 'responses' || meta.apiProtocol === 'chat-completions'
                ? meta.apiProtocol
                : undefined,
            ...(reasoningEffort && { reasoningEffort }),
            searchProvider: searchProviderSchema.safeParse(meta.searchProvider).data,
            ...(effectiveSearchLanguage && { searchLanguage: effectiveSearchLanguage }),
            transportFallbackReason: thread.runMeta?.transportFallbackReason,
            tokenUsage: thread.runMeta?.tokenUsage,
          }
        },
      })) {
        throwIfAborted(signal)
        if (event.type === 'reasoning-delta') {
          if (!reasoning) {
            reasoning = { type: 'reasoning', text: '', streaming: true }
            assistant.parts.push(reasoning)
          }
          reasoning.text += event.delta
          streamingAssistant = assistant
          schedulePublish()
          continue
        } else if (event.type === 'text-delta') {
          if (!text) {
            text = { type: 'text', markdown: '' }
            assistant.parts.push(text)
          }
          text.markdown += event.delta
          streamingAssistant = assistant
          schedulePublish()
          continue
        } else if (event.type === 'tool-call') {
          const { callId, toolName, args } = event.toolCall
          assistant.parts.push({
            type: 'tool_call',
            callId,
            toolName,
            input: args,
            status: 'pending',
          })
        } else if (event.type === 'mode-fallback') {
          flushStream()
          thread.resolvedTransportMode = 'json'
          const reason = 'native_tools_unsupported'
          thread.runMeta = { ...thread.runMeta, transportFallbackReason: reason }
          ;(thread.diagnosticEvents ??= []).push({
            type: 'transport_fallback',
            turn,
            reason,
            occurredAt: now(),
          })
          if (reasoning) assistant.parts.splice(assistant.parts.indexOf(reasoning), 1)
          reasoning = undefined
          callbacks.onModeFallback?.('json', event.reason)
          await checkpoint()
        } else if (event.type === 'turn-complete') {
          result = event.result
          recordUsage(result.tokenUsage)
          break
        } else if (event.type === 'error') {
          failure = event
          recordUsage(event.tokenUsage)
          break
        }
        publish()
      }
      throwIfAborted(signal)
    } catch (error) {
      flushStream()
      if (signal.aborted || isAbortError(error)) {
        if (text?.markdown.trim()) {
          text.interrupted = true
          assistant.parts = [text]
        } else thread.messages.splice(thread.messages.indexOf(assistant), 1)
      } else thread.messages.splice(thread.messages.indexOf(assistant), 1)
      throw error
    }
    flushStream()
    if (!result) {
      thread.messages.splice(thread.messages.indexOf(assistant), 1)
      return {
        failure: failure ?? {
          type: 'error',
          code: 'empty_turn',
          message: 'No complete agent turn was received.',
          retryable: true,
        },
      } as const
    }
    assistant.parts = [
      ...(result.reasoning || result.reasoningProviderMetadata
        ? [
            {
              type: 'reasoning' as const,
              text: result.reasoning,
              streaming: false,
              ...(result.reasoningProviderMetadata && {
                providerMetadata: result.reasoningProviderMetadata,
              }),
            },
          ]
        : []),
      ...(result.text.trim() ? [{ type: 'text' as const, markdown: result.text }] : []),
      ...result.toolCalls.map(({ callId, toolName, args }) => ({
        type: 'tool_call' as const,
        callId,
        toolName,
        input: args,
        status: 'pending' as const,
      })),
    ]
    assistant.transportMode = result.resolvedMode
    thread.resolvedTransportMode = result.resolvedMode
    return { assistant } as const
  }

  function planEvidence(
    parts: ToolPart[],
    available: ToolAvailability,
    forceFinalize: boolean,
  ): EvidenceTask[] {
    const tasks: EvidenceTask[] = []
    function queue(part: ToolPart, task: EvidenceTask['task']) {
      const node: ResearchGraphNode = {
        id: task.nodeId,
        parentId: task.parentNodeId,
        toolCallId: part.callId,
        kind: task.action,
        label: task.query,
        researchGoal: task.researchGoal,
        status: 'queued',
        learningIndices: [],
        verifiedCount: 0,
        createdAt: now(),
        updatedAt: now(),
        ...(task.action === 'read' && { readUrls: task.urls }),
      }
      thread.graph.nodes.push(node)
      thread.graph.edges.push({
        id: `${task.parentNodeId}:${task.nodeId}`,
        source: task.parentNodeId,
        target: task.nodeId,
        kind: task.action === 'read' ? 'read' : 'plan',
      })
      ;(part.linkedNodeIds ??= []).push(node.id)
      tasks.push({ part, task, node })
    }
    const readEnabled = options.canReadSources && !forceFinalize
    if (readEnabled) {
      blackboard.recordDiscoveredSources(
        blackboard.anchorNodeId,
        userUrls(thread).map((url) => ({ url })),
      )
    }
    for (const part of parts.filter(({ toolName }) => toolName === 'read_sources')) {
      const { success, data } = readSourcesInputSchema.safeParse(part.input)
      if (!success) {
        setToolResult(part, 'error', 'Invalid read_sources arguments.')
        continue
      }
      const {
        tasks: [task],
        skipped,
      } = blackboard.planReadTasksDetailed([data], {
        maxCount: 1,
        remainingReads: readEnabled ? blackboard.remainingReads() : 0,
        independentReadBudget: true,
      })
      const skippedTargets: SkippedRead[] = skipped.map((target) =>
        !readEnabled && target.reason === 'over_budget'
          ? { ...target, reason: 'unavailable' }
          : target,
      )
      skippedReads.set(part, skippedTargets)
      if (task) queue(part, task)
      else {
        part.durationMs = 0
        setToolResult(
          part,
          skippedTargets.some(({ reason }) => reason === 'over_budget') ? 'budget_exhausted' : 'ok',
          'Skipped duplicate, unavailable or over-budget read targets.',
          {},
          { skipped: skippedTargets },
        )
      }
    }
    for (const part of parts.filter(({ toolName }) => toolName === 'research_search')) {
      const { success, data } = researchSearchInputSchema.safeParse(part.input)
      if (!success) {
        setToolResult(part, 'error', 'Invalid research_search arguments.')
        continue
      }
      const planned = available.canSearch ? blackboard.planTasks(data.tasks, data.tasks.length) : []
      for (const task of planned) queue(part, { ...task, action: 'search' })
      if (!planned.length)
        setToolResult(
          part,
          blackboard.remainingSearches() ? 'ok' : 'budget_exhausted',
          'Skipped duplicate or over-budget tasks.',
        )
    }
    return tasks
  }

  function reasoningPass(
    node: ResearchGraphNode,
    id: string,
    kind: ExtractionReasoningPass['kind'],
  ) {
    const passes = (node.reasoningPasses ??= [])
    const existing = passes.find((pass) => pass.id === id)
    if (existing) return existing
    const pass: ExtractionReasoningPass = { id, kind, content: '', truncated: false }
    passes.push(pass)
    return pass
  }

  function appendWorkerReasoning(pass: ExtractionReasoningPass, delta: string) {
    if (skippingReasoningWord.has(pass)) {
      const boundary = delta.search(/\s/u)
      if (boundary < 0) return
      skippingReasoningWord.delete(pass)
      delta = delta.slice(boundary + 1)
    }
    const limit = agentApiLimits.reasoningChars
    if (pass.content.length + delta.length <= limit) {
      pass.content += delta
      return
    }

    // A large delta can supply the entire tail without copying the previous window into it.
    const text = delta.length > limit + 32 ? delta : pass.content + delta
    const start = reasoningTailStart(text, text.length - limit)
    pass.truncated = true
    pass.content = start === undefined ? '' : text.slice(start)
    if (start === undefined) skippingReasoningWord.add(pass)
  }

  function applyWorkerProgress(job: EvidenceTask, event: AgentToolProgressEvent) {
    const { part, node } = job
    node.updatedAt = now()
    switch (event.type) {
      case 'searching':
        node.status = 'searching'
        node.searchPlan = event.searchPlan
        node.searchAttempt = event.attempt
        if (node.searchQueries?.at(-1) !== event.query)
          (node.searchQueries ??= []).push(event.query)
        node.label = event.query
        part.progress = { ...part.progress, stage: 'searching', detail: event.query }
        break
      case 'reading_source':
        node.status = 'reading'
        node.readUrls = [...new Set([...(node.readUrls ?? []), ...event.urls])]
        part.progress = { ...part.progress, stage: 'reading_source', detail: event.urls.join(', ') }
        if (event.targets) {
          const scope = event.passId
            ? node.reasoningPasses?.find(({ id }) => id === event.passId)
            : node
          if (scope) scope.readTargets = event.targets.map((target) => ({ ...target }))
        }
        break
      case 'read_target_complete': {
        const targets = event.passId
          ? node.reasoningPasses?.find(({ id }) => id === event.passId)?.readTargets
          : node.readTargets
        const target = targets?.find(({ url }) => url === event.target.url)
        if (target) Object.assign(target, event.target)
        break
      }
      case 'search_complete':
        node.discoveredSources = event.results
        node.searchLimitations = event.limitations
        if (event.retrievedCount !== undefined) node.retrievedCount = event.retrievedCount
        break
      case 'extracting':
        node.status = 'extracting'
        node.workerVerifiedCount = event.learningCount
        if (event.pass)
          Object.assign(reasoningPass(node, event.passId, event.pass.kind), event.pass)
        part.progress = { ...part.progress, stage: 'extracting' }
        break
      case 'extracting_reasoning':
        appendWorkerReasoning(reasoningPass(node, event.passId, event.passKind), event.delta)
        break
      case 'worker_error':
        node.status = 'error'
        node.error = event.message
        node.searchFailureReason = event.searchFailureReason
        break
    }
    callbacks.onToolEvent?.(part.callId, event)
    if (event.type === 'extracting_reasoning') {
      streamingNodes.add(node)
      schedulePublish()
    } else publish()
  }

  async function runEvidenceJobs(
    jobs: EvidenceTask[],
    parts: ToolPart[],
    language: string,
    signal: AbortSignal,
  ) {
    const start = blackboard.serialize()
    const remainingReads = options.canReadSources ? blackboard.remainingReads() : 0
    const explicitUrls = jobs.flatMap(({ task }) => (task.action === 'read' ? task.urls : []))
    const http = options.mode === 'server'
    const pool = http
      ? undefined
      : createEvidenceReadPool(remainingReads, start.attemptedReadUrls, explicitUrls)
    const httpQuotas = new Map<EvidenceTask, number>()
    if (http) {
      // Single-tool HTTP workers cannot share reservations. Assign disjoint budget slices up front.
      const searches = jobs.filter(({ task }) => task.action === 'search')
      const perSearch = searches.length === 1 ? sourceReadLimits.perNode : 1
      let unreserved = Math.max(0, remainingReads - explicitUrls.length)
      for (const job of searches) {
        const quota = Math.min(perSearch, unreserved)
        httpQuotas.set(job, quota)
        unreserved -= quota
      }
    }
    const sharedInput = {
      rootQuery: blackboard.rootQuery,
      language,
      scopeConstraints: blackboard.getScopeConstraints(),
      coveredSourceHashes: start.extractedSourceHashes,
      attemptedReadUrls: start.attemptedReadUrls,
    }
    const outcomes = new Map<EvidenceTask, WorkerNodeOutcome>()
    const announcedReads = new Map<EvidenceTask, string[]>()
    const lastEvidenceFinish = new Map<ToolPart, number>()
    const remainingByPart = new Map<ToolPart, number>()
    for (const { part } of jobs) remainingByPart.set(part, (remainingByPart.get(part) ?? 0) + 1)
    const aborted = new Set<EvidenceTask>()
    const activeNodeIds = new Set<string>()
    function startJob(job: EvidenceTask) {
      const { part, node } = job
      workerStateChanged = true
      node.startedAtMs = Date.now()
      part.startedAtMs ??= node.startedAtMs
      part.status = 'running'
      activeNodeIds.add(node.id)
      part.progress = {
        ...part.progress,
        stage: 'queued',
        activeNodeIds: part.linkedNodeIds?.filter((id) => activeNodeIds.has(id)),
        totalCount: part.linkedNodeIds?.length,
      }
      publish()
    }
    function stampCompletion(node: ResearchGraphNode) {
      if (node.completedAtMs !== undefined || node.startedAtMs === undefined) return
      node.completedAtMs = Math.max(node.startedAtMs, Date.now())
      node.durationMs = node.completedAtMs - node.startedAtMs
      node.updatedAt = new Date(node.completedAtMs).toISOString()
    }
    function settleJob(job: EvidenceTask) {
      workerStateChanged = true
      const { part, node } = job
      stampCompletion(node)
      if (node.completedAtMs !== undefined) {
        lastEvidenceFinish.set(
          part,
          Math.max(lastEvidenceFinish.get(part) ?? node.completedAtMs, node.completedAtMs),
        )
      }
      activeNodeIds.delete(node.id)
      if (part.progress)
        part.progress.activeNodeIds = part.linkedNodeIds?.filter((id) => activeNodeIds.has(id))
      const remaining = remainingByPart.get(part)! - 1
      remainingByPart.set(part, remaining)
      const finishedAtMs = lastEvidenceFinish.get(part)
      if (!remaining && part.startedAtMs !== undefined && finishedAtMs !== undefined)
        part.durationMs = Math.max(0, finishedAtMs - part.startedAtMs)
      if (!signal.aborted) publish()
    }
    function receiveProgress(job: EvidenceTask, event: AgentToolProgressEvent) {
      if (event.type === 'worker_complete' && event.nodeId === job.node.id) {
        flushStream()
        if (outcomes.has(job)) return
        outcomes.set(job, event.outcome)
        recordUsage(event.outcome.tokenUsage)
        job.node.timings = event.outcome.timings
        stampCompletion(job.node)
        if (signal.aborted) aborted.add(job)
        callbacks.onToolEvent?.(job.part.callId, event)
      } else if (!signal.aborted) {
        if (event.type === 'reading_source')
          announcedReads.set(job, [...(announcedReads.get(job) ?? []), ...event.urls])
        applyWorkerProgress(job, event)
      }
    }
    function makeRequest(job: EvidenceTask): AgentToolRequest {
      const { task } = job
      const { nodeId, parentNodeId } = task
      const input = { ...sharedInput, nodeId, parentNodeId }
      if (task.action === 'read') {
        return {
          toolName: 'read_sources',
          input: { ...input, urls: task.urls, researchGoal: task.researchGoal },
          signal,
        }
      }
      const { action: _action, nodeId: _node, parentNodeId: _parent, ...plan } = task
      const autoReadPool = pool?.forNode(nodeId)
      return {
        toolName: 'research_search',
        input: {
          ...input,
          plan,
          searchLanguage,
          remainingReads: autoReadPool
            ? Math.min(sourceReadLimits.perNode, autoReadPool.remainingReads())
            : (httpQuotas.get(job) ?? 0),
          ...(autoReadPool
            ? { autoReadPool }
            : { attemptedReadUrls: [...start.attemptedReadUrls, ...explicitUrls] }),
        },
        signal,
      }
    }
    const settled = await Promise.allSettled(
      jobs.map((job) =>
        limit(async () => {
          try {
            throwIfAborted(signal)
            startJob(job)
            for await (const event of transport.runTool(makeRequest(job)))
              receiveProgress(job, event)
          } catch (error) {
            if (signal.aborted || isAbortError(error)) aborted.add(job)
            else job.node.error = getStreamErrorMessage({ error })
          } finally {
            settleJob(job)
          }
        }),
      ),
    )
    const commitOrder = [...jobs].sort(
      (left, right) => parts.indexOf(left.part) - parts.indexOf(right.part),
    )
    const pendingJobs = new Set(jobs)
    try {
      for (const job of commitOrder) {
        const { part, node, task } = job
        const outcome = outcomes.get(job)
        // If a started request drops before reporting its outcome, its reserved reads may have run.
        const reservedReads =
          task.action === 'read'
            ? task.urls.length
            : (httpQuotas.get(job) ?? pool?.reservedFor(node.id).length)
        blackboard.recordReadAttempts(outcome?.readUrlsAttempted ?? announcedReads.get(job) ?? [], {
          countRepeatedAttempts: true,
          minimumAttempts: !outcome && node.startedAtMs !== undefined ? reservedReads : undefined,
        })
        if (outcome) {
          blackboard.recordDiscoveredSources(node.id, outcome.discoveredSources)
          if (outcome.discoveredLinks?.length)
            blackboard.recordDiscoveredLinks(node.id, outcome.discoveredLinks)
          blackboard.mergeExtractedSourceHashes(outcome.extractedSourceHashes)
          node.discoveredSources = outcome.discoveredSources
          node.searchAssessment = outcome.assessment
          node.searchLimitations = outcome.limitations
          node.searchPlan = outcome.plan ?? node.searchPlan
          node.searchFailureReason = outcome.searchFailureReason
          node.error = outcome.error ?? node.error
        } else if (node.discoveredSources?.length) {
          blackboard.recordDiscoveredSources(node.id, node.discoveredSources)
        }
        delete node.workerVerifiedCount
        const wasAborted = aborted.has(job) || (signal.aborted && !outcome)
        if (wasAborted && !outcome?.learnings.length) {
          node.status = 'interrupted'
          blackboard.releasePendingNode(node.id)
        } else {
          const previousCount = blackboard.getLearnings().length
          const status =
            !outcome?.learnings.length && node.error ? 'error' : (outcome?.status ?? 'error')
          if (status !== 'error') {
            for (const attempt of outcome?.attemptedSearches ?? [])
              blackboard.recordAttemptedSearch(attempt)
          }
          node.error ??= !outcome ? 'No completed worker outcome was received.' : undefined
          const learnings = blackboard.recordTaskOutcome({
            ...outcome,
            nodeId: node.id,
            parentNodeId: task.parentNodeId,
            action: task.action,
            query: task.action === 'read' ? task.query : (outcome?.query ?? task.query),
            researchGoal: outcome?.researchGoal ?? task.researchGoal,
            status,
            error: node.error,
          })
          node.learningIndices = learnings.map((_, index) => previousCount + index + 1)
          node.verifiedCount = node.learningIndices.length
          node.status = status === 'verified' ? 'completed' : status
        }
        if (node.completedAtMs === undefined) node.updatedAt = now()
        if (part.progress && (node.status === 'completed' || node.status === 'no_evidence')) {
          part.progress.completedCount = (part.progress.completedCount ?? 0) + 1
        }
        pendingJobs.delete(job)
      }
    } finally {
      for (const { node } of pendingJobs) blackboard.releasePendingNode(node.id)
    }
    for (const part of new Set(jobs.map(({ part }) => part))) {
      const related = commitOrder.filter((job) => job.part === part)
      const counts = {
        verifiedLearningCount: related.reduce((sum, { node }) => sum + node.verifiedCount, 0),
        discoveredSourceCount: new Set(
          related.flatMap(({ node }) => (node.discoveredSources ?? []).map(({ url }) => url)),
        ).size,
        readPageCount: new Set(
          related.flatMap(({ node }) =>
            (node.discoveredSources ?? [])
              .filter(({ sourceType }) => sourceType === 'page')
              .map(({ url }) => url),
          ),
        ).size,
      }
      const interrupted = related.some(({ node }) => node.status === 'interrupted')
      const error = related.find(({ node }) => node.status === 'error')?.node.error
      const message = interrupted
        ? 'Tool execution interrupted; earlier verified evidence is preserved.'
        : counts.verifiedLearningCount
          ? 'Verified evidence added.'
          : (error ?? 'No new verified evidence.')
      const seenPreviewUrls = new Set<string>()
      const discoveredSources = related
        .flatMap(({ node }) => node.discoveredSources ?? [])
        .filter(({ url }) => {
          if (seenPreviewUrls.has(url)) return false
          seenPreviewUrls.add(url)
          return true
        })
        .slice(0, 8)
        .map(({ url, title, publishedAt, sourceType }) => ({
          url,
          ...(title && { title: title.slice(0, 160) }),
          ...(publishedAt && { publishedAt }),
          ...(sourceType && { sourceType }),
        }))
      setToolResult(
        part,
        interrupted
          ? 'interrupted'
          : counts.verifiedLearningCount
            ? 'ok'
            : error
              ? 'error'
              : 'no_evidence',
        message,
        counts,
        {
          ...(interrupted && { preservedLearningCount: counts.verifiedLearningCount }),
          ...(part.toolName === 'read_sources' && { skipped: skippedReads.get(part) ?? [] }),
          ...(discoveredSources.length && { discoveredSources }),
          nodes: related.map(({ node }) => ({
            id: node.id,
            status: node.status,
            learningIndices: node.learningIndices,
            error: node.error,
          })),
        },
      )
    }
    // The per-job catch handles transport errors; keep unexpected task failures visible as well.
    const rejected = settled.find((result) => result.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
    await checkpoint()
  }

  async function runReport(part: ToolPart, language: string, signal: AbortSignal) {
    const learnings = blackboard.getFinalLearnings()
    if (!learnings.length) {
      setToolResult(part, 'error', 'NO_VERIFIED_EVIDENCE')
      return
    }
    const current = activeReport()
    const base = { rootQuery: blackboard.rootQuery, learnings, language }
    const patch = part.toolName === 'patch_report'
    const parsed = (patch ? patchReportInputSchema : writeReportInputSchema).safeParse(part.input)
    if (!parsed.success || (patch && !current)) {
      setToolResult(
        part,
        'error',
        patch && !current
          ? 'There is no active report to patch.'
          : `Invalid ${part.toolName} arguments.`,
      )
      return
    }
    const patchInput = patch ? patchReportInputSchema.parse(parsed.data) : undefined
    const request: AgentToolRequest =
      patchInput && current
        ? {
            toolName: 'patch_report',
            input: {
              ...base,
              ...patchInput,
              currentReport: current.markdown,
              currentCitationCount: current.citationCount,
              includeDocumentIntro: includesReportIntro(
                current.markdown,
                patchInput.instruction,
                patchInput.targetHeadings,
              ),
            },
            signal,
          }
        : { toolName: 'write_report', input: { ...base, ...parsed.data }, signal }
    part.status = 'running'
    part.startedAtMs = Date.now()
    part.progress = { stage: patch ? 'patching_report' : 'writing_report' }
    publish()
    let outcome: ReportOutcome | undefined
    let failure: string | undefined
    let revisionIssues: Extract<AgentToolProgressEvent, { type: 'worker_error' }>['revisionIssues']
    try {
      for await (const event of transport.runTool(request)) {
        throwIfAborted(signal)
        callbacks.onToolEvent?.(part.callId, event)
        if (event.type === 'report_complete' && !outcome) {
          outcome = event.outcome
          recordUsage(outcome.tokenUsage)
        }
        if (event.type === 'worker_error') {
          failure = event.message
          revisionIssues = event.revisionIssues
        }
      }
      throwIfAborted(signal)
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        setToolResult(part, 'interrupted', 'Report generation was interrupted.')
        throw error
      }
      const feedback = reportRevisionWorkerError(error)
      failure = feedback?.message ?? getStreamErrorMessage({ error })
      revisionIssues = feedback?.revisionIssues
    }
    if (failure || !outcome || outcome.kind !== part.toolName) {
      setToolResult(
        part,
        'error',
        failure ?? 'No complete report was received.',
        {},
        revisionIssues ? { revisionIssues } : {},
      )
      return
    }
    const { kind, tokenUsage: _, ...report } = outcome
    const version = {
      ...report,
      id: createRuntimeId(),
      version: (thread.reports.at(-1)?.version ?? 0) + 1,
      title:
        kind === 'write_report'
          ? outcome.title
          : (listReportHeadings(report.markdown, 1)[0]?.slice(0, 200) ?? current!.title),
      citedCount: report.citedCount ?? new Set(report.citedIndices).size,
      learningPoolCount: report.learningPoolCount ?? learnings.length,
      parentVersionId: current?.id,
      sourceToolCallId: part.callId,
      createdAt: now(),
      ...(patchInput && { patchSummary: patchInput.instruction }),
    }
    thread.reports.push(version)
    thread.activeReportId = version.id
    setToolResult(
      part,
      'ok',
      `Report v${version.version} is ready.`,
      {
        reportVersion: version.version,
        ...(kind === 'patch_report' && { changedBlockCount: outcome.changedBlockIds.length }),
      },
      {
        headings: version.headings,
        message: `Report v${version.version} is ready. When the requested work is done, summarize the core conclusion and material risks briefly; do not repeat the report or its GenUI cards. The system finalizes the plan automatically; no update_plan call is needed.`,
      },
    )
    await checkpoint()
  }

  async function runBatch(
    assistant: AssistantThreadMessage,
    available: ToolAvailability,
    forceFinalize: boolean,
    language: string,
    signal: AbortSignal,
  ) {
    const parts = assistant.parts.filter((part) => part.type === 'tool_call')
    let clarification: ClarificationPart | undefined
    try {
      throwIfAborted(signal)
      for (const part of parts.filter(({ toolName }) => toolName === 'update_plan')) {
        part.startedAtMs = Date.now()
        try {
          if (!available.canUpdatePlan) throw new Error('update_plan is unavailable.')
          const { scopeUpdate, ...plan } = updatePlanInputSchema.parse(part.input)
          const scope = scopeUpdate
            ? blackboard.updateScopeConstraints(scopeUpdate)
            : blackboard.getScopeConstraints()
          thread.currentPlan = { ...plan, updatedAt: now() }
          assistant.parts.push({ type: 'plan', ...plan, scopeVersion: scope.version })
          setToolResult(part, 'ok', 'Research plan updated.', {}, { scopeVersion: scope.version })
        } catch (error) {
          setToolResult(part, 'error', getStreamErrorMessage({ error }))
        }
      }
      const jobs = planEvidence(parts, available, forceFinalize)
      if (jobs.length) {
        publish()
        await runEvidenceJobs(jobs, parts, language, signal)
      }
      throwIfAborted(signal)
      const reports = parts.filter(
        ({ toolName }) => toolName === 'write_report' || toolName === 'patch_report',
      )
      for (const [index, part] of reports.entries()) {
        const reportAllowed =
          !forceFinalize ||
          (part.toolName === 'write_report' ? available.canWriteReport : available.canPatchReport)
        if (index === 0 && reportAllowed) await runReport(part, language, signal)
        else
          setToolResult(
            part,
            'error',
            index
              ? 'Only one report operation may run per turn.'
              : 'This report operation is unavailable.',
          )
      }
      throwIfAborted(signal)
      for (const part of parts.filter(({ toolName }) => toolName === 'ask_user')) {
        part.startedAtMs = Date.now()
        const parsed = askUserInputSchema.safeParse(part.input)
        if (clarification || !available.canAskUser || !parsed.success) {
          setToolResult(part, 'error', 'Unable to present this clarification.')
          continue
        }
        clarification = { type: 'clarification', requestId: part.callId, ...parsed.data }
        assistant.parts.push(clarification)
        setToolResult(
          part,
          'ok',
          'Clarification presented to the user.',
          {},
          { status: 'presented_to_user' },
        )
      }
    } finally {
      if (signal.aborted) {
        for (const part of parts) {
          if (part.status === 'pending' || part.status === 'running')
            setToolResult(part, 'interrupted', 'Execution was interrupted.')
        }
      }
      await checkpoint()
    }
    return clarification
  }

  function setFailure(message: string, code?: AgentErrorCode, retryable = false) {
    thread.status = 'error'
    thread.lastError = { message, code, retryable, occurredAt: now() }
  }

  function finalizePlanOnCompletion(forceFinalize: boolean) {
    const plan = thread.currentPlan
    if (!plan) return

    const steps = plan.steps.map<PlanStep>((step) => {
      if (step.status === 'in_progress') return { ...step, status: 'completed' }
      if (step.status === 'pending')
        return { ...step, status: forceFinalize ? 'skipped' : 'completed' }
      return step
    })
    thread.currentPlan = { ...plan, steps, updatedAt: now() }
  }

  async function runLoop() {
    let turns = 0
    try {
      await checkpoint()
      while (!stopRequested) {
        const controller = new AbortController()
        step = controller
        const { signal } = controller
        const forceFinalize = turns >= maxTurns
        try {
          await drainSteeringQueue()
          throwIfAborted(signal)
          const responseLanguage = resolveConversationLanguage(
            thread.messages.flatMap((message) =>
              message.role === 'user' && message.kind !== 'clarification' ? [message.content] : [],
            ),
            options.fallbackLocale,
            options.explicitLanguage,
          )
          const available = availability(forceFinalize)
          const leadStartedAt = performance.now()
          let lead = await leadTurn(signal, available, responseLanguage, false, turns + 1)
          if (
            lead.failure?.retryable &&
            (lead.failure.code === 'validation' ||
              lead.failure.code === 'truncated' ||
              lead.failure.code === 'empty_turn')
          ) {
            thread.lastRetry = {
              turn: turns + 1,
              code: lead.failure.code,
              durationMs: Math.round(performance.now() - leadStartedAt),
              occurredAt: now(),
            }
            ;(thread.diagnosticEvents ??= []).push({ type: 'turn_retry', ...thread.lastRetry })
            await checkpoint()
            throwIfAborted(signal)
            lead = await leadTurn(signal, available, responseLanguage, true, turns + 1)
          }
          if (lead.failure) {
            setFailure(lead.failure.message, lead.failure.code, lead.failure.retryable)
            return
          }
          turns++
          let clarification: ClarificationPart | undefined
          const toolCalls = lead.assistant.parts.filter((part) => part.type === 'tool_call')
          try {
            await checkpoint()
            if (toolCalls.length)
              clarification = await runBatch(
                lead.assistant,
                available,
                forceFinalize,
                responseLanguage,
                signal,
              )
            throwIfAborted(signal)
          } catch (error) {
            if (signal.aborted) {
              for (const part of lead.assistant.parts) {
                if (part.type === 'tool_call' && part.status === 'pending')
                  setToolResult(part, 'interrupted', 'Execution was interrupted.')
              }
            }
            throw error
          }
          if (thread.steeringQueue.length) {
            if (forceFinalize) turns = 0
            continue
          }
          if (clarification) {
            thread.status = 'awaiting_user'
            return
          }
          const finishedWithPlan =
            toolCalls.every(
              (part) => part.toolName === 'update_plan' && part.outputSummary?.status === 'ok',
            ) &&
            lead.assistant.parts.some((part) => part.type === 'text' && part.markdown.trim()) &&
            thread.currentPlan?.steps.every(
              ({ status }) => status === 'completed' || status === 'skipped',
            )
          if (!toolCalls.length || forceFinalize || finishedWithPlan) {
            finalizePlanOnCompletion(forceFinalize)
            thread.status = 'completed'
            return
          }
        } catch (error) {
          if (signal.reason instanceof SteeringInterruptError && !stopRequested) {
            if (forceFinalize) turns = 0
            continue
          }
          if (stopRequested) break
          throw error
        } finally {
          step = undefined
        }
      }
      thread.status = activeReport() ? 'completed' : 'idle'
    } catch (error) {
      setFailure(
        getStreamErrorMessage({ error }),
        isTimeoutError(error) ? 'timeout' : isAbortError(error) ? 'aborted' : 'unknown',
        isTimeoutError(error),
      )
    } finally {
      await checkpoint()
    }
  }

  function startRun(): Promise<void> {
    stopRequested = false
    thread.status = 'running'
    delete thread.lastError
    if (options.mode)
      thread.runMeta = {
        ...thread.runMeta,
        mode: options.mode,
        searchProvider: searchProviderSchema.safeParse(options.searchProvider).data,
      }
    const run = Promise.resolve().then(runLoop)
    activeRun = run.finally(() => {
      activeRun = undefined
    })
    return activeRun
  }

  function persistQueue() {
    void checkpoint().catch(() => {
      /* The storage adapter reports failures to the UI. */
    })
  }

  function enqueueSteering(content: string) {
    if (!content.trim()) return ''
    const id = createRuntimeId()
    thread.steeringQueue.push({ id, content, createdAt: now() })
    persistQueue()
    return id
  }

  async function interruptAndSteer(targetIdOrText?: string) {
    const content = targetIdOrText?.trim()
    if (content && !thread.steeringQueue.some(({ id }) => id === content)) enqueueSteering(content)
    if (activeRun && thread.status === 'running') {
      if (thread.steeringQueue.length) step?.abort(new SteeringInterruptError())
      return activeRun
    }
    if (activeRun) await activeRun
    if (thread.steeringQueue.length) return startRun()
  }

  return {
    getThread: () => cloneThread(thread),
    async sendMessage(content, sendOptions) {
      if (!content.trim()) return
      if (activeRun && thread.status === 'running') {
        if (sendOptions?.interrupt) {
          const run = interruptAndSteer(content)
          sendOptions.onAccepted?.()
          return run
        }
        enqueueSteering(content)
        sendOptions?.onAccepted?.()
        return
      }
      if (activeRun) await activeRun
      if (thread.status === 'awaiting_user') {
        const clarification = pendingClarification()
        if (clarification) clarification.answered = true
        appendUser(content, 'clarification', clarification?.requestId)
      } else {
        const isInitial = !thread.messages.some((message) => message.role === 'user')
        if (!blackboard.rootQuery.trim() && isInitial) {
          blackboard = hydrateResearchBlackboard({ ...blackboard.serialize(), rootQuery: content })
          const root = thread.graph.nodes.find(({ id }) => id === blackboard.anchorNodeId)
          if (root && !root.label) root.label = content
        }
        if (thread.status === 'completed')
          Object.assign(thread.settings, blackboard.grantFollowUpBudget(FOLLOWUP_BUDGET_TOPUP))
        appendUser(content, isInitial ? 'initial' : 'followup')
      }
      const run = startRun()
      sendOptions?.onAccepted?.()
      return run
    },
    enqueueSteering,
    editSteering(id, content) {
      const queued = thread.steeringQueue.find((item) => item.id === id)
      if (!queued || !content.trim()) return
      Object.assign(queued, { content, updatedAt: now() })
      persistQueue()
    },
    removeSteering(id) {
      const index = thread.steeringQueue.findIndex((item) => item.id === id)
      if (index < 0) return
      thread.steeringQueue.splice(index, 1)
      persistQueue()
    },
    reorderSteering(orderedIds) {
      const queued = new Map(thread.steeringQueue.map((item) => [item.id, item]))
      const preferred = orderedIds.flatMap((id) => {
        const item = queued.get(id)
        queued.delete(id)
        return item ? [item] : []
      })
      thread.steeringQueue = [...preferred, ...queued.values()]
      persistQueue()
    },
    interruptAndSteer,
    stop() {
      if (!activeRun || thread.status !== 'running') return
      stopRequested = true
      step?.abort(new UserStopError())
    },
    async resumeFromCheckpoint() {
      if (activeRun) return activeRun
      if (thread.status === 'completed' || thread.status === 'awaiting_user') return
      for (const message of thread.messages) {
        if (message.role !== 'assistant') continue
        for (const part of message.parts) {
          if (part.type === 'reasoning') part.streaming = false
          if (
            part.type === 'tool_call' &&
            (part.status === 'pending' || part.status === 'running')
          ) {
            setToolResult(
              part,
              'interrupted',
              'Execution was interrupted. Earlier verified findings are preserved.',
            )
          }
        }
      }
      for (const node of thread.graph.nodes) {
        if (
          node.kind !== 'root' &&
          ['queued', 'searching', 'reading', 'extracting'].includes(node.status)
        )
          node.status = 'interrupted'
      }
      return startRun()
    },
  }
}
