import { createDeepSeek } from '@ai-sdk/deepseek'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { wrapLanguageModel, extractReasoningMiddleware } from 'ai'
import type { LanguageModelV1, LanguageModelV1Middleware } from 'ai'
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

export function getLanguageModel(config: ConfigAi) {
  const settings = getAiModelSettings(config)
  const effort = settings.efforts.find((value) => value === config.reasoningEffort)
  const temperature = parseAiTemperature(config.temperature)
  const useAnonymousAccess = !config.apiKey && !isAiApiKeyRequired(config.provider)
  const fetchWithoutAuth: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers)
    headers.delete('Authorization')
    return (config.fetch ?? globalThis.fetch)(input, { ...init, headers })
  }
  const options = {
    baseURL: getApiBase(config),
    // Supply an empty key for unauthenticated local providers to bypass the SDK's
    // automatic environment-key lookup, then remove its placeholder bearer header.
    apiKey: useAnonymousAccess ? '' : config.apiKey,
    fetch: useAnonymousAccess ? fetchWithoutAuth : config.fetch,
  }
  let model: LanguageModelV1

  if (config.provider === 'openrouter') {
    model = createOpenRouter(options)(
      config.model,
      effort ? { extraBody: { reasoning: { effort } } } : { includeReasoning: true },
    )
  } else if (
    config.provider === 'deepseek' ||
    config.provider === 'siliconflow' ||
    // Special case if model name includes 'deepseek'
    // This ensures compatibilty with providers like Siliconflow
    config.model?.toLowerCase().includes('deepseek')
  ) {
    model = createDeepSeek(options)(config.model)
  } else {
    model = createOpenAI(options)(config.model)
  }

  return wrapLanguageModel({
    model,
    middleware: [
      {
        async transformParams({ params }) {
          // The SDK fills in 0 before middleware. An unset app temperature lets the provider decide.
          params = { ...params, temperature }

          if (model.provider === 'deepseek.chat' && effort) {
            const metadata = { ...params.providerMetadata }
            const deepseek = { ...metadata.deepseek }
            if (config.provider === 'deepseek') {
              deepseek.thinking = { type: effort === 'none' ? 'disabled' : 'enabled' }
            }
            if (config.provider === 'siliconflow') deepseek.enable_thinking = true
            if (config.provider !== 'deepseek' || effort !== 'none') {
              // The compatible SDK reads this key without also serializing the camelCase field.
              metadata['openai-compatible'] = {
                ...metadata['openai-compatible'],
                reasoningEffort: effort,
              }
            }
            return { ...params, providerMetadata: { ...metadata, deepseek } }
          }

          const completionLimit = settings.useCompletionTokenLimit ? params.maxTokens : undefined
          if (config.provider === 'openrouter' || (!effort && completionLimit === undefined)) {
            return params
          }
          return {
            ...params,
            maxTokens: completionLimit === undefined ? params.maxTokens : undefined,
            providerMetadata: {
              ...params.providerMetadata,
              openai: {
                ...params.providerMetadata?.openai,
                ...(effort && { reasoningEffort: effort }),
                ...(completionLimit !== undefined && { maxCompletionTokens: completionLimit }),
              },
            },
          }
        },
      } satisfies LanguageModelV1Middleware,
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
