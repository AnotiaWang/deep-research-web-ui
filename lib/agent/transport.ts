import {
  InvalidToolInputError,
  NoSuchToolError,
  RetryError,
  streamText,
  type ModelMessage,
} from 'ai'
import { z } from 'zod'
import { countTokens, promptTokenBudget } from '~~/lib/ai/providers'
import { buildAgentPrompts, type AgentPromptContext } from '~~/lib/agent/prompts'
import { buildAgentJsonTurnSchema, buildAvailableTools } from '~~/lib/agent/tools'
import {
  runPatchReportWorker,
  runReadSourcesWorker,
  runSearchWorker,
  runWriteReportWorker,
  type PatchReportWorkerInput,
  type ReadSourcesWorkerInput,
  type SearchWorkerInput,
  type WorkerDeps,
  type WriteReportWorkerInput,
} from '~~/lib/agent/workers'
import {
  degradeSpecsInMarkdown,
  GENUI_LIMITS,
  specToJsonlFence,
  validateGenUISpec,
} from '~~/shared/genui/index'
import type {
  AgentErrorCode,
  AgentToolCall,
  AgentToolProgressEvent,
  AgentTurnEvent,
  AgentTurnResult,
  AssistantMessagePart,
  ReasoningProviderMetadata,
  ThreadMessage,
  ThreadRunMeta,
} from '~~/shared/types/agent-thread'
import type { ConfigAi, OrchestratorExecutionMode } from '~~/shared/types/config'
import { isAbortError, isTimeoutError, throwIfAborted } from '~~/shared/utils/abort'
import {
  getApiBase,
  getLanguageModel,
  getMaxOutputTokens,
  getResponsesBase,
  isSupportedAiProvider,
  resolveAiProtocol,
} from '~~/shared/utils/ai-model'
import {
  DEFAULT_AI_MODEL,
  getAiModelSettings,
  parseAiReasoningEffort,
} from '~~/shared/utils/ai-model-settings'
import {
  agentApiLimits,
  reasoningMetadataBytes,
  reasoningProviderMetadataSchema,
  searchProviderSchema,
} from '~~/shared/utils/agent-api'
import { classifyAiProviderError } from '~~/shared/utils/errors'
import { createRuntimeId } from '~~/shared/utils/id'
import { removeJsonMarkdown, structuredOutputError } from '~~/shared/utils/json'
import { ReportRevisionValidationError } from '~~/shared/utils/report-revision'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'

export interface AgentTurnRequest extends AgentPromptContext {
  messages: ReadonlyArray<ThreadMessage>
  mode: OrchestratorExecutionMode
  signal?: AbortSignal
  onRunMeta?: (meta: ThreadRunMeta) => void
}

export type AgentToolRequest = (
  | { toolName: 'research_search'; input: SearchWorkerInput }
  | { toolName: 'read_sources'; input: ReadSourcesWorkerInput }
  | { toolName: 'write_report'; input: WriteReportWorkerInput }
  | { toolName: 'patch_report'; input: PatchReportWorkerInput }
) & { signal?: AbortSignal }

export interface AgentTransport {
  runTurn(req: AgentTurnRequest): AsyncGenerator<AgentTurnEvent>
  runTool(req: AgentToolRequest): AsyncGenerator<AgentToolProgressEvent>
}

const publicModelIds = new Set([
  DEFAULT_AI_MODEL,
  'gpt-4o',
  'gpt-5',
  'gpt-5.1',
  'gpt-5.2',
  'gpt-6-sol',
  'gpt-6-astra',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-v4-flash',
  'deepseek-v4-pro',
])

export function publicAgentModelId(model: string | undefined) {
  return model && publicModelIds.has(model) ? model : undefined
}

export function publicAgentRunMeta(
  mode: 'server' | 'client',
  config: ConfigAi,
  searchProvider: ThreadRunMeta['searchProvider'],
  searchLanguage?: string,
): ThreadRunMeta {
  const extractorModel =
    config.extractorModel && config.extractorModel !== config.apiKey
      ? publicAgentModelId(config.extractorModel)
      : undefined
  const reasoningEffort = parseAiReasoningEffort(config.reasoningEffort)
  return {
    mode,
    aiProvider: isSupportedAiProvider(config.provider) ? config.provider : undefined,
    aiModel: config.model !== config.apiKey ? publicAgentModelId(config.model) : undefined,
    ...(extractorModel && { extractorModel }),
    apiProtocol: resolveAiProtocol(config),
    ...(reasoningEffort && { reasoningEffort }),
    searchProvider: searchProviderSchema.safeParse(searchProvider).data,
    ...(searchLanguage && { searchLanguage }),
  }
}

