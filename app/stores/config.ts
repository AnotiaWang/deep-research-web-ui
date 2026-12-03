import { skipHydrate } from 'pinia'
import {
  DEFAULT_AI_CONTEXT_SIZE,
  getApiBase,
  isAiApiKeyRequired,
  parseAiProtocol,
} from '~~/shared/utils/ai-model'
import {
  DEFAULT_AI_MODEL,
  parseAiReasoningEffort,
  parseAiTemperature,
} from '~~/shared/utils/ai-model-settings'
import { resolveWebSearchApiBase } from '~~/lib/core/web-search'
import type { Config } from '~~/shared/types/config'

function validateConfig(config: Config) {
  const ai = config.ai
  if (isAiApiKeyRequired(ai.provider) && !ai.apiKey) return false
  if (typeof ai.contextSize !== 'undefined' && ai.contextSize < 0) return false
  // Older settings could persist a cleared number input as an empty string.
  if (ai.maxOutputTokens != null && String(ai.maxOutputTokens) !== '' && ai.maxOutputTokens <= 0) {
    return false
  }

  const ws = config.webSearch
  if (ws.provider === 'parallel') return false // Parallel requires the server runtime.
  if (ws.provider === 'tavily' && !ws.apiKey) return false
  if (ws.provider === 'serply' && !ws.apiKey) return false
  if (ws.provider === 'exa' && !ws.apiKey?.trim()) return false
  // Either apiBase or apiKey is required for firecrawl
  if (ws.provider === 'firecrawl' && !ws.apiBase && !ws.apiKey) return false
  // Either apiBase (self-host) or apiKey (cloud) is required for crw
  if (ws.provider === 'crw' && !ws.apiBase && !ws.apiKey) return false
  if (ws.provider === 'google-pse' && (!ws.apiKey || !ws.googlePseId)) return false // Require API Key and PSE ID
  if (typeof ws.concurrencyLimit !== 'undefined' && ws.concurrencyLimit! < 1) return false
  return true
}

export const useConfigStore = defineStore('config', () => {
  const runtimeConfig = useRuntimeConfig()
  const isServerMode = computed(() => runtimeConfig.public.serverMode)

  // Server mode configuration
  const serverConfig = computed(() => ({
    aiProvider: runtimeConfig.public.aiProvider,
    aiModel: runtimeConfig.public.aiModel,
    aiProtocol: runtimeConfig.public.aiProtocol,
    aiContextSize: runtimeConfig.public.aiContextSize,
    aiMaxOutputTokens: runtimeConfig.public.aiMaxOutputTokens,
    aiReasoningEffort: runtimeConfig.public.aiReasoningEffort,
    aiTemperature: runtimeConfig.public.aiTemperature,
    webSearchProvider: runtimeConfig.public.webSearchProvider,
    webSearchConcurrencyLimit: runtimeConfig.public.webSearchConcurrencyLimit,
    webSearchSearchLanguage: runtimeConfig.public.webSearchSearchLanguage,
    tavilyAdvancedSearch: runtimeConfig.public.tavilyAdvancedSearch,
    tavilySearchTopic: runtimeConfig.public.tavilySearchTopic,
    googlePseId: runtimeConfig.public.googlePseId,
  }))

  const localConfig = useLocalStorage<Config>('deep-research-config', {
    ai: {
      provider: 'openai-compatible',
      model: DEFAULT_AI_MODEL,
      protocol: 'auto',
      contextSize: DEFAULT_AI_CONTEXT_SIZE,
    },
    webSearch: {
      provider: 'tavily',
      concurrencyLimit: 2,
    },
  } satisfies Config)
  localConfig.value.ai.protocol = parseAiProtocol(localConfig.value.ai.protocol)

  // InfiniAI was removed as a provider. Its API is OpenAI-compatible,
  // so migrate saved configs instead of leaving them broken.
  if ((localConfig.value.ai.provider as string) === 'infiniai') {
    localConfig.value.ai.provider = 'openai-compatible'
    localConfig.value.ai.apiBase ||= 'https://cloud.infini-ai.com/maas/v1'
  }

  const serverConfigRef = computed(
    () =>
      ({
        ai: {
          provider: serverConfig.value.aiProvider as any,
          model: serverConfig.value.aiModel,
          protocol: parseAiProtocol(serverConfig.value.aiProtocol),
          contextSize: serverConfig.value.aiContextSize,
          maxOutputTokens: serverConfig.value.aiMaxOutputTokens || undefined,
          reasoningEffort: parseAiReasoningEffort(serverConfig.value.aiReasoningEffort),
          temperature: parseAiTemperature(serverConfig.value.aiTemperature),
          apiKey: '******',
          apiBase: undefined,
        },
        webSearch: {
          provider: serverConfig.value.webSearchProvider as any,
          concurrencyLimit: serverConfig.value.webSearchConcurrencyLimit,
          searchLanguage: serverConfig.value.webSearchSearchLanguage as any,
          tavilyAdvancedSearch: serverConfig.value.tavilyAdvancedSearch,
          tavilySearchTopic: serverConfig.value.tavilySearchTopic as any,
          googlePseId: serverConfig.value.googlePseId,
          apiKey: '******',
          apiBase: undefined,
        },
      }) satisfies Config,
  )

  const config = computed(() => {
    return isServerMode.value ? serverConfigRef.value : localConfig.value
  })
  // The version user dismissed the update notification
  const dismissUpdateVersion = useLocalStorage<string>('dismiss-update-version', '')

  // In server mode, config is always valid since it's handled by the server
  const isConfigValid = computed(() => {
    if (isServerMode.value) return true
    return validateConfig(config.value)
  })

  const aiApiBase = computed(() => {
    if (isServerMode.value) return '' // Not used in server mode
    return getApiBase(config.value.ai)
  })
  const webSearchApiBase = computed(() => {
    if (isServerMode.value) return '' // Not used in server mode

    const { webSearch } = config.value
    return resolveWebSearchApiBase(webSearch.provider, webSearch.apiBase)
  })

  const showConfigManager = ref(false)

  return {
    config: isServerMode.value ? config : skipHydrate(localConfig),
    isServerMode,
    isConfigValid,
    aiApiBase,
    webSearchApiBase,
    showConfigManager,
    dismissUpdateVersion: skipHydrate(dismissUpdateVersion),
  }
})
