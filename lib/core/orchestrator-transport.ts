import {
  InvalidToolArgumentsError,
  NoSuchToolError,
  RetryError,
  jsonSchema,
  streamText,
  tool,
  type CoreMessage,
  type CoreUserMessage,
  type LanguageModelV1,
  type ToolCallPart,
} from 'ai'
import { z } from 'zod'
import type { ConfigAi, OrchestratorExecutionMode } from '~~/shared/types/config'
import { throwIfAborted } from '~~/shared/utils/abort'
import { getLanguageModel, getMaxOutputTokens } from '~~/shared/utils/ai-model'
import { getAiModelSettings } from '~~/shared/utils/ai-model-settings'
import { parseStreamingJson, removeJsonMarkdown } from '~~/shared/utils/json'
import { searchPlanSchema, type SearchPlan } from '~~/shared/utils/search-plan'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'

export type OrchestratorSearchAction = SearchPlan & { action: 'search'; parentNodeId: string }
export type OrchestratorReadAction = {
  action: 'read'
  parentNodeId: string
  urls: string[]
  researchGoal: string
}
export type OrchestratorAction = OrchestratorSearchAction | OrchestratorReadAction
export type OrchestratorTurnDecision = {
  decision: 'continue' | 'finish'
  stopReason?: string
  gaps: string[]
  nextTasks: OrchestratorAction[]
}
export type OrchestratorTransportEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'decision'; value: OrchestratorTurnDecision }
  | { type: 'error'; message: string }
  | { type: 'bad-end'; rawText: string; finishReason?: string }

const parentNodeId = z.string().trim().min(1)
const planSearchSchema = searchPlanSchema.extend({ parentNodeId })
export const readSourcesSchema = z.object({
  parentNodeId,
  urls: z.array(z.string().url()).min(1).max(2),
  researchGoal: z.string().trim().min(1),
})
const finishResearchSchema = z.object({
  stopReason: z.string().optional(),
  gaps: z.array(z.string()).default([]),
})
const turnSchema = finishResearchSchema.extend({
  decision: z.enum(['continue', 'finish']),
  nextTasks: z.array(
    z.discriminatedUnion('action', [
      planSearchSchema.extend({ action: z.literal('search') }),
      readSourcesSchema.extend({ action: z.literal('read') }),
    ]),
  ),
})

function toolParameters<T extends z.ZodType>(schema: T) {
  // AI SDK v4's built-in converter emits an empty schema for Zod 4 objects.
  const inputSchema = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
  return jsonSchema<z.output<T>>(inputSchema as Parameters<typeof jsonSchema>[0], {
    validate(value) {
      const parsed = schema.safeParse(value)
      return parsed.success
        ? { success: true, value: parsed.data }
        : { success: false, error: parsed.error }
    },
  })
}

const searchTools = {
  plan_search: tool({
    description: 'Plan a search to answer a research gap for an existing parent node.',
    parameters: toolParameters(planSearchSchema),
  }),
  finish_research: tool({
    description: 'End research and report the reason and any remaining gaps.',
    parameters: toolParameters(finishResearchSchema),
  }),
}
const searchAndReadTools = {
  ...searchTools,
  read_sources: tool({
    description: 'Request a closer reading of one or two sources for an existing parent node.',
    parameters: toolParameters(readSourcesSchema),
  }),
}

export function resolveOrchestratorMode(
  aiConfig: Pick<ConfigAi, 'provider' | 'model'>,
  requested: OrchestratorExecutionMode = 'auto',
): 'tools' | 'json' {
  if (requested !== 'auto') return requested
  return getAiModelSettings(aiConfig).supportsNativeTools ? 'tools' : 'json'
}

