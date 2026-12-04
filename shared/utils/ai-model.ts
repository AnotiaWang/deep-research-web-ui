import { createDeepSeek } from '@ai-sdk/deepseek'
import { createOpenAI, type OpenAILanguageModelResponsesOptions } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import {
  extractReasoningMiddleware,
  LoadAPIKeyError,
  wrapLanguageModel,
  type LanguageModelMiddleware,
} from 'ai'
import { createModelRetryMiddleware } from '~~/lib/ai/model-retry'
import type { AiApiProtocol, AiReasoningEffort, ConfigAi, ConfigAiProvider } from '../types/config'
import {
  getAiModelSettings,
  getOpenAiModelId,
  getSiliconFlowThinkingSettings,
  parseAiTemperature,
} from '~~/shared/utils/ai-model-settings'

// Record keyed by the union so adding a provider without listing it here fails typecheck
const AI_PROVIDERS: Record<ConfigAiProvider, true> = {
  'openai-compatible': true,
  siliconflow: true,
  '302-ai': true,
  openrouter: true,
  requesty: true,
  deepseek: true,
  ollama: true,
  litellm: true,
}

export function isSupportedAiProvider(provider: string): provider is ConfigAiProvider {
  return Object.hasOwn(AI_PROVIDERS, provider)
}

/**
 * Returns an error message if `provider` can't be used, or `undefined` if it's supported.
 */
export function getAiProviderError(provider: string): string | undefined {
  if (isSupportedAiProvider(provider)) return undefined
  if (provider === 'infiniai') {
    return (
      'AI provider "infiniai" is no longer supported. ' +
      'Use "openai-compatible" with API base https://cloud.infini-ai.com/maas/v1 instead.'
    )
  }
  return `Unknown AI provider "${provider}". Supported: ${Object.keys(AI_PROVIDERS).join(', ')}.`
}

export function isAiApiKeyRequired(provider: ConfigAiProvider) {
  return provider !== 'ollama' && provider !== 'litellm'
}

const OPENAI_API_BASE = 'https://api.openai.com/v1'

export function parseAiProtocol(value: unknown): AiApiProtocol {
  return value === 'responses' || value === 'chat-completions' ? value : 'auto'
}

export function supportsResponsesProtocol(provider: ConfigAiProvider): boolean {
  return (
    provider === 'openai-compatible' ||
    provider === 'litellm' ||
    provider === '302-ai' ||
    provider === 'requesty' ||
    provider === 'openrouter'
  )
}

function isOfficialOpenAiBase(apiBase: string | undefined): boolean {
  if (!apiBase?.trim()) return true
  const url = URL.parse(apiBase)
  return Boolean(
    url &&
    url.origin === 'https://api.openai.com' &&
    /^\/(?:v1\/?)?$/.test(url.pathname) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash,
  )
}

export function resolveAiProtocol(
  config: Pick<ConfigAi, 'provider' | 'protocol' | 'apiBase' | 'model'>,
): 'chat-completions' | 'responses' {
  const protocol = parseAiProtocol(config.protocol)
  if (protocol === 'responses' && supportsResponsesProtocol(config.provider)) return 'responses'
  if (
    protocol === 'auto' &&
    config.provider === 'openai-compatible' &&
    isOfficialOpenAiBase(config.apiBase) &&
    /^(?:o3-pro(?:-|$)|gpt-[56](?:[.-]|$)|codex(?:-|$))/.test(config.model)
  )
    return 'responses'
  return 'chat-completions'
}

export const DEFAULT_AI_CONTEXT_SIZE = 256_000

/** The configured output cap, or `undefined` to use the provider default. */
export function getMaxOutputTokens(config: ConfigAi) {
  // Form inputs may store numbers as strings
  const value = Number(config.maxOutputTokens)
  return Number.isInteger(value) && value > 0 ? value : undefined
}

interface ChatRequestMessage {
  role: string
  content?: unknown
  tool_calls?: unknown[]
  reasoning_content?: string
}

