import { deepResearch } from '~~/lib/core/deep-research'
import {
  createRequestLimiter,
  normalizeConcurrencyLimit,
  type RequestLimiter,
} from '~~/lib/core/rate-limit'
import {
  createReadSource,
  isFirecrawlCompatibleProvider,
  resolveWebSearchApiBase,
  searchWeb,
  type WebSearchFunction,
  type WebSearchOptions,
} from '~~/lib/core/web-search'
import pLimit from 'p-limit'
import { z } from 'zod'
import type { ConfigAi, ConfigWebSearchProvider } from '~~/shared/types/config'
import { parseAiReasoningEffort, parseAiTemperature } from '~~/shared/utils/ai-model-settings'
import type { RuntimeConfig } from 'nuxt/schema'
import { researchRequestSchema } from '~~/shared/utils/research-input'
import { toClientErrorMessage } from '~~/shared/utils/redact'
import { getServerProxyFetch, proxyEnvFromRuntimeConfig } from '~~/server/utils/proxy'
import { createParallelWebSearch } from '~~/server/utils/parallel-search'
import { getApiKeyPool } from '~~/server/utils/api-key-pool'
import { assertAccessAuthorized } from '~~/server/utils/access'
import { REQUEST_BODY_LIMITS, readApiBody } from '~~/server/utils/request-body'

export default defineEventHandler(async (event) => {
  // This route spends the server's AI and search keys, so it does not rely on the path-based
  // middleware alone
  assertAccessAuthorized(event)
  const runtimeConfig = useRuntimeConfig()
  const body = await readApiBody(event, REQUEST_BODY_LIMITS['/api/research'])
  const parsedBody = researchRequestSchema.safeParse(body)
  if (!parsedBody.success) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid research request parameters',
      data: z.flattenError(parsedBody.error),
    })
  }

  const {
    query,
    breadth,
    depth,
    languageCode,
    searchLanguageCode,
    searchConstraints,
    sourceUrls,
    originalQuery,
    learnings = [],
    currentDepth = 1,
    nodeId = '0',
    retryNode,
  } = parsedBody.data

  // Create server-side configuration
  const serverConfig: ConfigAi = {
    provider: runtimeConfig.public.aiProvider as ConfigAi['provider'],
    apiKey: runtimeConfig.aiApiKey,
    apiBase: runtimeConfig.aiApiBase,
    model: runtimeConfig.public.aiModel,
    contextSize: runtimeConfig.public.aiContextSize,
    maxOutputTokens: runtimeConfig.public.aiMaxOutputTokens || undefined,
    reasoningEffort: parseAiReasoningEffort(runtimeConfig.public.aiReasoningEffort),
    temperature: parseAiTemperature(runtimeConfig.public.aiTemperature),
    fetch: getServerProxyFetch(proxyEnvFromRuntimeConfig(runtimeConfig)),
  }

  // Create server-side web search function
  const serverWebSearch = createServerWebSearch(runtimeConfig)
  serverWebSearch.provider = runtimeConfig.public.webSearchProvider as ConfigWebSearchProvider

  // Create server-side pLimit instance
  const serverPLimit = pLimit(
    normalizeConcurrencyLimit(runtimeConfig.public.webSearchConcurrencyLimit),
  )

  // Set response headers for streaming
  setHeader(event, 'Content-Type', 'text/event-stream')
  setHeader(event, 'Cache-Control', 'no-cache')
  setHeader(event, 'Connection', 'keep-alive')

  const requestAbort = createRequestAbort(
    event,
    serverOperationTimeout(runtimeConfig.public.researchResearchTimeoutMs),
  )

  const stream = new ReadableStream({
    async start(controller) {
      const writer = createSSEWriter(controller, requestAbort.canWrite)

      const onProgress = (step: any) => {
        if (requestAbort.signal.aborted) return
        writer.write(step)
      }

      try {
        await deepResearch({
          query,
          originalQuery,
          breadth,
          maxDepth: depth,
          languageCode,
          aiConfig: serverConfig,
          searchLanguageCode,
          searchConstraints,
          sourceUrls,
          learnings,
          currentDepth,
          nodeId,
          retryNode,
          onProgress,
          webSearchFunction: serverWebSearch,
          pLimitInstance: serverPLimit,
          signal: requestAbort.signal,
        })
      } catch (error) {
        if (!requestAbort.signal.aborted) {
          writer.write({
            type: 'error',
            message: toClientErrorMessage(error instanceof Error ? error.message : String(error)),
            nodeId,
          })
        }
      } finally {
        if (requestAbort.reason() === 'timeout') {
          writer.write({
            type: 'error',
            code: 'timeout',
            message: 'The research request timed out.',
            nodeId,
          })
        }
        await serverWebSearch.close?.()
        requestAbort.cleanup()
        writer.close()
      }
    },
    cancel() {
      requestAbort.abort('stream-cancel')
    },
  })

  return sendStream(event, stream)
})

const serverSearchLimiters = new Map<string, RequestLimiter>()