export function isUnsupportedToolsError(error: unknown): boolean {
  if (RetryError.isInstance(error)) error = error.lastError
  if (typeof error !== 'object' || error === null) return false
  if (InvalidToolArgumentsError.isInstance(error) || NoSuchToolError.isInstance(error)) return false

  type ProviderError = {
    name?: string
    statusCode?: number
    status?: number
    message?: string
    code?: string | number
    param?: string
    responseBody?: string
  }
  const providerError = error as ProviderError & { error?: ProviderError }
  const details = providerError.error
  const code = providerError.code ?? details?.code
  const statusFromCode = /^[45]\d\d$/.test(String(code)) ? Number(code) : undefined
  const status =
    providerError.statusCode ??
    providerError.status ??
    details?.statusCode ??
    details?.status ??
    statusFromCode
  if (providerError.name === 'AbortError' || details?.name === 'AbortError') return false
  if (status !== undefined && status !== 400 && status !== 422) return false

  const message = [
    providerError.message,
    providerError.code,
    providerError.param,
    providerError.responseBody,
    details?.message,
    details?.code,
    details?.param,
  ]
    .filter((detail) => typeof detail === 'string')
    .join(' ')
  return (
    /\b(tools?|tool[-_ ]?choice|function[-_ ]call(?:ing|s)?)\b/i.test(message) &&
    /unsupported|\bunavailable\b|\bnot (?:currently )?(?:support(?:ed)?|implemented|available|allowed|enabled|permitted|accepted)\b|\b(?:doesn't|does not|cannot) support\b|\b(?:unknown|unrecognized|unexpected) (?:parameter|argument|field)\b|\bonly support(?:ed|s)?\b|\bno endpoints?\b.*\bsupport\b/i.test(
      message,
    )
  )
}

type TurnOptions = {
  messages: ReadonlyArray<CoreMessage>
  userContent: string
  jsonSchemaInstruction: string
  canRead?: boolean
  /** Optionally map a caller-specific JSON format to the normalized decision. */
  parseJsonTurn?: (value: unknown) => OrchestratorTurnDecision | undefined
  signal?: AbortSignal
}

type CompletedTurn = {
  value: OrchestratorTurnDecision
  messages: CoreMessage[]
  toolCalls?: ToolCallPart[]
}

type TurnStream = AsyncGenerator<OrchestratorTransportEvent, CompletedTurn | undefined>

function addDeepSeekToolReasoning(message: CoreMessage): CoreMessage {
  if (message.role !== 'assistant' || typeof message.content === 'string') return message
  if (!message.content.some((part) => part.type === 'tool-call')) return message
  const reasoning = message.content
    .flatMap((part) => (part.type === 'reasoning' ? [part.text] : []))
    .join('')
  if (!reasoning) return message
  // The compatibility adapter serializes message metadata but skips reasoning parts.
  return {
    ...message,
    providerOptions: {
      ...message.providerOptions,
      openaiCompatible: {
        ...message.providerOptions?.openaiCompatible,
        reasoning_content: reasoning,
      },
    },
  }
}

