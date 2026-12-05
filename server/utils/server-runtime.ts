import type { RuntimeConfig } from 'nuxt/schema'
import { EXA_API_BASE, isExaKeyError } from '~~/lib/core/exa-search'
import { KEENABLE_API_BASE } from '~~/lib/core/keenable-search'
import {
  createRequestLimiter,
  normalizeConcurrencyLimit,
  type RequestLimiter,
} from '~~/lib/core/rate-limit'
import type { ReadSourceFunction } from '~~/lib/core/read-source'
import {
  createReadSource,
  isFirecrawlCompatibleProvider,
  resolveWebSearchApiBase,
  searchWeb,
  TAVILY_API_BASE,
  type WebSearchConfig,
  type WebSearchFunction,
  type WebSearchOptions,
} from '~~/lib/core/web-search'
import type { ConfigAi, ConfigWebSearchProvider } from '~~/shared/types/config'
import { abortable, throwIfAborted } from '~~/shared/utils/abort'
import { parseAiProtocol } from '~~/shared/utils/ai-model'
import { parseAiReasoningEffort, parseAiTemperature } from '~~/shared/utils/ai-model-settings'
import { getApiKeyPool } from '~~/server/utils/api-key-pool'
import { createParallelWebSearch, PARALLEL_SEARCH_ENDPOINT } from '~~/server/utils/parallel-search'
import { createWebRouterWebSearch, resolveWebRouterMcpUrl } from '~~/server/utils/webrouter-search'
import {
  getServerProxyFetch,
  isAxiosCompatibleProxy,
  proxyEnvFromRuntimeConfig,
  resolveProxyConfig,
  shouldBypassProxy,
  type ResolvedProxy,
} from '~~/server/utils/proxy'
import { createAgentSSEStream } from '~~/server/utils/sse'
import { validateSafePublicUrl } from '~~/server/utils/ssrf-guard'

let activeAgentRequests = 0

export function createLimitedAgentSSEStream<T>(
  event: Parameters<typeof createAgentSSEStream<T>>[0],
  timeoutMs: number,
  options: Parameters<typeof createAgentSSEStream<T>>[2],
) {
  const configuredLimit = Number(process.env.NUXT_AGENT_MAX_CONCURRENT_REQUESTS)
  const limit = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 8
  if (activeAgentRequests >= limit) {
    throw createError({ statusCode: 429, statusMessage: 'Too many concurrent agent requests' })
  }
  activeAgentRequests++
  try {
    return createAgentSSEStream(event, timeoutMs, {
      ...options,
      async close() {
        try {
          if (options.close) await options.close()
        } finally {
          activeAgentRequests--
        }
      },
    })
  } catch (error) {
    activeAgentRequests--
    throw error
  }
}

export function createServerAiConfig(runtimeConfig: RuntimeConfig): ConfigAi {
  const config = runtimeConfig.public
  return {
    provider: config.aiProvider as ConfigAi['provider'],
    protocol: parseAiProtocol(config.aiProtocol),
    apiKey: runtimeConfig.aiApiKey,
    apiBase: runtimeConfig.aiApiBase,
    model: config.aiModel,
    extractorModel: config.aiExtractorModel?.trim() || undefined,
    contextSize: config.aiContextSize,
    maxOutputTokens: config.aiMaxOutputTokens || undefined,
    reasoningEffort: parseAiReasoningEffort(config.aiReasoningEffort),
    temperature: parseAiTemperature(config.aiTemperature),
    fetch: getServerProxyFetch(proxyEnvFromRuntimeConfig(runtimeConfig)),
  }
}

const serverSearchLimiters = new Map<string, RequestLimiter>()

export function getServerWebSearchLimiter(
  provider: ConfigWebSearchProvider,
  apiBase: string | undefined,
  concurrencyLimit: unknown,
): RequestLimiter {
  const concurrency = normalizeConcurrencyLimit(concurrencyLimit)
  const key = `${provider}:${resolveWebSearchApiBase(provider, apiBase) ?? ''}`
  const existing = serverSearchLimiters.get(key)
  if (existing) {
    existing.setConcurrency(concurrency)
    return existing
  }
  const limiter = createRequestLimiter({
    concurrency,
    retryOnRateLimit: isFirecrawlCompatibleProvider(provider),
  })
  serverSearchLimiters.set(key, limiter)
  return limiter
}

function validateServerReadUrl(url: string, proxy: ResolvedProxy | null, signal?: AbortSignal) {
  throwIfAborted(signal)
  const hostname = proxy && URL.parse(url)?.hostname
  const allowDnsFailureBehindProxy = Boolean(
    hostname && proxy && !shouldBypassProxy(hostname, proxy.noProxy),
  )
  return abortable(validateSafePublicUrl(url, { allowDnsFailureBehindProxy }), signal)
}

export function wrapReadSourceWithSsrfGuard(
  readSource: ReadSourceFunction,
  proxy: ResolvedProxy | null,
): ReadSourceFunction {
  return async (url, options) => {
    const { url: validatedUrl } = await validateServerReadUrl(url, proxy, options.signal)
    throwIfAborted(options.signal)
    const result = await readSource(validatedUrl, options)
    const finalUrl = result?.finalUrl ?? result?.url
    if (finalUrl !== undefined && finalUrl !== validatedUrl)
      await validateServerReadUrl(finalUrl, proxy, options.signal)
    return result
  }
}

