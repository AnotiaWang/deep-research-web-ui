import { createDeepSeek } from '@ai-sdk/deepseek'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import {
  extractReasoningMiddleware,
  LoadAPIKeyError,
  wrapLanguageModel,
  type LanguageModelMiddleware,
} from 'ai'
import { createModelRetryMiddleware } from '~~/lib/ai/model-retry'
import type { ConfigAi, ConfigAiProvider } from '../types/config'
import { getAiModelSettings, parseAiTemperature } from '~~/shared/utils/ai-model-settings'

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
  const useAnonymousAccess = !config.apiKey && !isAiApiKeyRequired(config.provider)
  const isNativeDeepSeek = config.provider === 'deepseek'
  const isOpenRouter = config.provider === 'openrouter'
  const usesDeepSeekChat =
    config.provider === 'siliconflow' || config.model.toLowerCase().includes('deepseek')
  const compatName = usesDeepSeekChat ? 'deepseek' : 'openai'
  const keyEnv = usesDeepSeekChat ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY'
  const compatibleKey = useAnonymousAccess
    ? undefined
    : (config.apiKey ?? (typeof process === 'undefined' ? undefined : process.env[keyEnv]))
  // Preserve the v4 OpenAI Chat handling of model IDs sent through these gateways.
  const legacyReasoningModel =
    !usesDeepSeekChat && (config.model.startsWith('o') || config.model.startsWith('gpt-5'))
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
  }
  let model: ReturnType<typeof wrapLanguageModel>

  if (isOpenRouter) {
    const openRouter = createOpenRouter(options)
    const routerSettings = effort
      ? { extraBody: { reasoning: { effort } } }
      : { includeReasoning: true }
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
        const body: { messages: ChatRequestMessage[]; stream_options?: unknown } = JSON.parse(
          String(init?.body),
        )
        delete body.stream_options
        const lastUserIndex = body.messages.findLastIndex(({ role }) => role === 'user')
        body.messages.forEach((message, index) => {
          if (message.role !== 'assistant') return
          if (index > lastUserIndex && message.tool_calls?.length) {
            message.reasoning_content ??= ''
          } else {
            delete message.reasoning_content
          }
        })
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
      headers: compatibleKey === '' ? { Authorization: 'Bearer ' } : undefined,
      transformRequestBody(body) {
        const messages = body.messages as ChatRequestMessage[]
        return {
          ...body,
          messages: messages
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
              prompt: params.prompt.map((message) => {
                const reasoning = message.providerOptions?.openaiCompatible?.reasoning_content
                return message.role === 'assistant' && typeof reasoning === 'string'
                  ? {
                      ...message,
                      content: [{ type: 'reasoning', text: reasoning }, ...message.content],
                    }
                  : message
              }),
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
                ...(effort && { reasoningEffort: effort }),
                ...(effort && config.provider === 'siliconflow' && { enable_thinking: true }),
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
  return config.apiBase || 'https://api.openai.com/v1'
}
