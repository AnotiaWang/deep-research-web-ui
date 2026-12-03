<script setup lang="ts">
  import {
    isAiApiKeyRequired,
    resolveAiProtocol,
    supportsResponsesProtocol,
  } from '~~/shared/utils/ai-model'
  import {
    DEFAULT_AI_MODEL,
    getAiModelSettings,
    parseAiReasoningEffort,
    parseAiTemperature,
  } from '~~/shared/utils/ai-model-settings'
  import type { AiApiProtocol } from '~~/shared/types/config'
  import {
    getModelsUrl,
    parseAiBaseUrl,
    parseModelsResponse,
    type ListedAiModel,
  } from '~/utils/models-fetch'

  const {
    config,
    aiApiBase,
    webSearchApiBase,
    showConfigManager: showModal,
  } = storeToRefs(useConfigStore())
  const { t, n } = useI18n()
  const runtimeConfig = useRuntimeConfig()
  const isServerMode = computed(() => runtimeConfig.public.serverMode)

  const loadingAiModels = ref(false)
  const aiModels = ref<ListedAiModel[]>([])
  const aiModelsError = ref<'invalidBase' | 'auth' | 'http' | 'network' | 'invalidResponse'>()

  const activeSections = ref(['0', '1'])
  const settingSections = computed(() => [
    {
      label: t('settings.ai.provider'),
      icon: 'i-lucide-bot',
      slot: 'ai',
    },
    {
      label: t('settings.webSearch.provider'),
      icon: 'i-lucide-search',
      slot: 'web-search',
    },
  ])
  const aiProviderOptions = computed(() => [
    {
      label: t('settings.ai.providers.openaiCompatible.title'),
      help: 'settings.ai.providers.openaiCompatible.description',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.ai.providers.openaiCompatible.description'),
      value: 'openai-compatible',
    },
    {
      label: t('settings.ai.providers.siliconflow.title'),
      help: 'settings.ai.providers.siliconflow.description',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.ai.providers.siliconflow.description'),
      value: 'siliconflow',
      link: 'https://cloud.siliconflow.cn/i/J0NHrrX8',
      linkText: 'cloud.siliconflow.cn',
    },
    {
      label: t('settings.ai.providers.302-ai.title'),
      help: 'settings.ai.providers.302-ai.description',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.ai.providers.302-ai.description'),
      value: '302-ai',
      link: 'https://share.302.ai/GqEnKu',
      linkText: '302.ai',
    },
    {
      label: 'DeepSeek',
      value: 'deepseek',
    },
    {
      label: 'OpenRouter',
      value: 'openrouter',
    },
    {
      label: 'Requesty',
      value: 'requesty',
    },
    {
      label: 'Ollama',
      help: 'settings.ai.ollamaContextHelp',
      _help: t('settings.ai.ollamaContextHelp'),
      value: 'ollama',
    },
    {
      label: 'LiteLLM',
      value: 'litellm',
      link: 'https://docs.litellm.ai/docs/',
      linkText: 'docs.litellm.ai',
    },
  ])
  const webSearchProviderOptions = computed(() => [
    {
      label: 'Tavily',
      value: 'tavily',
      help: 'settings.webSearch.providers.tavily.help',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.webSearch.providers.tavily.help'),
      link: 'https://app.tavily.com/home',
    },
    {
      label: 'Firecrawl',
      value: 'firecrawl',
      help: 'settings.webSearch.providers.firecrawl.help',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.webSearch.providers.firecrawl.help'),
      link: 'https://www.firecrawl.dev/app/api-keys',
      supportsCustomApiBase: true,
    },
    {
      label: 'fastCRW',
      value: 'crw',
      help: 'settings.webSearch.providers.crw.help',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.webSearch.providers.crw.help'),
      link: 'https://fastcrw.com',
      supportsCustomApiBase: true,
    },
    {
      label: 'Google PSE',
      value: 'google-pse',
      help: 'settings.webSearch.providers.google-pse.help',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.webSearch.providers.google-pse.help'),
      link: 'https://programmablesearchengine.google.com/', // Link to Google PSE console
    },
    {
      label: 'You.com',
      value: 'youcom',
      help: 'settings.webSearch.providers.youcom.help',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.webSearch.providers.youcom.help'),
      link: 'https://you.com/platform/api-keys',
    },
    ...(isServerMode.value
      ? [
          {
            label: 'Parallel Search MCP',
            value: 'parallel',
            help: 'settings.webSearch.providers.parallel.help',
            _help: t('settings.webSearch.providers.parallel.help'),
            link: 'https://docs.parallel.ai/integrations/mcp/search-mcp',
          },
        ]
      : []),
    {
      label: 'Serply',
      value: 'serply',
      help: 'settings.webSearch.providers.serply.help',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.webSearch.providers.serply.help'),
      link: 'https://serply.io',
    },
    {
      label: 'Keenable',
      value: 'keenable',
      help: 'settings.webSearch.providers.keenable.help',
      // Only kept for easy reference in i18n Ally
      _help: t('settings.webSearch.providers.keenable.help'),
      link: 'https://docs.keenable.ai/api-keys',
    },
    {
      label: 'Exa',
      value: 'exa',
      help: 'settings.webSearch.providers.exa.help',
      _help: t('settings.webSearch.providers.exa.help'),
      link: 'https://dashboard.exa.ai/api-keys',
    },
  ])
  const tavilySearchTopicOptions = ['general', 'news', 'finance']
  const selectedAiProvider = computed(() =>
    aiProviderOptions.value.find((o) => o.value === config.value.ai.provider),
  )
  const aiApiKeyRequired = computed(() => isAiApiKeyRequired(config.value.ai.provider))
  const protocolValues: AiApiProtocol[] = ['auto', 'chat-completions', 'responses']
  const aiProtocolOptions = computed(() =>
    protocolValues.map((value) => ({ label: t(`settings.ai.protocol.options.${value}`), value })),
  )
  const aiProtocol = computed({
    get: () => config.value.ai.protocol ?? 'auto',
    set: (value: AiApiProtocol) => (config.value.ai.protocol = value),
  })
  const resolvedAiProtocol = computed(() =>
    isServerMode.value ? undefined : resolveAiProtocol(config.value.ai),
  )
  const aiProtocolHelp = computed(() => {
    if (aiProtocol.value !== 'auto') return
    return resolvedAiProtocol.value
      ? t('settings.ai.protocol.autoHelp', {
          protocol: t(`settings.ai.protocol.options.${resolvedAiProtocol.value}`),
        })
      : t('settings.ai.protocol.serverAutoHelp')
  })
  const showResponsesCorsWarning = computed(
    () =>
      resolvedAiProtocol.value === 'responses' &&
      (parseAiBaseUrl(aiApiBase.value)?.hostname === 'api.openai.com' ||
        (config.value.ai.provider === 'openai-compatible' && !config.value.ai.apiBase?.trim())),
  )
  const selectedAiModel = computed({
    get: () => config.value.ai.model,
    set: (value) => {
      if (config.value.ai.model !== value) {
        config.value.ai.reasoningEffort = undefined
        config.value.ai.temperature = undefined
      }
      config.value.ai.model = value
    },
  })
  const aiModelOptions = computed(() => {
    const ids = aiModels.value.map(({ id }) => id)
    const current = selectedAiModel.value
    if (ids.length && current && !ids.includes(current)) ids.unshift(current)
    return ids
  })
  const openRouterModelHints = computed(() => {
    if (config.value.ai.provider !== 'openrouter') return []
    const model = aiModels.value.find(({ id }) => id === selectedAiModel.value)
    if (!model) return []

    const hints: string[] = []
    if (model.contextLength) {
      hints.push(t('settings.ai.modelHints.contextLength', { tokens: n(model.contextLength) }))
    }
    if (model.maxCompletionTokens) {
      hints.push(t('settings.ai.modelHints.maxOutput', { tokens: n(model.maxCompletionTokens) }))
    }
    if (
      model.supportedParameters?.some((key) => key === 'reasoning' || key === 'include_reasoning')
    ) {
      hints.push(t('settings.ai.modelHints.reasoning'))
    }
    return hints
  })
  const aiTemperature = computed({
    get: () => config.value.ai.temperature,
    set: (value) => {
      config.value.ai.temperature = parseAiTemperature(value)
    },
  })
  const aiModelSettings = computed(() => getAiModelSettings(config.value.ai))
  const reasoningEffortOptions = computed(() =>
    ['default', ...aiModelSettings.value.efforts].map((value) => ({
      label: t(`settings.ai.reasoningEfforts.${value}`),
      value,
    })),
  )
  const reasoningEffort = computed({
    get: () =>
      aiModelSettings.value.efforts.find((value) => value === config.value.ai.reasoningEffort) ??
      'default',
    set: (value) => {
      config.value.ai.reasoningEffort = parseAiReasoningEffort(value)
    },
  })
  const selectedWebSearchProvider = computed(() =>
    webSearchProviderOptions.value.find((o) => o.value === config.value.webSearch.provider),
  )

  // Try to find available AI models based on selected provider
  const debouncedListAiModels = useDebounceFn(
    async (url: string, apiKey: string | undefined, signal: AbortSignal) => {
      if (signal.aborted) return
      try {
        const response = await fetch(url, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          signal,
        })
        if (signal.aborted) return
        if (!response.ok) {
          aiModelsError.value = response.status === 401 || response.status === 403 ? 'auth' : 'http'
          return
        }

        const models = parseModelsResponse(await response.json())
        if (signal.aborted) return
        if (models) aiModels.value = models
        else aiModelsError.value = 'invalidResponse'
      } catch (error) {
        if (!signal.aborted) {
          aiModelsError.value = error instanceof SyntaxError ? 'invalidResponse' : 'network'
        }
      } finally {
        if (!signal.aborted) loadingAiModels.value = false
      }
    },
    500,
  )

  function createAndSelectAiModel(model: string) {
    if (!aiModelOptions.value.includes(model)) aiModels.value.push({ id: model })
    selectedAiModel.value = model
  }

  // Reset AI config when provider changed
  watch(
    () => config.value.ai.provider,
    () => {
      if (isServerMode.value) return
      config.value.ai.apiKey = ''
      config.value.ai.apiBase = ''
      config.value.ai.protocol = 'auto'
      config.value.ai.model =
        config.value.ai.provider === 'openai-compatible' ? DEFAULT_AI_MODEL : ''
      config.value.ai.contextSize = undefined
      config.value.ai.maxOutputTokens = undefined
      config.value.ai.reasoningEffort = undefined
      config.value.ai.temperature = undefined
    },
  )
  // Invalidate the previous request immediately; debounce only the next fetch.
  watch(
    [
      showModal,
      isServerMode,
      () => config.value.ai.provider,
      () => config.value.ai.apiKey,
      aiApiBase,
    ],
    ([open, serverMode, provider, apiKey, apiBase], _previous, onCleanup) => {
      aiModels.value = []
      aiModelsError.value = undefined
      loadingAiModels.value = false
      if (!open || serverMode) return

      const url = getModelsUrl(apiBase, provider)
      if (!url) {
        aiModelsError.value = 'invalidBase'
        return
      }

      const request = new AbortController()
      onCleanup(() => request.abort())
      loadingAiModels.value = true
      void debouncedListAiModels(url, apiKey, request.signal)
    },
    { immediate: true },
  )
  // Reset web search config when provider changed
  watch(
    () => config.value.webSearch.provider,
    () => {
      if (isServerMode.value) return
      config.value.webSearch.apiKey = ''
      config.value.webSearch.apiBase = ''
    },
  )

  defineExpose({
    show() {
      showModal.value = true
    },
  })