const pooledProviders = {
  tavily: 'Tavily',
  'google-pse': 'Google PSE',
  youcom: 'You.com',
  serply: 'Serply',
  keenable: 'Keenable',
  exa: 'Exa',
} as const

const fixedReadEndpoints: Partial<Record<ConfigWebSearchProvider, string>> = {
  tavily: TAVILY_API_BASE,
  keenable: KEENABLE_API_BASE,
  parallel: PARALLEL_SEARCH_ENDPOINT,
  exa: EXA_API_BASE,
}

function createStandardWebSearch(config: WebSearchConfig): WebSearchFunction {
  const { provider, apiKey, googlePseId } = config
  const keyless = (provider === 'youcom' || provider === 'keenable') && !apiKey?.trim()
  const search: WebSearchFunction = (query, options) => {
    if (isFirecrawlCompatibleProvider(provider) || keyless) {
      return searchWeb({ ...config, apiKey: keyless ? undefined : apiKey }, query, options)
    }
    if (provider === 'google-pse' && !googlePseId)
      throw new Error('NUXT_PUBLIC_GOOGLE_PSE_ID environment variable not set.')

    const pooled = Object.hasOwn(pooledProviders, provider)
      ? (provider as keyof typeof pooledProviders)
      : 'tavily'
    return getApiKeyPool(pooled, apiKey).withKey(
      (key) => searchWeb({ ...config, provider: pooled, apiKey: key }, query, options),
      {
        label: pooledProviders[pooled],
        signal: options.signal,
        isKeyError: pooled === 'exa' ? isExaKeyError : undefined,
      },
    )
  }
  if (provider === 'tavily' || provider === 'exa' || (provider === 'keenable' && !keyless)) {
    search.readSource = (url, options) =>
      getApiKeyPool(provider, apiKey).withKey(
        (key) => createReadSource({ ...config, apiKey: key })!(url, options),
        {
          label: pooledProviders[provider],
          signal: options.signal,
          // Page-level failures must not cool down an otherwise valid API key.
          isKeyError:
            provider === 'exa'
              ? isExaKeyError
              : (error) => {
                  const httpError = error as {
                    status?: number
                    response?: { status?: number }
                  } | null
                  const status = httpError?.response?.status ?? httpError?.status
                  return status === 401 || status === 403
                },
        },
      )
  } else {
    search.readSource = createReadSource({ ...config, apiKey: keyless ? undefined : apiKey })
  }
  return search
}

export function createServerWebSearch(runtimeConfig: RuntimeConfig) {
  const config = runtimeConfig.public
  const provider = config.webSearchProvider as ConfigWebSearchProvider
  const proxyEnv = proxyEnvFromRuntimeConfig(runtimeConfig)
  const proxyFetch = getServerProxyFetch(proxyEnv)
  const raw =
    provider === 'parallel'
      ? createParallelWebSearch({ fetch: proxyFetch })
      : provider === 'webrouter'
        ? createWebRouterWebSearch({
            apiBase: runtimeConfig.webSearchApiBase,
            apiKey: runtimeConfig.webSearchApiKey,
            fetch: proxyFetch,
          })
        : createStandardWebSearch({
            provider,
            apiBase: runtimeConfig.webSearchApiBase,
            apiKey: runtimeConfig.webSearchApiKey,
            googlePseId: config.googlePseId,
            tavilyAdvancedSearch: config.tavilyAdvancedSearch,
            tavilySearchTopic: config.tavilySearchTopic as WebSearchConfig['tavilySearchTopic'],
            fetch: proxyFetch,
          })
  const limit = getServerWebSearchLimiter(
    provider,
    runtimeConfig.webSearchApiBase,
    config.webSearchConcurrencyLimit,
  )
  const axiosRead = provider === 'tavily' || provider === 'firecrawl'
  const endpoint =
    provider === 'webrouter'
      ? resolveWebRouterMcpUrl(runtimeConfig.webSearchApiBase)
      : (fixedReadEndpoints[provider] ??
        resolveWebSearchApiBase(provider, runtimeConfig.webSearchApiBase))
  const endpointHostname = endpoint && URL.parse(endpoint)?.hostname
  const resolvedProxy = proxyFetch && raw.readSource ? resolveProxyConfig(proxyEnv) : null
  const readProxy =
    resolvedProxy &&
    endpointHostname &&
    !shouldBypassProxy(endpointHostname, resolvedProxy.noProxy) &&
    (!axiosRead || isAxiosCompatibleProxy(resolvedProxy.proxy))
      ? resolvedProxy
      : null
  const guardedRead = raw.readSource && wrapReadSourceWithSsrfGuard(raw.readSource, readProxy)
  const readSource: ReadSourceFunction | undefined =
    guardedRead && ((url, options) => limit.run(() => guardedRead(url, options), options.signal))
  const search = (query: string, options: WebSearchOptions) =>
    limit.run(() => raw(query, options), options.signal)
  return Object.assign(search, {
    provider,
    readSource,
    close: raw.close,
    validateReadUrl: (url: string, signal?: AbortSignal) =>
      validateServerReadUrl(url, readProxy, signal),
  })
}