export function mergeAgentTokenUsage(
  previous: ThreadRunMeta['tokenUsage'],
  usage: ThreadRunMeta['tokenUsage'],
): ThreadRunMeta['tokenUsage'] {
  const total: NonNullable<ThreadRunMeta['tokenUsage']> = {}
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
    const recorded = previous?.[key]
    if (recorded !== undefined && Number.isSafeInteger(recorded) && recorded >= 0)
      total[key] = recorded
    const value = usage?.[key]
    if (value !== undefined && Number.isSafeInteger(value) && value >= 0)
      total[key] = Math.min(Number.MAX_SAFE_INTEGER, (total[key] ?? 0) + value)
  }
  return Object.keys(total).length ? total : undefined
}

export function reportRevisionWorkerError(error: unknown) {
  if (!(error instanceof ReportRevisionValidationError)) return
  const revisionIssues = error.failedBlocks.slice(0, 40).flatMap(({ blockId, issues }) =>
    issues.slice(0, 3).map(({ reason, invalidCitationNumbers }) => ({
      blockId,
      reason,
      invalidCitationNumbers: invalidCitationNumbers
        .filter((number) => /^\d{1,20}$/.test(number))
        .slice(0, 5),
    })),
  )
  const first = revisionIssues[0]
  const guidance = {
    invalid_heading: 'Keep the block as a single heading at the original level.',
    citation_range: 'Replace citation ranges with separate [n] references.',
    missing_citation: 'Keep an individual [n] reference that supports the revised text.',
    out_of_range_citation:
      'Replace the invalid references with individual [n] citations from the learning pool.',
  }
  const message = first
    ? `Block ${first.blockId}: ${first.reason}${
        first.invalidCitationNumbers.length ? ` (${first.invalidCitationNumbers.join(', ')})` : ''
      }. ${guidance[first.reason]}`
    : 'The revision contains invalid headings or citations.'
  return { type: 'worker_error' as const, message, revisionIssues }
}

async function* runPatchWithValidationFeedback(input: PatchReportWorkerInput, deps: WorkerDeps) {
  try {
    yield* runPatchReportWorker(input, deps)
  } catch (error) {
    const feedback = reportRevisionWorkerError(error)
    if (!feedback) throw error
    yield feedback
  }
}

type ToolPart = Extract<AssistantMessagePart, { type: 'tool_call' }>
type AssistantContent = Extract<ModelMessage, { role: 'assistant' }>['content']
type ReasoningPart = Extract<Exclude<AssistantContent, string>[number], { type: 'reasoning' }>

export const MAX_TOOL_RESULT_CHARS = 32_000

function toolResultSummary(call: ToolPart) {
  return {
    status: call.outputSummary?.status ?? (call.status === 'error' ? 'error' : 'interrupted'),
    message: (
      call.outputSummary?.message ??
      'Execution did not complete. Earlier verified findings are preserved.'
    ).slice(0, 500),
  }
}

function serializeToolResult(call: ToolPart, compact: boolean): string {
  const summary = toolResultSummary(call)
  if (compact) return JSON.stringify(summary)
  const payload = call.outputSummary?.toolResultPayload ?? summary
  const serialized = JSON.stringify(payload)
  if (serialized.length <= MAX_TOOL_RESULT_CHARS) return serialized
  return JSON.stringify({ ...summary, truncated: true, preview: serialized.slice(0, 4_000) })
}

interface ModelMessageProjectionOptions {
  messages: ReadonlyArray<ThreadMessage>
  mode: 'tools' | 'json'
  protocol?: ReturnType<typeof resolveAiProtocol>
  reasoningReplay?: ReturnType<typeof getAiModelSettings>['reasoningReplay']
  reasoningSource?: string
  hasNativeTools?: boolean
  dynamicContext: string
  jsonSchemaInstruction?: string
  maxHistoryTokens?: number
}

async function getReasoningSource(
  config: ConfigAi,
  protocol: ReturnType<typeof resolveAiProtocol>,
) {
  if (!globalThis.crypto?.subtle) return
  const base = protocol === 'responses' ? getResponsesBase(config) : getApiBase(config)
  // Store a route fingerprint rather than sending a server's private endpoint over SSE.
  const route = JSON.stringify([protocol, config.provider, base.replace(/\/+$/, ''), config.model])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(route))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// Count the same history as before the SDK upgrade; the new output wrapper is only a