function getServerWebSearchLimiter(
  provider: ConfigWebSearchProvider,
  apiBase: string | undefined,
  concurrencyLimit: unknown,
): RequestLimiter {
  const normalizedConcurrency = normalizeConcurrencyLimit(concurrencyLimit)
  const key = `${provider}:${resolveWebSearchApiBase(provider, apiBase) ?? ''}`
  let limiter = serverSearchLimiters.get(key)
  if (!limiter) {
    limiter = createRequestLimiter({
      concurrency: normalizedConcurrency,
      retryOnRateLimit: isFirecrawlCompatibleProvider(provider),
    })
    serverSearchLimiters.set(key, limiter)
  } else {
    limiter.setConcurrency(normalizedConcurrency)
  }
  return limiter
}

export function createServerWebSearch(runtimeConfig: RuntimeConfig): WebSearchFunction {
  const proxyFetch = getServerProxyFetch(proxyEnvFromRuntimeConfig(runtimeConfig))
  if (runtimeConfig.public.webSearchProvider === 'parallel') {
    return createParallelWebSearch({ fetch: proxyFetch })
  }
  const provider = runtimeConfig.public.webSearchProvider as ConfigWebSearchProvider
  const limiter = getServerWebSearchLimiter(
    provider,
    runtimeConfig.webSearchApiBase,
    runtimeConfig.public.webSearchConcurrencyLimit,
  )
  const runSearch = async (query: string, options: WebSearchOptions) => {
    const sharedConfig = {
      provider,
      apiBase: runtimeConfig.webSearchApiBase,
      googlePseId: runtimeConfig.public.googlePseId,
      tavilyAdvancedSearch: runtimeConfig.public.tavilyAdvancedSearch,
      tavilySearchTopic: runtimeConfig.public.tavilySearchTopic as
        'general' | 'news' | 'finance' | undefined,
      fetch: proxyFetch,
    }

    if (provider === 'firecrawl' || provider === 'crw') {
      return searchWeb({ ...sharedConfig, apiKey: runtimeConfig.webSearchApiKey }, query, options)
    }
    if (provider === 'google-pse' && !runtimeConfig.public.googlePseId) {
      throw new Error('NUXT_PUBLIC_GOOGLE_PSE_ID environment variable not set.')
    }
    // You.com and Keenable work keyless; when keys are configured, rotate them
    // like the other keyed providers (comma-separated NUXT_WEB_SEARCH_API_KEY).
    if (
      (provider === 'youcom' || provider === 'keenable') &&
      !runtimeConfig.webSearchApiKey?.trim()
    ) {
      return searchWeb({ ...sharedConfig, apiKey: undefined }, query, options)
    }

    const pooled = Object.hasOwn(pooledProviders, provider)
      ? (provider as keyof typeof pooledProviders)
      : 'tavily'
    return getApiKeyPool(pooled, runtimeConfig.webSearchApiKey).withKey(
      (apiKey) => searchWeb({ ...sharedConfig, provider: pooled, apiKey }, query, options),
      { label: pooledProviders[pooled], signal: options.signal },
    )
  }
  const search: WebSearchFunction = (query, options) =>
    limiter.run(() => runSearch(query, options), options.signal)

  let rawReadSource: WebSearchFunction['readSource']
  if (provider === 'firecrawl') {
    rawReadSource = createReadSource({
      provider,
      apiKey: runtimeConfig.webSearchApiKey,
      apiBase: runtimeConfig.webSearchApiBase,
    })
  } else if (provider === 'keenable') {
    rawReadSource = !runtimeConfig.webSearchApiKey?.trim()
      ? createReadSource({ provider, fetch: proxyFetch })
      : (url, options) =>
          getApiKeyPool('keenable', runtimeConfig.webSearchApiKey).withKey(
            (apiKey) => createReadSource({ provider, apiKey, fetch: proxyFetch })!(url, options),
            {
              label: 'Keenable',
              signal: options.signal,
              // Page-level failures must not disable an otherwise valid API key.
              isKeyError: (error) => {
                const status = (error as { status?: number })?.status
                return status === 401 || status === 403
              },
            },
          )
  } else if (provider === 'tavily') {
    rawReadSource = (url, options) =>
      getApiKeyPool('tavily', runtimeConfig.webSearchApiKey).withKey(
        (apiKey) => createReadSource({ provider, apiKey })!(url, options),
        {
          label: 'Tavily',
          signal: options.signal,
          // Page-level failures must not disable an otherwise valid API key.
          isKeyError: (error) => {
            const status = (error as { response?: { status?: number } })?.response?.status
            return status === 401 || status === 403
          },
        },
      )
  }
  const readSource: WebSearchFunction['readSource'] = rawReadSource
    ? (url, options) => limiter.run(() => rawReadSource(url, options), options.signal)
    : undefined
  return Object.assign(search, { provider, readSource })
}

/** Providers whose comma-separated keys rotate through an API key pool. */
const pooledProviders = {
  tavily: 'Tavily',
  'google-pse': 'Google PSE',
  youcom: 'You.com',
  serply: 'Serply',
  keenable: 'Keenable',
} as const