</script>

<template>
  <div class="contents">
    <USlideover
      v-model:open="showModal"
      side="right"
      :title="$t('settings.title')"
      :ui="{ content: 'max-w-md' }"
    >
      <template #body>
        <UAccordion v-model="activeSections" type="multiple" :items="settingSections" collapsible>
          <!-- AI provider -->
          <template #ai>
            <div class="flex flex-col gap-y-2 mb-2">
              <UFormField>
                <template v-if="selectedAiProvider?.help || selectedAiProvider?.link" #help>
                  <i18n-t
                    v-if="selectedAiProvider.help"
                    class="whitespace-pre-wrap"
                    :keypath="selectedAiProvider.help"
                    tag="span"
                  >
                    <UButton
                      v-if="selectedAiProvider.link"
                      class="!p-0"
                      :to="selectedAiProvider.link"
                      target="_blank"
                      variant="link"
                    >
                      {{ selectedAiProvider.linkText || selectedAiProvider.link }}
                    </UButton>
                  </i18n-t>
                  <UButton
                    v-else-if="selectedAiProvider.link"
                    class="!p-0"
                    :to="selectedAiProvider.link"
                    target="_blank"
                    variant="link"
                  >
                    {{ selectedAiProvider.linkText || selectedAiProvider.link }}
                  </UButton>
                </template>
                <USelect
                  v-model="config.ai.provider"
                  class="w-full"
                  :items="aiProviderOptions"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField :label="$t('settings.ai.apiKey')" :required="aiApiKeyRequired">
                <PasswordInput
                  v-model="config.ai.apiKey"
                  class="w-full"
                  :placeholder="$t('settings.ai.apiKey')"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField :label="$t('settings.ai.apiBase')">
                <UInput
                  v-model="config.ai.apiBase"
                  class="w-full"
                  :placeholder="aiApiBase"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField
                v-if="supportsResponsesProtocol(config.ai.provider)"
                :label="$t('settings.ai.protocol.label')"
              >
                <template v-if="aiProtocolHelp || showResponsesCorsWarning" #help>
                  <p v-if="aiProtocolHelp">{{ aiProtocolHelp }}</p>
                  <p v-if="showResponsesCorsWarning" class="text-warning">
                    {{ $t('settings.ai.protocol.corsWarning') }}
                  </p>
                </template>
                <USelect
                  v-model="aiProtocol"
                  class="w-full"
                  :items="aiProtocolOptions"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField :label="$t('settings.ai.model')" required>
                <template v-if="!isServerMode" #help>
                  <div aria-live="polite">
                    <p v-if="loadingAiModels">{{ $t('settings.ai.modelsLoading') }}</p>
                    <p v-else-if="aiModelsError" class="text-warning">
                      {{ $t(`settings.ai.modelsErrors.${aiModelsError}`) }}
                    </p>
                    <p v-if="openRouterModelHints.length">{{ openRouterModelHints.join(' · ') }}</p>
                  </div>
                </template>
                <UInputMenu
                  v-if="aiModelOptions.length && !isServerMode"
                  v-model="selectedAiModel"
                  class="w-full"
                  :items="aiModelOptions"
                  :placeholder="$t('settings.ai.model')"
                  create-item
                  @create="createAndSelectAiModel"
                />
                <UInput
                  v-else
                  v-model="selectedAiModel"
                  class="w-full"
                  :placeholder="$t('settings.ai.model')"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField
                v-if="config.ai.model && aiModelSettings.efforts.length"
                :label="$t('settings.ai.reasoningEffort')"
                :help="$t('settings.ai.reasoningEffortHelp')"
              >
                <USelect
                  v-model="reasoningEffort"
                  class="w-full"
                  :items="reasoningEffortOptions"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField
                :label="$t('settings.ai.temperature')"
                :help="$t('settings.ai.temperatureHelp')"
              >
                <UInput
                  v-model="aiTemperature"
                  class="w-26"
                  type="number"
                  :min="0"
                  step="any"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField :label="$t('settings.ai.contextSize')">
                <template #help>
                  {{ $t('settings.ai.contextSizeHelp') }}
                </template>
                <UInput
                  v-model="config.ai.contextSize"
                  class="w-26"
                  type="number"
                  placeholder="256000"
                  :min="512"
                  :disabled="isServerMode"
                />
                tokens
              </UFormField>
              <UFormField :label="$t('settings.ai.maxOutputTokens')">
                <template #help>
                  {{ $t('settings.ai.maxOutputTokensHelp') }}
                </template>
                <UInput
                  v-model.optional="config.ai.maxOutputTokens"
                  class="w-26"
                  type="number"
                  :min="1"
                  :disabled="isServerMode"
                />
                tokens
              </UFormField>
            </div>
          </template>

          <!-- Web search -->
          <template #web-search>
            <div class="flex flex-col gap-y-2">
              <UFormField>
                <template #help>
                  <i18n-t
                    v-if="selectedWebSearchProvider?.help"
                    :keypath="selectedWebSearchProvider.help"
                    tag="p"
                  >
                    <UButton
                      class="!p-0"
                      :to="selectedWebSearchProvider.link"
                      target="_blank"
                      variant="link"
                    >
                      {{ selectedWebSearchProvider.link }}
                    </UButton>
                  </i18n-t>
                </template>
                <USelect
                  v-model="config.webSearch.provider"
                  class="w-full"
                  :items="webSearchProviderOptions"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField
                :label="$t('settings.webSearch.apiKey')"
                :required="
                  config.webSearch.provider === 'exa' ||
                  (!config.webSearch.apiBase &&
                    !['youcom', 'parallel', 'keenable'].includes(config.webSearch.provider))
                "
              >
                <PasswordInput
                  v-model="config.webSearch.apiKey"
                  class="w-full"
                  :placeholder="
                    config.webSearch.provider === 'youcom'
                      ? $t('settings.webSearch.providers.youcom.apiKeyPlaceholder')
                      : config.webSearch.provider === 'keenable'
                        ? $t('settings.webSearch.providers.keenable.apiKeyPlaceholder')
                        : $t('settings.webSearch.apiKey')
                  "
                  :disabled="isServerMode"
                />
              </UFormField>

              <template v-if="config.webSearch.provider === 'google-pse'">
                <UFormField
                  :label="$t('settings.webSearch.providers.google-pse.pseIdLabel')"
                  required
                >
                  <UInput
                    v-model="config.webSearch.googlePseId"
                    class="w-full"
                    :placeholder="$t('settings.webSearch.providers.google-pse.pseIdPlaceholder')"
                    :disabled="isServerMode"
                  />
                </UFormField>
              </template>

              <UFormField
                v-if="selectedWebSearchProvider?.supportsCustomApiBase"
                :label="$t('settings.webSearch.apiBase')"
              >
                <UInput
                  v-model="config.webSearch.apiBase"
                  class="w-full"
                  :placeholder="webSearchApiBase"
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField :label="$t('settings.webSearch.queryLanguage')">
                <template #help>
                  <i18n-t
                    class="whitespace-pre-wrap"
                    keypath="settings.webSearch.queryLanguageHelp"
                    tag="p"
                  />
                </template>
                <LangSwitcher
                  :value="config.webSearch.searchLanguage"
                  @update="config.webSearch.searchLanguage = $event"
                  private
                  :disabled="isServerMode"
                />
              </UFormField>
              <UFormField :label="$t('settings.webSearch.concurrencyLimit')">
                <template #help>
                  {{ $t('settings.webSearch.concurrencyLimitHelp') }}
                </template>
                <UInput
                  v-model="config.webSearch.concurrencyLimit"
                  class="w-15"
                  type="number"
                  placeholder="2"
                  :min="1"
                  :max="5"
                  :step="1"
                  :disabled="isServerMode"
                />
              </UFormField>

              <!-- Tavily-specific settings -->
              <template v-if="config.webSearch.provider === 'tavily'">
                <UFormField
                  :label="$t('settings.webSearch.providers.tavily.advancedSearch')"
                  :help="$t('settings.webSearch.providers.tavily.advancedSearchHelp')"
                >
                  <USwitch
                    v-model="config.webSearch.tavilyAdvancedSearch"
                    :disabled="isServerMode"
                  />
                </UFormField>
                <UFormField
                  :label="$t('settings.webSearch.providers.tavily.searchTopic')"
                  :help="$t('settings.webSearch.providers.tavily.searchTopicHelp')"
                >
                  <USelect
                    v-model="config.webSearch.tavilySearchTopic"
                    class="w-30"
                    :items="tavilySearchTopicOptions"
                    placeholder="general"
                    :disabled="isServerMode"
                  />
                </UFormField>
              </template>
            </div>
          </template>
        </UAccordion>
      </template>

      <template #footer>
        <div class="flex items-center justify-between gap-2 w-full">
          <p class="text-sm text-[var(--ws-ink-muted)]">
            {{ isServerMode ? $t('serverMode.configNotice') : $t('settings.disclaimer') }}
          </p>
          <UButton
            v-if="!isServerMode"
            color="primary"
            icon="i-lucide-check"
            @click="showModal = false"
          >
            {{ $t('settings.save') }}
          </UButton>
        </div>
      </template>
    </USlideover>
  </div>
</template>