// transport detail and must not make us compact a tool result sooner.
function historyCost(messages: ModelMessage[]) {
  return countTokens(
    JSON.stringify(
      messages.map((message) => {
        if (message.role === 'tool') {
          return {
            role: message.role,
            content: message.content.map((part) =>
              part.type === 'tool-result' && part.output.type === 'json'
                ? {
                    type: part.type,
                    toolCallId: part.toolCallId,
                    toolName: part.toolName,
                    result: part.output.value,
                  }
                : part,
            ),
          }
        }
        if (message.role === 'assistant' && Array.isArray(message.content)) {
          return {
            ...message,
            content: message.content.map((part) => {
              if (part.type === 'reasoning') return { type: part.type, text: part.text }
              if (part.type !== 'tool-call') return part
              const { input, ...call } = part
              return { ...call, args: input }
            }),
          }
        }
        return message
      }),
    ),
  )
}

export function buildCoreMessagesFromThread(
  options: ModelMessageProjectionOptions,
): ModelMessage[] {
  const { mode, protocol, reasoningReplay, reasoningSource, jsonSchemaInstruction } = options
  const lastUserIndex = options.messages.findLastIndex(({ role }) => role === 'user')
  let replayBudget: number = agentApiLimits.historyReasoningMetadataBytes
  const providerReasoning = new Map<number, ReasoningProviderMetadata>()
  if (reasoningSource) {
    for (let index = options.messages.length - 1; index >= 0; index--) {
      const message = options.messages[index]!
      if (message.role !== 'assistant') continue
      const metadata = message.parts.find(
        (part) => part.type === 'reasoning' && part.providerMetadata?.source === reasoningSource,
      )
      if (metadata?.type !== 'reasoning') continue
      const parsed = reasoningProviderMetadataSchema.safeParse(metadata.providerMetadata)
      if (!parsed.success) continue
      const size = reasoningMetadataBytes(parsed.data)
      if (size > replayBudget) continue
      replayBudget -= size
      providerReasoning.set(index, parsed.data)
    }
  }
  const groups = options.messages.map((message, index) => {
    if (message.role === 'user') {
      const prefix = message.kind === 'steering' ? '[User Steering Update]\n' : ''
      return { messages: [{ role: 'user', content: prefix + message.content }] as ModelMessage[] }
    }
    const text = message.parts
      .flatMap((part) => (part.type === 'text' ? [degradeSpecsInMarkdown(part.markdown)] : []))
      .join('\n\n')
    const reasoning = message.parts
      .flatMap((part) => (part.type === 'reasoning' ? [part.text] : []))
      .join('')
    const calls = message.parts.filter((part) => part.type === 'tool_call')
    const metadata = providerReasoning.get(index)
    const useNativeHistory =
      mode === 'tools' &&
      options.hasNativeTools !== false &&
      !(protocol === 'responses' && message.transportMode === 'json')
    const responsesReasoning =
      protocol === 'responses' && metadata?.type === 'responses' ? metadata.items : []
    const portableReasoning: ReasoningPart[] = []
    if (protocol !== 'responses') {
      if (metadata?.type === 'openrouter-chat') {
        portableReasoning.push({
          type: 'reasoning',
          text: reasoning,
          providerOptions: { openrouter: { reasoning_details: metadata.details } },
        })
      } else if (
        useNativeHistory &&
        (reasoningReplay === 'all' ||
          (calls.length &&
            (reasoningReplay === 'tool-calls' ||
              (reasoningReplay === 'tool-turn' && index > lastUserIndex))))
      ) {
        portableReasoning.push({ type: 'reasoning', text: reasoning })
      }
    }
    const responsesPart = ({
      summary,
      itemId,
      encryptedContent,
    }: (typeof responsesReasoning)[number]): ReasoningPart => ({
      type: 'reasoning',
      text: summary,
      providerOptions: { openai: { itemId, reasoningEncryptedContent: encryptedContent } },
    })
    const textContent = (value: string): AssistantContent => {
      const replay = [...portableReasoning, ...responsesReasoning.map(responsesPart)]
      return replay.length
        ? [...replay, ...(value ? [{ type: 'text' as const, text: value }] : [])]
        : value
    }
    if (!calls.length && !text.trim() && !metadata) return { messages: [] as ModelMessage[] }
    if (mode === 'tools' && !useNativeHistory && calls.length) {
      const summaries = calls.map((call) => {
        const { status, message } = toolResultSummary(call)
        return `Tool ${call.toolName} (${status}): ${message}`
      })
      return {
        messages: [
          {
            role: 'assistant',
            content: textContent([text, ...summaries].filter(Boolean).join('\n\n')),
          },
        ] as ModelMessage[],
      }
    }
    const makeResults = (compact: boolean): ModelMessage => {
      const results = calls.map((call) => ({
        toolCallId: call.callId,
        toolName: call.toolName,
        result: serializeToolResult(call, compact),
      }))
      return mode === 'json'
        ? { role: 'user', content: `<tool_results>\n${JSON.stringify(results)}\n</tool_results>` }
        : {
            role: 'tool',
            content: results.map(({ result, ...call }) => ({
              type: 'tool-result',
              ...call,
              // The v4 Chat adapters JSON-encoded this already serialized string on the wire.
              output:
                protocol === 'responses'
                  ? { type: 'text', value: result }
                  : { type: 'json', value: result },
            })),
          }
    }
    const assistant: ModelMessage =
      mode === 'json'
        ? {
            role: 'assistant',
            content: textContent(
              JSON.stringify({
                ...(text.trim() && { reply: text }),
                ...(calls.length && {
                  toolCalls: calls.map(({ toolName, input: args }) => ({ toolName, args })),
                }),
              }),
            ),
          }
        : calls.length
          ? {
              role: 'assistant',
              content: [
                ...portableReasoning,
                ...(text.trim() ? [{ type: 'text' as const, text }] : []),
                ...calls.flatMap(({ callId: toolCallId, toolName, input }) => [
                  ...responsesReasoning
                    .filter(({ beforeToolCallId }) => beforeToolCallId === toolCallId)
                    .map(responsesPart),
                  { type: 'tool-call' as const, toolCallId, toolName, input },
                ]),
                ...responsesReasoning
                  .filter(
                    ({ beforeToolCallId }) =>
                      !calls.some(({ callId }) => callId === beforeToolCallId),
                  )
                  .map(responsesPart),
              ],
            }
          : { role: 'assistant', content: textContent(text) }
    return calls.length
      ? { messages: [assistant, makeResults(false)], compact: () => makeResults(true) }
      : { messages: [assistant] }
  })
  const costs = groups.map((group) => ({ group, initialCost: historyCost(group.messages) }))
  const toolGroups = costs.filter(({ group }) => group.compact)
  let total = costs.reduce((sum, { initialCost }) => sum + initialCost, 0)
  const limit =
    options.maxHistoryTokens ??
    Math.floor(promptTokenBudget({ system: options.dynamicContext }) * 0.65)
  for (const { group, initialCost } of toolGroups.slice(0, -2)) {
    if (total <= limit) break
    total -= initialCost
    group.messages[1] = group.compact!()
    total += historyCost(group.messages)
  }
  const messages = groups.flatMap((group) => group.messages)
  if (mode === 'json' && jsonSchemaInstruction) {
    const index = messages.findLastIndex((message) => message.role === 'user')
    const lastUser = messages[index]
    if (lastUser?.role === 'user') {
      lastUser.content = `${lastUser.content}\n\n${jsonSchemaInstruction}`
    } else {
      messages.push({ role: 'user', content: jsonSchemaInstruction })
    }
  }
  return messages
}

