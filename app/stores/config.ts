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

function validateAiConfig(ai: Config['ai']) {
  if (!ai.model?.trim()) return false
  if (isAiApiKeyRequired(ai.provider) && !ai.apiKey?.trim()) return false
  if (typeof ai.contextSize !== 'undefined' && ai.contextSize < 0) return false
  // Older settings could persist a cleared number input as an empty string.
  if (ai.maxOutputTokens != null && String(ai.maxOutputTokens) !== '' && ai.maxOutputTokens <= 0) {
    return false
  }

  return true
}

function validateWebSearchConfig(ws: Config['webSearch']) {
  const hasKey = !!ws.apiKey?.trim()
  if (ws.provider === 'parallel' || ws.provider === 'exa' || ws.provider === 'webrouter')
    return false
  if (['tavily', 'serply'].includes(ws.provider) && !hasKey) return false
  // Firecrawl-compatible providers accept either a self-hosted base or a cloud key.
  if (['firecrawl', 'crw'].includes(ws.provider) && !ws.apiBase?.trim() && !hasKey) return false
  if (ws.provider === 'google-pse' && (!hasKey || !ws.googlePseId?.trim())) return false
  if (ws.concurrencyLimit != null && ws.concurrencyLimit < 1) return false
  return true
}

type AiDraft = Omit<Config['ai'], 'provider' | 'fetch'>
type WebSearchDraft = Omit<Config['webSearch'], 'provider' | 'searchLanguage' | 'concurrencyLimit'>
type ProviderDrafts = {
  ai: Partial<Record<Config['ai']['provider'], AiDraft>>
  webSearch: Partial<Record<Config['webSearch']['provider'], WebSearchDraft>>
}

export type ConfigManagerSection = 'ai' | 'web-search'

export const useConfigStore = defineStore('config', () => {
  const runtimeConfig = useRuntimeConfig()
  const isServerMode = computed(() => runtimeConfig.public.serverMode)

  // Server mode configuration
  const serverConfig = computed(() => ({
    aiProvider: runtimeConfig.public.aiProvider,
    aiModel: runtimeConfig.public.aiModel,
    aiExtractorModel: runtimeConfig.public.aiExtractorModel,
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

  // Cache snapshots on departure. The legacy config remains authoritative for active providers.
  const providerDrafts = isServerMode.value
    ? undefined
    : useLocalStorage<ProviderDrafts>(
        'deep-research-provider-drafts',
        { ai: {}, webSearch: {} },
        { mergeDefaults: true },
      )

  function selectAiProvider(provider: Config['ai']['provider']) {
    const { provider: previous, fetch: _fetch, ...draft } = localConfig.value.ai
    if (!providerDrafts || provider === previous) return

    const drafts = providerDrafts.value.ai
    drafts[previous] = draft
    localConfig.value.ai = {
      provider,
      ...(drafts[provider] ?? {
        model: provider === 'openai-compatible' ? DEFAULT_AI_MODEL : '',
        protocol: 'auto',
      }),
    }
  }

  function selectWebSearchProvider(provider: Config['webSearch']['provider']) {
    const {
      provider: previous,
      searchLanguage,
      concurrencyLimit,
      ...draft
    } = localConfig.value.webSearch
    if (!providerDrafts || provider === previous) return

    const drafts = providerDrafts.value.webSearch
    drafts[previous] = draft
    localConfig.value.webSearch = {
      ...drafts[provider],
      provider,
      searchLanguage,
      concurrencyLimit,
    }
  }

  const serverConfigRef = computed(
    () =>
      ({
        ai: {
          provider: serverConfig.value.aiProvider as any,
          model: serverConfig.value.aiModel,
          extractorModel: serverConfig.value.aiExtractorModel || undefined,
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

  // In server mode both providers are managed by the server.
  const isAiConfigValid = computed(() => isServerMode.value || validateAiConfig(config.value.ai))
  const isWebSearchConfigValid = computed(
    () => isServerMode.value || validateWebSearchConfig(config.value.webSearch),
  )
  const isConfigValid = computed(() => isAiConfigValid.value && isWebSearchConfigValid.value)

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
  const configManagerSection = ref<ConfigManagerSection>()
  const serverAccessStatus = ref<'checking' | 'locked' | 'unlocked' | 'notRequired' | 'unknown'>(
    'checking',
  )

  return {
    config: isServerMode.value ? config : skipHydrate(localConfig),
    isServerMode,
    isAiConfigValid,
    isWebSearchConfigValid,
    isConfigValid,
    aiApiBase,
    webSearchApiBase,
    selectAiProvider,
    selectWebSearchProvider,
    showConfigManager,
    configManagerSection,
    serverAccessStatus,
    dismissUpdateVersion: skipHydrate(dismissUpdateVersion),
  }
})