interface ChatRequestBody {
  messages: ChatRequestMessage[]
  tools?: unknown[]
  stream_options?: unknown
}

function applyChatReasoningReplay(
  { messages, tools }: ChatRequestBody,
  replay: NonNullable<ReturnType<typeof getAiModelSettings>['reasoningReplay']>,
) {
  const lastUserIndex = messages.findLastIndex(({ role }) => role === 'user')
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'assistant') continue
    const keep =
      tools?.length &&
      (replay === 'all' ||
        (message.tool_calls?.length && (replay === 'tool-calls' || index > lastUserIndex)))
    if (keep) {
      if (replay !== 'tool-calls') message.reasoning_content ??= ''
    } else {
      delete message.reasoning_content
    }
  }
}

function getAttributionHeaders(provider: ConfigAiProvider) {
  if (provider !== 'openrouter' && provider !== 'requesty') return undefined
  return {
    'HTTP-Referer': 'https://deep-research.ataw.top',
    'X-Title': 'DeepFolio',
    ...(provider === 'openrouter' && { 'X-OpenRouter-Title': 'DeepFolio' }),
  }
}

function getProviderApiKey(config: ConfigAi, env: string): string | undefined {
  return config.apiKey ?? (typeof process === 'undefined' ? undefined : process.env[env])
}

function getResponsesModel(
  config: ConfigAi,
  effort: AiReasoningEffort | undefined,
  temperature: number | undefined,
) {
  const anonymous = !config.apiKey && !isAiApiKeyRequired(config.provider)
  const env = config.provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY'
  const apiKey = anonymous ? '' : getProviderApiKey(config, env)
  const modelId = getOpenAiModelId(config.model)
  const nativeReasoningModel =
    /^(?:o\d+(?:-|$)|gpt-(?:[5-9]|\d{2,})(?:[.-]|$))/.test(config.model) &&
    !/^gpt-\d+-chat/.test(config.model)
  // The SDK recognises bare GPT-5+/o-series IDs, not gateway prefixes, Codex IDs,
  // or non-OpenAI reasoning models configured with an explicit reasoning effort.
  const openAiReasoningId =
    /^codex(?:-|$)/.test(modelId) ||
    (/^(?:o[134](?:-|$)|gpt-[56](?:[.-]|$))/.test(modelId) && !/^gpt-5-chat(?:-|$)/.test(modelId))
  const forceReasoning = !nativeReasoningModel && (openAiReasoningId || Boolean(effort))
  const isReasoningModel = nativeReasoningModel || forceReasoning
  const model = createOpenAI({
    baseURL: getResponsesBase(config),
    apiKey,
    headers: getAttributionHeaders(config.provider),
    fetch: anonymous
      ? (input, init) => {
          const headers = new Headers(init?.headers)
          headers.delete('Authorization')
          return (config.fetch ?? globalThis.fetch)(input, { ...init, headers })
        }
      : config.fetch,
  }).responses(config.model)
  return wrapLanguageModel({
    model,
    middleware: [
      {
        specificationVersion: 'v3',
        async transformParams({ params }) {
          if (apiKey === undefined) {
            throw new LoadAPIKeyError({
              message: `The AI provider API key is missing. Configure an API key or set ${env}.`,
            })
          }
          const options: OpenAILanguageModelResponsesOptions = {
            store: false,
            include: ['reasoning.encrypted_content'],
            strictJsonSchema: false,
            ...(isReasoningModel && effort !== 'none' && { reasoningSummary: 'auto' }),
            ...(effort && { reasoningEffort: effort }),
            ...(forceReasoning && { forceReasoning: true }),
          }
          return {
            ...params,
            temperature,
            tools: params.tools?.map((tool) =>
              tool.type === 'function' ? { ...tool, strict: false } : tool,
            ),
            providerOptions: {
              ...params.providerOptions,
              openai: options,
            },
          }
        },
      },
      createModelRetryMiddleware(),
    ],
  })
}