type ProviderError = {
  name?: string
  statusCode?: number
  status?: number
  code?: string | number
  param?: string
  message?: string
  responseBody?: string
}

function providerError(error: unknown): (ProviderError & { error?: ProviderError }) | undefined {
  if (error && typeof error === 'object') return error
}

export function isUnsupportedToolsError(error: unknown): boolean {
  const cause = RetryError.isInstance(error) ? error.lastError : error
  if (InvalidToolInputError.isInstance(cause) || NoSuchToolError.isInstance(cause)) return false
  const value = providerError(cause)
  const detail = value?.error
  if (value?.name === 'AbortError' || detail?.name === 'AbortError') return false
  const status = classifyAiProviderError(cause)?.status
  if (status !== 400 && status !== 422) return false
  if (
    [value?.code, detail?.code].some((code) =>
      /^(?:tools?_not_supported|unsupported_tools?)$/i.test(String(code)),
    )
  )
    return true
  const message = [
    value?.message,
    value?.code,
    value?.param,
    value?.responseBody,
    detail?.message,
    detail?.code,
    detail?.param,
  ]
    .filter((part) => typeof part === 'string')
    .join(' ')
  return (
    /\b(tools?|tool[-_ ]?choice|function[-_ ]call(?:ing|s)?)\b/i.test(message) &&
    /unsupported|\bunavailable\b|\bnot (?:currently )?(?:support(?:ed)?|implemented|available|allowed|enabled|permitted|accepted)\b|\b(?:doesn't|does not|cannot) support\b|\b(?:unknown|unrecognized|unexpected) (?:parameter|argument|field)\b|\bonly support(?:ed|s)?\b|\bno endpoints?\b.*\bsupport\b/i.test(
      message,
    )
  )
}

