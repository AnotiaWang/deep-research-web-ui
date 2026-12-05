import type { AgentTransport } from '~~/lib/agent/transport'
import { normalizeConcurrencyLimit } from '~~/lib/core/rate-limit'
import type { AgentToolProgressEvent, BlackboardBudget } from '~~/shared/types/agent-thread'
import type { ConfigWebSearchProvider } from '~~/shared/types/config'
import {
  abortable,
  isTimeoutError,
  OperationTimeoutError,
  throwIfAborted,
} from '~~/shared/utils/abort'
import {
  agentApiLimits,
  projectAgentHistory,
  projectAgentPlan,
  type AgentToolSSEEvent,
  type AgentTurnSSEEvent,
} from '~~/shared/utils/agent-api'
import { researchInputLimits, researchRequestLimits } from '~~/shared/utils/research-input'
import { researchLearningLimits } from '~~/shared/utils/research-learning'
import { AccessDeniedError, useAccessPassword } from '~/composables/useAccessPassword'
import { useWebSearch } from '~/composables/useWebSearch'
import { parseSSEStream } from '~/utils/sse'

export interface AgentCapabilities {
  canRead: boolean
  searchProvider: ConfigWebSearchProvider
  concurrencyLimit: number
}

export interface WorkspaceAgentTransport extends AgentTransport {
  readonly mode: 'client' | 'server'
  getCapabilities(): AgentCapabilities
}

interface TransportTimeouts {
  turnTimeoutMs: number
  toolTimeoutMs: number
}

interface ServerAgentTransportOptions extends TransportTimeouts {
  capabilities: AgentCapabilities
  baseURL?: string
  headers: () => Record<string, string>
  onUnauthorized: () => void
  accessDeniedMessage?: () => string
  fetch?: typeof fetch
}

const SERVER_BUDGET_LIMIT = 64

function projectBudget(budget: BlackboardBudget): BlackboardBudget {
  function project(max: number, used: number) {
    if (max <= SERVER_BUDGET_LIMIT && used <= SERVER_BUDGET_LIMIT) return { max, used }
    const remaining = Math.min(SERVER_BUDGET_LIMIT, Math.max(0, max - used))
    used = Math.min(used, SERVER_BUDGET_LIMIT - remaining)
    return { max: used + remaining, used }
  }
  const searches = project(budget.maxSearches, budget.usedSearches)
  const reads = project(budget.maxReads, budget.usedReads)
  return {
    maxSearches: searches.max,
    usedSearches: searches.used,
    maxReads: reads.max,
    usedReads: reads.used,
  }
}

async function* withTimeout<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => AsyncIterable<T>,
  keepOnTimeout?: (event: T) => boolean,
): AsyncGenerator<T> {
  throwIfAborted(callerSignal)
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(callerSignal?.reason)
  callerSignal?.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(new OperationTimeoutError('The agent operation timed out.'))
  }, timeoutMs)
  try {
    for await (const event of run(controller.signal)) {
      if (
        controller.signal.aborted &&
        (callerSignal?.aborted ||
          !isTimeoutError(controller.signal.reason) ||
          !keepOnTimeout?.(event))
      )
        throwIfAborted(controller.signal)
      yield event
    }
    throwIfAborted(controller.signal)
  } catch (error) {
    throwIfAborted(controller.signal)
    throw error
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
  }
}