const openRouterCompletionStreamMiddleware: LanguageModelMiddleware = {
  specificationVersion: 'v3',
  async wrapStream({ doStream }) {
    const result = await doStream()
    // OpenRouter's legacy adapter emits unframed deltas with a new ID each time.
    // SDK v6 requires a matching start and end for each text stream.
    let textId: string | undefined
    return {
      ...result,
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (part.type === 'text-delta') {
              if (textId === undefined) {
                textId = part.id
                controller.enqueue({ type: 'text-start', id: textId })
              }
              controller.enqueue({ ...part, id: textId })
              return
            }
            if (part.type === 'finish' && textId !== undefined) {
              controller.enqueue({ type: 'text-end', id: textId })
            }
            controller.enqueue(part)
          },
        }),
      ),
    }
  },
}

export function getLanguageModel(config: ConfigAi) {
  const settings = getAiModelSettings(config)
  const effort = settings.efforts.find((value) => value === config.reasoningEffort)
  const temperature = parseAiTemperature(config.temperature)
  if (resolveAiProtocol(config) === 'responses')
    return getResponsesModel(config, effort, temperature)

  const useAnonymousAccess = !config.apiKey && !isAiApiKeyRequired(config.provider)
  const isNativeDeepSeek = config.provider === 'deepseek'
  const isOpenRouter = config.provider === 'openrouter'
  const usesDeepSeekChat =
    config.provider === 'siliconflow' || config.model.toLowerCase().includes('deepseek')
  const compatName = usesDeepSeekChat ? 'deepseek' : 'openai'
  const keyEnv = usesDeepSeekChat ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY'
  const compatibleKey = useAnonymousAccess ? undefined : getProviderApiKey(config, keyEnv)
  // Preserve the v4 OpenAI Chat handling of model IDs sent through these gateways.
  const legacyReasoningModel =
    !usesDeepSeekChat && /^(?:o[134](?:-|$)|gpt-5(?:[.-]|$))/.test(config.model)
  const legacyNoSystemMessage = [
    'o1-mini',
    'o1-mini-2024-09-12',
    'o1-preview',
    'o1-preview-2024-12-17',
  ].includes(config.model)
  const options = {
    baseURL: getApiBase(config),
    apiKey: config.apiKey,
    fetch: config.fetch,
    headers: getAttributionHeaders(config.provider),
  }
  let model: ReturnType<typeof wrapLanguageModel>

  if (isOpenRouter) {
    const openRouter = createOpenRouter(options)
    const routerSettings = effort ? { extraBody: { reasoning: { effort } } } : undefined
    // OpenRouter keeps its existing exact instruct-model Completions exception.
    model =
      config.model === 'openai/gpt-3.5-turbo-instruct'
        ? wrapLanguageModel({
            model: openRouter.completion(config.model, routerSettings),
            middleware: openRouterCompletionStreamMiddleware,
          })
        : openRouter.chat(config.model, routerSettings)
  } else if (isNativeDeepSeek) {
    model = createDeepSeek({
      ...options,
      fetch(input, init) {
        // DeepSeek v2 supplies usage options and strips sampling in thinking mode.
        // Keep the prior request fields, including the configured temperature.
        const body: ChatRequestBody = JSON.parse(String(init?.body))
        delete body.stream_options
        applyChatReasoningReplay(body, settings.reasoningReplay ?? 'tool-turn')
        return (config.fetch ?? globalThis.fetch)(input, {
          ...init,
          body: JSON.stringify({ ...body, temperature }),
        })
      },
    }).chat(config.model)
  } else {
    const compatible = createOpenAICompatible({
      ...options,
      name: compatName,
      apiKey: compatibleKey,
      headers:
        compatibleKey === '' ? { ...options.headers, Authorization: 'Bearer ' } : options.headers,
      transformRequestBody(body) {
        const chat = body as unknown as ChatRequestBody
        if (settings.reasoningReplay) applyChatReasoningReplay(chat, settings.reasoningReplay)
        return {
          ...body,
          messages: chat.messages
            .filter(({ role }) => !legacyNoSystemMessage || role !== 'system')
            .map((message) => {
              if (message.role === 'system' && legacyReasoningModel) {
                return { ...message, role: 'developer' }
              }
              if (message.role === 'assistant' && message.content === null) {
                return { ...message, content: '' }
              }
              return message
            }),
        }
      },
    })
    model =
      !usesDeepSeekChat && config.model === 'gpt-3.5-turbo-instruct'
        ? compatible.completionModel(config.model)
        : compatible.chatModel(config.model)
  }

  return wrapLanguageModel({
    model,
    middleware: [
      {
        specificationVersion: 'v3',
        async transformParams({ params }) {
          params = { ...params, temperature }

          if (isOpenRouter) return params
          if (isNativeDeepSeek) {
            return {
              ...params,
              providerOptions: {
                ...params.providerOptions,
                deepseek: {
                  ...params.providerOptions?.deepseek,
                  ...(effort && { thinking: { type: effort === 'none' ? 'disabled' : 'enabled' } }),
                  ...(effort && effort !== 'none' && { reasoningEffort: effort }),
                },
              },
            }
          }

          if (!useAnonymousAccess && compatibleKey === undefined) {
            throw new LoadAPIKeyError({
              message: `${usesDeepSeekChat ? 'DeepSeek' : 'OpenAI'} API key is missing. Pass it using the 'apiKey' parameter or the ${keyEnv} environment variable.`,
            })
          }
          const completionLimit =
            settings.useCompletionTokenLimit || legacyReasoningModel
              ? params.maxOutputTokens
              : undefined
          const omitTemperature =
            legacyReasoningModel || /^(gpt-4o|gpt-4o-mini)-search-preview/.test(config.model)
          return {
            ...params,
            temperature: omitTemperature && !usesDeepSeekChat ? undefined : params.temperature,
            ...(legacyReasoningModel && {
              topP: undefined,
              frequencyPenalty: undefined,
              presencePenalty: undefined,
              tools: params.tools?.map((tool) =>
                tool.type === 'function' ? { ...tool, strict: true } : tool,
              ),
            }),
            maxOutputTokens: completionLimit === undefined ? params.maxOutputTokens : undefined,
            providerOptions: {
              ...params.providerOptions,
              [compatName]: {
                ...params.providerOptions?.[compatName],
                ...(effort &&
                  (config.provider === 'siliconflow'
                    ? getSiliconFlowThinkingSettings(config.model, effort)
                    : { reasoningEffort: effort })),
                ...(completionLimit !== undefined && { max_completion_tokens: completionLimit }),
              },
            },
          }
        },
      },
      createModelRetryMiddleware(),
      extractReasoningMiddleware({ tagName: 'think' }),
    ],
  })
}

export function getResponsesBase(config: ConfigAi) {
  return config.provider === 'openai-compatible' && isOfficialOpenAiBase(config.apiBase)
    ? OPENAI_API_BASE
    : getApiBase(config)
}

export function getApiBase(config: ConfigAi) {
  if (config.provider === 'openrouter') {
    return config.apiBase || 'https://openrouter.ai/api/v1'
  }
  if (config.provider === 'requesty') {
    return config.apiBase || 'https://router.requesty.ai/v1'
  }
  if (config.provider === 'deepseek') {
    return config.apiBase || 'https://api.deepseek.com/v1'
  }
  if (config.provider === 'ollama') {
    return config.apiBase || 'http://localhost:11434/v1'
  }
  if (config.provider === 'siliconflow') {
    return config.apiBase || 'https://api.siliconflow.cn/v1'
  }
  if (config.provider === '302-ai') {
    return config.apiBase || 'https://api.302.ai/v1'
  }
  if (config.provider === 'litellm') {
    return config.apiBase || 'http://localhost:4000/v1'
  }
  return config.apiBase || OPENAI_API_BASE
}