export function resolveOrchestratorMode(
  aiConfig: Pick<ConfigAi, 'provider' | 'model'>,
  requested: OrchestratorExecutionMode = 'auto',
): 'tools' | 'json' {
  if (requested !== 'auto') return requested
  return getAiModelSettings(aiConfig).supportsNativeTools ? 'tools' : 'json'
}

function classifyTurnError(
  error: unknown,
  signal?: AbortSignal,
): Extract<AgentTurnEvent, { type: 'error' }> {
  const cause = signal?.aborted
    ? signal.reason
    : RetryError.isInstance(error)
      ? error.lastError
      : error
  const providerFailure = classifyAiProviderError(cause)
  const status = providerFailure?.status
  let code: AgentErrorCode = 'unknown'
  if (isTimeoutError(cause)) code = 'timeout'
  else if (signal?.aborted || isAbortError(cause)) code = 'aborted'
  else if (
    InvalidToolInputError.isInstance(cause) ||
    NoSuchToolError.isInstance(cause) ||
    cause instanceof z.ZodError
  )
    code = 'validation'
  else if (providerFailure) code = status && (status >= 500 || status === 429) ? 'upstream' : 'http'
  else if (cause instanceof TypeError && /fetch|network/i.test(cause.message)) code = 'network'
  return {
    type: 'error',
    code,
    message: providerFailure?.message ?? getStreamErrorMessage({ error: cause }),
    retryable: ['timeout', 'validation', 'upstream', 'network'].includes(code),
  }
}