/** The wire format is the core request/event contract, with the local AbortSignal omitted. */
export function createServerAgentTransport(
  options: ServerAgentTransportOptions,
): WorkspaceAgentTransport {
  const baseURL = (options.baseURL ?? '').replace(/\/+$/, '')
  async function* post<T>(path: string, body: unknown, signal: AbortSignal): AsyncGenerator<T> {
    const response = await (options.fetch ?? globalThis.fetch)(`${baseURL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...options.headers() },
      body: JSON.stringify(body),
      signal,
    })
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 401) options.onUnauthorized()
      throw new AccessDeniedError(options.accessDeniedMessage?.() ?? 'Access denied.')
    }
    for await (const value of parseSSEStream(response)) {
      if (!value || typeof value !== 'object' || typeof value.type !== 'string')
        throw new Error('The server returned an invalid agent SSE frame.')
      if (value.type === 'error' && value.code === 'timeout') {
        throw new OperationTimeoutError(
          typeof value.message === 'string' ? value.message : 'The agent operation timed out.',
        )
      }
      yield value as T
    }
  }
  return {
    mode: 'server',
    getCapabilities: () => options.capabilities,
    runTurn({ signal, onRunMeta, ...body }) {
      return withTimeout(options.turnTimeoutMs, signal, async function* (combinedSignal) {
        const { projectAgentBlackboardContext } = await abortable(
          import('~~/lib/agent/prompts'),
          combinedSignal,
        )
        const { currentPlan, activeReportSummary, availability } = body
        for await (const event of post<AgentTurnSSEEvent>(
          '/api/agent/turn',
          {
            messages: projectAgentHistory(body.messages),
            blackboard: {
              ...projectAgentBlackboardContext(body.blackboard),
              budget: projectBudget(body.blackboard.budget),
            },
            currentPlan: currentPlan && {
              ...projectAgentPlan(currentPlan),
              updatedAt: currentPlan.updatedAt.trim().slice(0, agentApiLimits.shortDateChars),
            },
            activeReportSummary: activeReportSummary && {
              title: activeReportSummary.title.slice(0, researchLearningLimits.title),
              version: activeReportSummary.version,
              headings: activeReportSummary.headings
                .slice(0, agentApiLimits.reportHeadings)
                .map((heading) => heading.slice(0, agentApiLimits.reportHeadingChars)),
              citationCount: Math.min(
                activeReportSummary.citationCount,
                researchInputLimits.learnings,
              ),
            },
            availability: {
              canSearch: availability.canSearch,
              canRead: availability.canRead,
              canWriteReport: availability.canWriteReport,
              canPatchReport: availability.canPatchReport,
              canAskUser: availability.canAskUser,
              canUpdatePlan: availability.canUpdatePlan,
            },
            language: body.language,
            searchLanguage: body.searchLanguage,
            searchProvider: body.searchProvider,
            mode: body.mode,
          },
          combinedSignal,
        )) {
          if (event.type === 'meta') {
            onRunMeta?.({
              mode: 'server',
              aiProvider: event.provider,
              aiModel: event.model,
              ...(event.extractorModel && { extractorModel: event.extractorModel }),
              apiProtocol: event.apiProtocol,
              ...(event.reasoningEffort && { reasoningEffort: event.reasoningEffort }),
              searchProvider: event.searchProvider,
              ...(event.searchLanguage && { searchLanguage: event.searchLanguage }),
            })
          } else yield event
        }
      })
    },
    runTool({ signal, ...body }) {
      return withTimeout(options.toolTimeoutMs, signal, async function* (combinedSignal) {
        const input = {
          ...body.input,
          rootQuery: body.input.rootQuery.trim().slice(0, researchRequestLimits.originalQuery),
          ...(body.toolName === 'research_search' && {
            remainingReads: Math.min(SERVER_BUDGET_LIMIT, body.input.remainingReads),
          }),
        }
        if ('autoReadPool' in input) delete input.autoReadPool
        for await (const event of post<AgentToolSSEEvent>(
          '/api/agent/tool',
          { toolName: body.toolName, input },
          combinedSignal,
        )) {
          if (event.type === 'error') {
            yield {
              type: 'worker_error',
              nodeId: event.nodeId,
              message: event.message,
            } satisfies AgentToolProgressEvent
          } else yield event
        }
      })
    },
  }
}

export function loadAgentLoop() {
  return import('~~/lib/agent/loop')
}

export function createWorkspaceAgentTransport(
  runtime: ReturnType<typeof useRuntimeConfig>,
  configStore: ReturnType<typeof useConfigStore>,
  context:
    | {
        access: ReturnType<typeof useAccessPassword>
        accessDeniedMessage: () => string
        searchProvider: ConfigWebSearchProvider
      }
    | { nuxt: ReturnType<typeof useNuxtApp> },
): WorkspaceAgentTransport {
  const publicConfig = runtime.public
  const timeouts = {
    turnTimeoutMs: Number(publicConfig.agentTurnTimeoutMs),
    toolTimeoutMs: Number(publicConfig.agentToolTimeoutMs),
  }
  if ('access' in context) {
    const { access, accessDeniedMessage, searchProvider } = context
    return createServerAgentTransport({
      ...timeouts,
      capabilities: {
        searchProvider,
        canRead: ['tavily', 'firecrawl', 'keenable', 'parallel', 'exa', 'webrouter'].includes(
          searchProvider,
        ),
        concurrencyLimit: normalizeConcurrencyLimit(publicConfig.webSearchConcurrencyLimit),
      },
      baseURL: runtime.app.baseURL,
      headers: access.headers,
      onUnauthorized: () => (access.promptOpen.value = true),
      accessDeniedMessage,
    })
  }

  const { nuxt } = context
  // Reuse the provider's own search limiter across threads until its settings change.
  const search = computed(
    () => nuxt.runWithContext(useWebSearch) as ReturnType<typeof useWebSearch>,
  )
  const local = computed(() => {
    const options = {
      aiConfig: { ...configStore.config.ai, apiBase: configStore.aiApiBase },
      webSearchFunction: search.value,
    }
    let transport: AgentTransport | undefined
    return (create: typeof import('~~/lib/agent/transport').createLocalAgentTransport) =>
      (transport ??= create(options))
  })
  async function loadLocal(signal: AbortSignal) {
    const getTransport = local.value
    const { createLocalAgentTransport } = await abortable(import('~~/lib/agent/transport'), signal)
    return getTransport(createLocalAgentTransport)
  }
  return {
    mode: 'client',
    getCapabilities() {
      const { provider, concurrencyLimit } = configStore.config.webSearch
      return {
        searchProvider: provider,
        canRead: !!search.value.readSource,
        concurrencyLimit: normalizeConcurrencyLimit(concurrencyLimit),
      }
    },
    runTurn(request) {
      return withTimeout(timeouts.turnTimeoutMs, request.signal, async function* (signal) {
        yield* (await loadLocal(signal)).runTurn({ ...request, signal })
      })
    },
    runTool(request) {
      return withTimeout(
        timeouts.toolTimeoutMs,
        request.signal,
        async function* (signal) {
          yield* (await loadLocal(signal)).runTool({ ...request, signal })
        },
        // Account for completed reads and retain the worker's terminal error before throwing.
        (event) => event.type === 'worker_complete',
      )
    },
  }
}
