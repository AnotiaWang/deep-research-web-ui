import {
  InvalidToolArgumentsError,
  NoSuchToolError,
  RetryError,
  streamText,
  type CoreMessage,
  type LanguageModelV1,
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
  ThreadMessage,
} from '~~/shared/types/agent-thread'
import type { ConfigAi, OrchestratorExecutionMode } from '~~/shared/types/config'
import { isAbortError, isTimeoutError, throwIfAborted } from '~~/shared/utils/abort'
import { getLanguageModel, getMaxOutputTokens } from '~~/shared/utils/ai-model'
import { getAiModelSettings } from '~~/shared/utils/ai-model-settings'
import { createRuntimeId } from '~~/shared/utils/id'
import { removeJsonMarkdown, structuredOutputError } from '~~/shared/utils/json'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'

export interface AgentTurnRequest extends AgentPromptContext {
  messages: ReadonlyArray<ThreadMessage>
  mode: OrchestratorExecutionMode
  signal?: AbortSignal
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

type ToolPart = Extract<AssistantMessagePart, { type: 'tool_call' }>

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

interface CoreMessageProjectionOptions {
  messages: ReadonlyArray<ThreadMessage>
  mode: 'tools' | 'json'
  isDeepSeek: boolean
  hasNativeTools?: boolean
  dynamicContext: string
  jsonSchemaInstruction?: string
  maxHistoryTokens?: number
}

export function buildCoreMessagesFromThread(options: CoreMessageProjectionOptions): CoreMessage[] {
  const { mode, isDeepSeek, jsonSchemaInstruction } = options
  const lastUserIndex = options.messages.findLastIndex(({ role }) => role === 'user')
  const groups = options.messages.map((message, index) => {
    if (message.role === 'user') {
      const prefix = message.kind === 'steering' ? '[User Steering Update]\n' : ''
      return { messages: [{ role: 'user', content: prefix + message.content }] as CoreMessage[] }
    }
    const text = message.parts
      .flatMap((part) => (part.type === 'text' ? [degradeSpecsInMarkdown(part.markdown)] : []))
      .join('\n\n')
    const reasoning = message.parts
      .flatMap((part) => (part.type === 'reasoning' ? [part.text] : []))
      .join('')
    const calls = message.parts.filter((part) => part.type === 'tool_call')
    if (!calls.length && !text.trim()) return { messages: [] as CoreMessage[] }
    if (mode === 'tools' && options.hasNativeTools === false && calls.length) {
      const summaries = calls.map((call) => {
        const { status, message } = toolResultSummary(call)
        return `Tool ${call.toolName} (${status}): ${message}`
      })
      return {
        messages: [
          { role: 'assistant', content: [text, ...summaries].filter(Boolean).join('\n\n') },
        ] as CoreMessage[],
      }
    }
    const makeResults = (compact: boolean): CoreMessage => {
      const results = calls.map((call) => ({
        toolCallId: call.callId,
        toolName: call.toolName,
        result: serializeToolResult(call, compact),
      }))
      return mode === 'json'
        ? { role: 'user', content: `<tool_results>\n${JSON.stringify(results)}\n</tool_results>` }
        : { role: 'tool', content: results.map((result) => ({ type: 'tool-result', ...result })) }
    }
    const assistant: CoreMessage =
      mode === 'json'
        ? {
            role: 'assistant',
            content: JSON.stringify({
              ...(text.trim() && { reply: text }),
              ...(calls.length && {
                toolCalls: calls.map(({ toolName, input: args }) => ({ toolName, args })),
              }),
            }),
          }
        : calls.length
          ? {
              role: 'assistant',
              content: [
                ...(text.trim() ? [{ type: 'text' as const, text }] : []),
                ...calls.map(({ callId: toolCallId, toolName, input: args }) => ({
                  type: 'tool-call' as const,
                  toolCallId,
                  toolName,
                  args,
                })),
              ],
              ...(isDeepSeek &&
                index > lastUserIndex && {
                  providerOptions: { openaiCompatible: { reasoning_content: reasoning } },
                }),
            }
          : { role: 'assistant', content: text }
    return calls.length
      ? { messages: [assistant, makeResults(false)], compact: () => makeResults(true) }
      : { messages: [assistant] }
  })
  const toolGroups = groups.filter((group) => group.compact)
  const cost = (value: CoreMessage[]) => countTokens(JSON.stringify(value))
  let total = groups.reduce((sum, group) => sum + cost(group.messages), 0)
  const limit =
    options.maxHistoryTokens ??
    Math.floor(promptTokenBudget({ system: options.dynamicContext }) * 0.65)
  for (const group of toolGroups.slice(0, -2)) {
    if (total <= limit) break
    total -= cost(group.messages)
    group.messages[1] = group.compact!()
    total += cost(group.messages)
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

function providerStatus(error: unknown): number | undefined {
  const value = providerError(error)
  const detail = value?.error
  const code = value?.code ?? detail?.code
  return (
    value?.statusCode ??
    value?.status ??
    detail?.statusCode ??
    detail?.status ??
    (/^[45]\d\d$/.test(String(code)) ? Number(code) : undefined)
  )
}

export function isUnsupportedToolsError(error: unknown): boolean {
  const cause = RetryError.isInstance(error) ? error.lastError : error
  if (InvalidToolArgumentsError.isInstance(cause) || NoSuchToolError.isInstance(cause)) return false
  const value = providerError(cause)
  const detail = value?.error
  if (value?.name === 'AbortError' || detail?.name === 'AbortError') return false
  const status = providerStatus(cause)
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
  const status = providerStatus(cause)
  let code: AgentErrorCode = 'unknown'
  if (isTimeoutError(cause)) code = 'timeout'
  else if (signal?.aborted || isAbortError(cause)) code = 'aborted'
  else if (
    InvalidToolArgumentsError.isInstance(cause) ||
    NoSuchToolError.isInstance(cause) ||
    cause instanceof z.ZodError
  )
    code = 'validation'
  else if (status) code = status >= 500 || status === 429 ? 'upstream' : 'http'
  else if (cause instanceof TypeError && /fetch|network/i.test(cause.message)) code = 'network'
  return {
    type: 'error',
    code,
    message: getStreamErrorMessage({ error: cause }),
    retryable: ['timeout', 'validation', 'upstream', 'network'].includes(code),
  }
}

export async function* runAgentTurnLocal(
  req: AgentTurnRequest,
  aiConfig: ConfigAi,
  createModel: (config: ConfigAi) => LanguageModelV1 = getLanguageModel,
): AsyncGenerator<AgentTurnEvent> {
  try {
    throwIfAborted(req.signal)
    let mode = resolveOrchestratorMode(aiConfig, req.mode)
    let committedOutput = false
    const model = createModel(aiConfig)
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
            isDeepSeek: model.provider === 'deepseek.chat',
            hasNativeTools,
            dynamicContext,
            jsonSchemaInstruction,
            maxHistoryTokens,
          }),
          ...(mode === 'tools' && hasNativeTools && { tools, toolChoice: 'auto' as const }),
          maxTokens,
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
              result.finishReason = part.finishReason
              break
            case 'reasoning':
              result.reasoning += part.textDelta
              yield { type: 'reasoning-delta', delta: part.textDelta }
              break
            case 'text-delta':
              result.text += part.textDelta
              if (mode === 'tools') {
                committedOutput = true
                yield { type: 'text-delta', delta: part.textDelta }
              }
              break
            case 'tool-call': {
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
                args: part.args,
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
          }
          return
        }
        if (result.finishReason === 'error' || result.finishReason === 'content-filter') {
          yield {
            type: 'error',
            code: 'upstream',
            message: 'The AI provider did not complete the turn.',
            retryable: false,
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
          }
          return
        }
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
    yield classifyTurnError(error, req.signal)
  }
}

export function createLocalAgentTransport(
  dependencies: WorkerDeps,
  createModel?: (config: ConfigAi) => LanguageModelV1,
): AgentTransport {
  return {
    runTurn: (req) =>
      runAgentTurnLocal(
        { ...req, signal: req.signal ?? dependencies.signal },
        dependencies.aiConfig,
        createModel,
      ),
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
          return runPatchReportWorker(req.input, deps)
      }
    },
  }
}