export function createOrchestratorTransport(
  {
    aiConfig,
    system,
    mode = 'auto',
    canRead = false,
  }: {
    aiConfig: ConfigAi
    system: string
    mode?: OrchestratorExecutionMode
    canRead?: boolean
  },
  createModel: (config: ConfigAi) => LanguageModelV1 = getLanguageModel,
) {
  let activeMode = resolveOrchestratorMode(aiConfig, mode)
  const maxTokens = getMaxOutputTokens(aiConfig)

  function request(options: TurnOptions, userMessage: CoreUserMessage) {
    return {
      model: createModel(aiConfig),
      system,
      messages: [...options.messages, userMessage],
      maxTokens,
      abortSignal: options.signal,
      onError() {
        // Consume errors from fullStream so the transport can classify them.
      },
    }
  }

  async function* runTools(options: TurnOptions): TurnStream {
    const userMessage = { role: 'user', content: options.userContent } as const
    const params = { ...request(options, userMessage), toolChoice: 'required' as const }
    const stream =
      canRead && options.canRead !== false
        ? streamText({ ...params, tools: searchAndReadTools })
        : streamText({ ...params, tools: searchTools })
    const toolCalls: ToolCallPart[] = []
    const nextTasks: OrchestratorAction[] = []
    let finished: z.output<typeof finishResearchSchema> | undefined
    let rawText = ''
    let finishReason: string | undefined

    for await (const part of stream.fullStream) {
      throwIfAborted(options.signal)
      if (part.type === 'error') throw part.error
      if (part.type === 'text-delta') rawText += part.textDelta
      if (part.type === 'reasoning') yield { type: 'reasoning', delta: part.textDelta }
      if (part.type === 'finish') finishReason = part.finishReason
      if (part.type !== 'tool-call') continue

      // The SDK already validated and normalized args using each tool's Zod validator.
      toolCalls.push(part)
      switch (part.toolName) {
        case 'plan_search':
          nextTasks.push({ ...part.args, action: 'search' })
          break
        case 'read_sources':
          nextTasks.push({ ...part.args, action: 'read' })
          break
        case 'finish_research':
          finished = part.args
          break
      }
    }

    throwIfAborted(options.signal)
    if (
      (!finished && !nextTasks.length) ||
      finishReason === 'length' ||
      finishReason === 'error' ||
      new Set(toolCalls.map(({ toolCallId }) => toolCallId)).size !== toolCalls.length
    ) {
      yield { type: 'bad-end', rawText, finishReason }
      return
    }

    const { messages } = await stream.response
    return {
      value: finished
        ? { ...finished, decision: 'finish', nextTasks: [] }
        : { decision: 'continue', gaps: [], nextTasks },
      messages: [
        userMessage,
        ...(params.model.provider === 'deepseek.chat'
          ? messages.map(addDeepSeekToolReasoning)
          : messages),
      ],
      toolCalls,
    }
  }

  async function* runJson(options: TurnOptions): TurnStream {
    const { userContent, jsonSchemaInstruction, parseJsonTurn, signal } = options
    const userMessage = {
      role: 'user',
      content: `${userContent}\n\n${jsonSchemaInstruction}`,
    } as const
    const stream = streamText(request(options, userMessage))
    let rawText = ''
    let finishReason: string | undefined
    async function* captureOutput() {
      for await (const part of stream.fullStream) {
        throwIfAborted(signal)
        if (part.type === 'error') throw part.error
        if (part.type === 'text-delta') rawText += part.textDelta
        if (part.type === 'finish') finishReason = part.finishReason
        yield part
      }
    }

    for await (const event of parseStreamingJson(captureOutput(), turnSchema, () => true)) {
      throwIfAborted(signal)
      if (event.type === 'reasoning') yield event
      if (event.type === 'bad-end') {
        yield event
        return
      }
    }
    throwIfAborted(signal)

    // The streaming parser can repair incomplete JSON. Validate the exact final text.
    let value: unknown
    try {
      value = JSON.parse(removeJsonMarkdown(rawText))
    } catch {
      // Leave value undefined so malformed JSON reports bad-end.
    }
    if (value !== undefined && finishReason !== 'error') {
      const parsed = turnSchema.safeParse(parseJsonTurn ? parseJsonTurn(value) : value)
      if (parsed.success) {
        return {
          value: parsed.data,
          messages: [userMessage, { role: 'assistant', content: rawText }],
        }
      }
    }
    yield { type: 'bad-end', rawText, finishReason }
  }

  async function* streamTurn(options: TurnOptions): TurnStream {
    throwIfAborted(options.signal)
    if (activeMode === 'tools') {
      try {
        return yield* runTools(options)
      } catch (error) {
        throwIfAborted(options.signal)
        if (mode !== 'auto' || !isUnsupportedToolsError(error)) throw error
        activeMode = 'json'
      }
    }
    return yield* runJson(options)
  }

  function runTurn(options: TurnOptions) {
    let completed: CompletedTurn | undefined

    async function* events(): AsyncGenerator<OrchestratorTransportEvent> {
      try {
        completed = yield* streamTurn(options)
        throwIfAborted(options.signal)
        if (completed) yield { type: 'decision', value: completed.value }
      } catch (error) {
        completed = undefined
        yield {
          type: 'error',
          message: getStreamErrorMessage({
            error: RetryError.isInstance(error) ? error.lastError : error,
          }),
        }
      }
    }

    /** After a decision, append these messages to the history passed in for this turn. */
    function getMessagesToAppend(summaryText = 'Accepted.'): CoreMessage[] {
      if (!completed) return []
      const messages = [...completed.messages]
      if (completed.toolCalls) {
        messages.push({
          role: 'tool',
          content: completed.toolCalls.map(({ toolCallId, toolName }) => ({
            type: 'tool-result',
            toolCallId,
            toolName,
            result: summaryText,
          })),
        })
      }
      return messages
    }

    return { events: events(), getMessagesToAppend }
  }

  return { runTurn, getActiveMode: () => activeMode }
}