export async function* runAgentTurnLocal(
  req: AgentTurnRequest,
  aiConfig: ConfigAi,
  createModel: typeof getLanguageModel = getLanguageModel,
): AsyncGenerator<AgentTurnEvent> {
  let tokenUsage: ThreadRunMeta['tokenUsage']
  try {
    throwIfAborted(req.signal)
    let mode = resolveOrchestratorMode(aiConfig, req.mode)
    let committedOutput = false
    const model = createModel(aiConfig)
    const protocol = resolveAiProtocol(aiConfig)
    const isOpenRouterChat = protocol === 'chat-completions' && aiConfig.provider === 'openrouter'
    const reasoningSource =
      protocol === 'responses' || isOpenRouterChat
        ? await getReasoningSource(aiConfig, protocol)
        : undefined
    const { reasoningReplay } = getAiModelSettings(aiConfig)
    const maxTokens = getMaxOutputTokens(aiConfig)
    const { system, dynamicContext, maxHistoryTokens } = buildAgentPrompts(req, {
      contextSize: aiConfig.contextSize,
      maxOutputTokens: maxTokens,
    })
    const tools = buildAvailableTools(req.availability)
    const hasNativeTools = Object.keys(tools).length > 0
    const schema = buildAgentJsonTurnSchema(req.availability)
    while (true) {
      const result: AgentTurnResult = { text: '', reasoning: '', toolCalls: [], resolvedMode: mode }
      const responseReasoning = new Map<
        string,
        { summary: string; toolIndex: number; itemId?: string; encryptedContent?: string }
      >()
      let routerDetails: unknown
      try {
        const jsonSchemaInstruction =
          mode === 'json'
            ? `Respond with exactly one JSON object. Provide reply text, enabled toolCalls, and/or uiSpec. Optional uiSpec may carry one structured visual spec (same component catalog); omit when prose suffices. Use uiSpec instead of embedding a spec fence in reply. Schema: ${JSON.stringify(z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }))}`
            : undefined
        const stream = streamText({
          model,
          system: `${system}\n\n---\n\n${dynamicContext}`,
          messages: buildCoreMessagesFromThread({
            messages: req.messages,
            mode,
            protocol,
            reasoningReplay,
            reasoningSource,
            hasNativeTools,
            dynamicContext,
            jsonSchemaInstruction,
            maxHistoryTokens,
          }),
          ...(mode === 'tools' && hasNativeTools && { tools, toolChoice: 'auto' as const }),
          maxOutputTokens: maxTokens,
          abortSignal: req.signal,
          onError() {
            /* Full stream errors are classified below. */
          },
        })
        const callIds = new Set<string>()
        for await (const part of stream.fullStream) {
          throwIfAborted(req.signal)
          switch (part.type) {
            case 'error':
              throw part.error
            case 'finish':
              result.finishReason = part.finishReason === 'other' ? 'unknown' : part.finishReason
              tokenUsage = mergeAgentTokenUsage(tokenUsage, part.totalUsage)
              break
            case 'finish-step': {
              const details = part.providerMetadata?.openrouter?.reasoning_details
              if (isOpenRouterChat && Array.isArray(details) && details.length)
                routerDetails = details
              break
            }
            case 'reasoning-start':
            case 'reasoning-delta':
            case 'reasoning-end': {
              if (part.type === 'reasoning-delta' && part.text) {
                result.reasoning += part.text
                yield { type: 'reasoning-delta', delta: part.text }
              }
              if (protocol === 'responses' && reasoningSource) {
                const entry = responseReasoning.get(part.id) ?? {
                  summary: '',
                  toolIndex: result.toolCalls.length,
                }
                const metadata = part.providerMetadata?.openai
                if (part.type === 'reasoning-delta') entry.summary += part.text
                if (typeof metadata?.itemId === 'string') entry.itemId = metadata.itemId
                if (typeof metadata?.reasoningEncryptedContent === 'string')
                  entry.encryptedContent = metadata.reasoningEncryptedContent
                responseReasoning.set(part.id, entry)
              }
              const details = part.providerMetadata?.openrouter?.reasoning_details
              if (isOpenRouterChat && Array.isArray(details) && details.length)
                routerDetails = details
              break
            }
            case 'text-delta':
              result.text += part.text
              if (mode === 'tools') {
                committedOutput = true
                yield { type: 'text-delta', delta: part.text }
              }
              break
            case 'tool-call': {
              const details = part.providerMetadata?.openrouter?.reasoning_details
              if (isOpenRouterChat && Array.isArray(details) && details.length)
                routerDetails = details
              if (part.invalid) throw part.error
              if (mode !== 'tools') break
              if (
                !part.toolCallId ||
                callIds.has(part.toolCallId) ||
                result.toolCalls.length >= 16
              ) {
                yield {
                  type: 'error',
                  code: 'validation',
                  message: 'Invalid or duplicate tool call ID, or too many tool calls.',
                  retryable: true,
                }
                return
              }
              callIds.add(part.toolCallId)
              const toolCall: AgentToolCall = {
                callId: part.toolCallId,
                toolName: part.toolName as AgentToolCall['toolName'],
                // Native tools only expose object schemas, and invalid inputs were rejected above.
                args: part.input as AgentToolCall['args'],
              }
              result.toolCalls.push(toolCall)
              committedOutput = true
              yield { type: 'tool-call', toolCall }
              break
            }
          }
        }
        throwIfAborted(req.signal)
        if (result.finishReason === 'length') {
          yield {
            type: 'error',
            code: 'truncated',
            message: structuredOutputError(result),
            retryable: true,
            ...(tokenUsage && { tokenUsage }),
          }
          return
        }
        if (result.finishReason === 'error' || result.finishReason === 'content-filter') {
          yield {
            type: 'error',
            code: 'upstream',
            message: 'The AI provider did not complete the turn.',
            retryable: false,
            ...(tokenUsage && { tokenUsage }),
          }
          return
        }
        if (mode === 'json') {
          let value: unknown
          try {
            value = JSON.parse(removeJsonMarkdown(result.text))
          } catch {
            /* Invalid JSON is rejected below. */
          }
          const parsed = schema.safeParse(value)
          // Keep the advertised UI schema strict, but don't lose useful output over a malformed visual.
          const envelope =
            !parsed.success && parsed.error.issues.some(({ path }) => path[0] === 'uiSpec')
              ? z
                  .object({ reply: schema.shape.reply, toolCalls: schema.shape.toolCalls })
                  .safeParse(value)
              : parsed
          if (!envelope.success) {
            yield {
              type: 'error',
              code: 'validation',
              message: structuredOutputError(result),
              retryable: true,
              ...(tokenUsage && { tokenUsage }),
            }
            return
          }
          result.text = envelope.data.reply?.trim() ?? ''
          if (parsed.success && parsed.data.uiSpec) {
            const validated = validateGenUISpec(parsed.data.uiSpec)
            if (validated.ok) {
              const fence = specToJsonlFence(validated.spec)
              const body = fence.slice('```spec\n'.length, -'```'.length)
              if (new TextEncoder().encode(body).byteLength <= GENUI_LIMITS.maxBlockBytes) {
                result.text = [result.text, fence].filter(Boolean).join('\n\n')
              }
            }
          }
          if (result.text) yield { type: 'text-delta', delta: result.text }
          for (const { toolName, args } of envelope.data.toolCalls ?? []) {
            const toolCall = { callId: createRuntimeId(), toolName, args }
            result.toolCalls.push(toolCall)
            yield { type: 'tool-call', toolCall }
          }
        }
        if (!result.text.trim() && !result.toolCalls.length) {
          yield {
            type: 'error',
            code: 'empty_turn',
            message: 'The model returned no reply or tool calls.',
            retryable: true,
            ...(tokenUsage && { tokenUsage }),
          }
          return
        }
        if (reasoningSource) {
          // The SDK can emit several summary parts for one reasoning item, with
          // the encrypted payload appearing only on its closing frames.
          const responsesItems = new Map<
            string,
            {
              itemId?: string
              encryptedContent?: string
              summary: string
              beforeToolCallId?: string
            }
          >()
          for (const [id, part] of responseReasoning) {
            const key = part.itemId ?? id
            const previous = responsesItems.get(key)
            responsesItems.set(key, {
              itemId: part.itemId,
              encryptedContent: part.encryptedContent || previous?.encryptedContent,
              summary: [previous?.summary, part.summary].filter(Boolean).join('\n'),
              beforeToolCallId: previous
                ? previous.beforeToolCallId
                : result.toolCalls[part.toolIndex]?.callId,
            })
          }
          const metadata = reasoningProviderMetadataSchema.safeParse(
            protocol === 'responses'
              ? {
                  type: 'responses',
                  source: reasoningSource,
                  items: [...responsesItems.values()].filter(
                    ({ encryptedContent }) => encryptedContent,
                  ),
                }
              : { type: 'openrouter-chat', source: reasoningSource, details: routerDetails },
          )
          if (metadata.success) result.reasoningProviderMetadata = metadata.data
        }
        if (tokenUsage) result.tokenUsage = tokenUsage
        yield { type: 'turn-complete', result }
        return
      } catch (error) {
        throwIfAborted(req.signal)
        if (
          mode !== 'tools' ||
          req.mode !== 'auto' ||
          committedOutput ||
          !isUnsupportedToolsError(error)
        )
          throw error
        mode = 'json'
        yield {
          type: 'mode-fallback',
          from: 'tools',
          to: 'json',
          reason: getStreamErrorMessage({
            error: RetryError.isInstance(error) ? error.lastError : error,
          }),
        }
      }
    }
  } catch (error) {
    yield { ...classifyTurnError(error, req.signal), ...(tokenUsage && { tokenUsage }) }
  }
}

export function createLocalAgentTransport(
  dependencies: WorkerDeps,
  createModel?: typeof getLanguageModel,
): AgentTransport {
  return {
    runTurn: (req) => {
      req.onRunMeta?.(
        publicAgentRunMeta(
          'client',
          dependencies.aiConfig,
          dependencies.webSearchFunction?.provider,
          req.searchLanguage,
        ),
      )
      return runAgentTurnLocal(
        { ...req, signal: req.signal ?? dependencies.signal },
        dependencies.aiConfig,
        createModel,
      )
    },
    runTool(req) {
      const deps = { ...dependencies, signal: req.signal ?? dependencies.signal }
      switch (req.toolName) {
        case 'research_search':
          return runSearchWorker(req.input, deps)
        case 'read_sources':
          return runReadSourcesWorker(req.input, deps)
        case 'write_report':
          return runWriteReportWorker(req.input, deps)
        case 'patch_report':
          return runPatchWithValidationFeedback(req.input, deps)
      }
    },
  }
}
