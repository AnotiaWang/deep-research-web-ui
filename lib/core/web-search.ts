import { type ReadSourceFunction } from '~~/lib/core/read-source'
import { buildExaFilters, createExaReadSource, searchWithExa } from '~~/lib/core/exa-search'
import { requestFirecrawl } from '~~/lib/core/firecrawl-request'
import {
  buildKeenableFilters,
  createKeenableReadSource,
  searchWithKeenable,
} from '~~/lib/core/keenable-search'
import { createRequestLimiter } from '~~/lib/core/rate-limit'
import { createSearchRequestSignal, SEARCH_REQUEST_TIMEOUT_MS } from '~~/lib/core/search-request'
import axios from 'axios'
import type { Document, SearchResultWeb, SearchResultNews } from '@mendable/firecrawl-js'
import type { TavilyExtractResponse, TavilySearchResponse } from '@tavily/core'
import {
  searchConstraintsSchema,
  resolveSearchPlan,
  type SearchConstraints,
  type SearchLimitation,
} from '~~/shared/utils/search-plan'
import { abortable, isAbortError, throwIfAborted } from '~~/shared/utils/abort'
import type { ConfigWebSearchProvider } from '~~/shared/types/config'
import type { WebSearchResult } from '~~/shared/types/types'

export type WebSearchOptions = SearchConstraints & {
  researchGoal?: string
  maxResults?: number
  /** Search language. Unsupported provider filters are reported through onNotice. */
  lang?: string
  signal?: AbortSignal
  onNotice?: (limitations: SearchLimitation[]) => void
}

export type WebSearchFunction = ((
  query: string,
  options: WebSearchOptions,
) => Promise<WebSearchResult[]>) & {
  provider?: ConfigWebSearchProvider
  readSource?: ReadSourceFunction
  close?: () => Promise<void>
}

export type WebSearchConfig = {
  provider: ConfigWebSearchProvider
  apiKey?: string
  apiBase?: string
  concurrencyLimit?: number
  googlePseId?: string
  tavilyAdvancedSearch?: boolean
  tavilySearchTopic?: 'general' | 'news' | 'finance'
  /**
   * Custom fetch implementation (server-only). Used to route Google PSE /
   * You.com / Serply / Keenable / Exa requests through an outbound proxy. The Axios
   * paths for Tavily and Firecrawl use `HTTP(S)_PROXY` instead. Never set in the browser.
   */
  fetch?: typeof fetch
}

const FIRECRAWL_DEFAULT_API_BASE = 'https://api.firecrawl.dev'
const CRW_DEFAULT_API_BASE = 'https://fastcrw.com/api'
export const TAVILY_API_BASE = 'https://api.tavily.com'
const YOUCOM_KEYLESS_SEARCH_URL = 'https://api.you.com/v1/agents/search'
const YOUCOM_KEYED_SEARCH_URL = 'https://ydc-index.io/v1/search'
const SERPLY_SEARCH_URL = 'https://api.serply.io/v1/search'

/** Single item from the You.com search API `results.web` / `results.news` arrays. */
interface YoucomSearchResult {
  url?: string
  title?: string
  /** Curated summary of the page. */
  description?: string
  /** Excerpts from the page itself. */
  snippets?: string[]
  /** Publication date, e.g. `2025-07-14T00:00:00`. */
  page_age?: string
}

/** Single item from the Serply search API `results` array. */
interface SerplySearchResult {
  link?: string
  title?: string
  description?: string
  metadata?: {
    /** Present on news results, e.g. `2 days ago`. */
    published_time?: string
  }
}

type TavilySearchResult = Pick<
  TavilySearchResponse['results'][number],
  'content' | 'score' | 'title' | 'url'
> & {
  published_date?: TavilySearchResponse['results'][number]['publishedDate']
}

type TavilyExtractResult = Pick<TavilyExtractResponse['results'][number], 'url'> & {
  raw_content?: TavilyExtractResponse['results'][number]['rawContent']
}

/** Keeps the HTTP status so the server key pool can tell key failures from outages. */
function httpError(message: string, status: number) {
  return Object.assign(new Error(message), { status })
}

async function readSearchJson(response: Response, signal: AbortSignal) {
  try {
    return await abortable(response.json(), signal)
  } catch (error) {
    throwIfAborted(signal)
    // Error bodies from the edge may not be JSON. Keep their HTTP status.
    if (!response.ok || error instanceof SyntaxError) return {}
    throw error
  }
}

export function resolveWebSearchApiBase(
  provider: ConfigWebSearchProvider,
  apiBase?: string,
): string | undefined {
  if (provider === 'firecrawl') {
    return apiBase || FIRECRAWL_DEFAULT_API_BASE
  }
  if (provider === 'crw') {
    return apiBase || CRW_DEFAULT_API_BASE
  }
  // tavily / google-pse / youcom do not use a configurable API base in this project
  return undefined
}

export function mapFirecrawlResults(
  items: Array<Document | SearchResultWeb | SearchResultNews> | undefined,
): WebSearchResult[] {
  return (items ?? []).flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const r = item as Document & SearchResultWeb & SearchResultNews
    const url = r.url ?? r.metadata?.sourceURL
    const content = r.markdown || r.snippet || r.description
    if (!url || !content) return []
    return [
      {
        content,
        url,
        title: r.title ?? r.metadata?.title,
        sourceType: r.markdown ? ('page' as const) : ('search-result' as const),
        publishedAt: r.date,
      },
    ]
  })
}

/** Build only filters supported by the selected provider; never silently pretend parity. */
export function buildSearchFilters(provider: ConfigWebSearchProvider, options: WebSearchOptions) {
  const limits: SearchLimitation[] = []
  const time = options.timeRange
  const hasDates = !!(options.startDate || options.endDate)
  const domains = options.includeDomains?.length ? options.includeDomains : undefined
  const date = (value: string) => {
    const [year, month, day] = value.split('-')
    return `${month}/${day}/${year}`
  }
  const tbs = hasDates
    ? `cdr:1${options.startDate ? `,cd_min:${date(options.startDate)}` : ''}${options.endDate ? `,cd_max:${date(options.endDate)}` : ''}`
    : time
      ? `qdr:${{ day: 'd', week: 'w', month: 'm', year: 'y' }[time]}`
      : undefined
  const google: Record<string, string> = {}
  if (options.lang) google.lr = `lang_${options.lang === 'zh' ? 'zh-CN' : options.lang}`
  if (time && !hasDates)
    google.dateRestrict = { day: 'd1', week: 'w1', month: 'm1', year: 'y1' }[time]
  if (hasDates) limits.push('time') // PSE has no equivalent publication-date interval filter.
  if (domains?.length === 1) {
    google.siteSearch = domains[0]!
    google.siteSearchFilter = 'i'
  } else if (domains) limits.push('domains')
  if (options.intent === 'news') limits.push('news')
  if (provider === 'google-pse') return { google, firecrawl: {}, tavily: {}, limitations: limits }
  if (provider === 'serply') {
    // Serply proxies Google web search, so the Google URL parameters apply.
    // Domains are handled by the adapter with a `site:` clause in the query.
    const serply: Record<string, string> = {}
    if (tbs && !hasDates) serply.tbs = tbs
    if (google.lr) serply.lr = google.lr
    if (options.intent === 'news') serply.tbm = 'nws'
    return {
      google: {},
      firecrawl: {},
      tavily: {},
      serply,
      // Explicit publication-date windows (cdr) are not applied reliably.
      limitations: hasDates ? ['time' as const] : [],
    }
  }
  if (provider === 'keenable') {
    const { keenable, limitations } = buildKeenableFilters(options)
    return { google: {}, firecrawl: {}, tavily: {}, keenable, limitations }
  }
  if (provider === 'exa') {
    const { exa, limitations } = buildExaFilters(options)
    return { google: {}, firecrawl: {}, tavily: {}, exa, limitations }
  }
  if (provider === 'youcom' || provider === 'parallel' || provider === 'webrouter')
    return {
      // This adapter does not apply native filters. A mixed web/news
      // response does not enforce the caller's news intent.
      google: {},
      firecrawl: {},
      tavily: {},
      limitations: [
        ...(options.intent === 'news' ? ['news' as const] : []),
        ...(time || hasDates ? ['time' as const] : []),
        ...(domains ? ['domains' as const] : []),
        ...(options.lang ? ['language' as const] : []),
      ],
    }
  if (provider === 'crw')
    return {
      google: {},
      firecrawl: {},
      tavily: {},
      limitations: [
        ...(options.intent === 'news' ? ['news' as const] : []),
        ...(time || hasDates ? ['time' as const] : []),
        ...(domains ? ['domains' as const] : []),
        ...(options.lang ? ['language' as const] : []),
      ],
    }
  if (provider === 'firecrawl')
    return {
      google: {},
      tavily: {},
      firecrawl: {
        sources: [options.intent === 'news' ? ('news' as const) : ('web' as const)],
        tbs,
        includeDomains: domains,
      },
      limitations: options.lang ? ['language' as const] : [],
    }
  return {
    google: {},
    firecrawl: {},
    tavily: {
      topic: options.intent,
      timeRange: hasDates ? undefined : time,
      start_date: options.startDate,
      end_date: options.endDate,
      includeDomains: domains,
      language: options.lang,
    },
    limitations: [],
  }
}

async function searchWithFirecrawlCompatible(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const apiUrl = resolveWebSearchApiBase(config.provider, config.apiBase)
  if (!apiUrl) {
    throw new Error(`API base URL is required for provider ${config.provider}`)
  }

  if (!query.trim()) throw new Error('Query cannot be empty')
  const maxResults = options.maxResults ?? 5
  if (maxResults <= 0) throw new Error('limit must be positive')
  const results = await requestFirecrawl<{
    web?: Array<Document | SearchResultWeb>
    news?: Array<Document | SearchResultNews>
  }>(
    apiUrl,
    config.apiKey,
    'search',
    {
      query,
      ...buildSearchFilters(config.provider, options).firecrawl,
      limit: maxResults,
      scrapeOptions: {
        formats: ['markdown'],
      },
    },
    options.signal,
  )

  return mapFirecrawlResults([...(results?.web ?? []), ...(results?.news ?? [])])
}

async function searchWithGooglePse(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const apiKey = config.apiKey
  const pseId = config.googlePseId
  if (!apiKey || !pseId) {
    throw new Error('Google PSE API key or ID not set')
  }

  // Ref: https://developers.google.com/custom-search/v1/using_rest
  const searchParams = new URLSearchParams({
    key: apiKey,
    cx: pseId,
    q: query,
    num: (options.maxResults ?? 5).toString(),
  })
  for (const [key, value] of Object.entries(buildSearchFilters('google-pse', options).google)) {
    searchParams.set(key, value)
  }

  const apiUrl = `https://www.googleapis.com/customsearch/v1?${searchParams.toString()}`
  const signal = createSearchRequestSignal(options.signal)

  try {
    const doFetch = config.fetch ?? fetch
    const response = await abortable(doFetch(apiUrl, { signal }), signal)
    const data = (await readSearchJson(response, signal)) as {
      items?: Array<{ title: string; link: string; snippet: string }>
      error?: { message?: string }
    }

    if (!response.ok) {
      throw httpError(data.error?.message || `HTTP ${response.status}`, response.status)
    }

    if (!data.items) {
      return []
    }

    return data.items.map((item) => ({
      content: item.snippet,
      sourceType: 'search-result' as const,
      url: item.link,
      title: item.title,
    }))
  } catch (error: unknown) {
    throwIfAborted(signal)
    if (isAbortError(error)) throw error
    console.error('Google PSE search failed:', error)
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`Google PSE Error: ${message}`, { cause: error })
  }
}

/** Tavily SDK 1.x uses Node-only modules. Both app modes use the REST API over Axios. */
async function requestTavily<T>(
  config: WebSearchConfig,
  endpoint: 'search' | 'extract',
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const apiKey =
    config.apiKey || (typeof process !== 'undefined' ? process.env.TAVILY_API_KEY : undefined)
  if (!apiKey) throw new Error('No API key provided')
  if (endpoint === 'search') signal = createSearchRequestSignal(signal)
  throwIfAborted(signal)
  try {
    const response = await abortable(
      axios.post<T>(`${TAVILY_API_BASE}/${endpoint}`, body, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal,
        ...(endpoint === 'search' && { timeout: SEARCH_REQUEST_TIMEOUT_MS }),
      }),
      signal,
    )
    return response.data
  } catch (error) {
    throwIfAborted(signal)
    throw error
  }
}

async function searchWithTavily(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const filters = buildSearchFilters('tavily', options).tavily
  const response = await requestTavily<{ results: TavilySearchResult[] }>(
    config,
    'search',
    {
      query,
      max_results: options.maxResults ?? 5,
      search_depth: config.tavilyAdvancedSearch ? 'advanced' : 'basic',
      topic: options.intent ?? config.tavilySearchTopic,
      time_range: filters.timeRange,
      start_date: filters.start_date,
      end_date: filters.end_date,
      include_domains: filters.includeDomains,
      language: filters.language,
    },
    options.signal,
  )
  return response.results
    .filter((x) => !!x?.content && !!x.url)
    .map((r) => ({
      content: r.content,
      sourceType: 'search-result' as const,
      url: r.url,
      title: r.title,
      publishedAt: r.published_date,
      score: r.score,
    }))
}

/**
 * You.com Web Search API.
 *
 * Two endpoints, selected by the presence of an API key:
 * - Keyed: `https://ydc-index.io/v1/search` with `X-API-Key` (higher limits)
 * - Keyless: `https://api.you.com/v1/agents/search` (limited daily quota per
 *   IP; returns 402 once exhausted, which we surface as an error)
 *
 * Response shape (`results.web` and, for news-intent queries, `results.news`):
 * items carry `url`, `title`, `description`, `snippets` (excerpts) and
 * `page_age`. `description` is a curated summary while `snippets` are page
 * excerpts, so both are joined into the result content.
 */
async function searchWithYoucom(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const usingKey = !!config.apiKey
  const apiUrl = new URL(usingKey ? YOUCOM_KEYED_SEARCH_URL : YOUCOM_KEYLESS_SEARCH_URL)
  apiUrl.searchParams.set('query', query)
  apiUrl.searchParams.set('count', (options.maxResults ?? 5).toString())

  const headers: Record<string, string> = {
    Accept: 'application/json',
    // Pin identity encoding: the keyless endpoint can advertise gzip with
    // body bytes that Node's decoder rejects.
    'Accept-Encoding': 'identity',
  }
  if (usingKey) headers['X-API-Key'] = config.apiKey!
  const signal = createSearchRequestSignal(options.signal)

  try {
    const doFetch = config.fetch ?? fetch
    const response = await abortable(doFetch(apiUrl, { headers, signal }), signal)
    if (!response.ok) {
      let message = `HTTP ${response.status}`
      try {
        const body = (await abortable(response.json(), signal)) as { error?: { message?: string } }
        if (body.error?.message) message = `${message}: ${body.error.message}`
      } catch {
        throwIfAborted(signal)
        // Body is not JSON; keep the status-only message.
      }
      throw httpError(
        `You.com search failed (${usingKey ? 'keyed' : 'keyless'}): ${message}`,
        response.status,
      )
    }

    const data = (await abortable(response.json(), signal)) as {
      results?: {
        web?: YoucomSearchResult[]
        news?: YoucomSearchResult[]
      }
    }
    const webResults = data.results?.web ?? []
    const newsResults = data.results?.news ?? []

    return [...webResults, ...newsResults].flatMap<WebSearchResult>((r) => {
      const content = [r.description, ...(r.snippets ?? [])].filter(Boolean).join('\n').trim()
      if (!r.url || !content) return []
      return [
        {
          content,
          sourceType: 'search-result',
          url: r.url,
          title: r.title,
          publishedAt: r.page_age,
        },
      ]
    })
  } catch (error: unknown) {
    throwIfAborted(signal)
    if (isAbortError(error)) throw error
    console.error('You.com search failed:', error)
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`You.com Error: ${message}`, { cause: error })
  }
}

async function searchWithSerply(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions,
): Promise<WebSearchResult[]> {
  const apiKey = config.apiKey
  if (!apiKey) {
    throw new Error('Serply API key not set')
  }

  // Ref: https://serply.io/docs
  const maxResults = options.maxResults ?? 5
  const domains = options.includeDomains ?? []
  const siteClause = domains.map((d) => `site:${d}`).join(' OR ')
  const q = siteClause ? `${query} ${domains.length > 1 ? `(${siteClause})` : siteClause}` : query
  const searchParams = new URLSearchParams({
    q,
    // The API returns at most 10 results per request; the tail is trimmed below.
    num: Math.min(maxResults, 10).toString(),
  })
  for (const [key, value] of Object.entries(buildSearchFilters('serply', options).serply ?? {})) {
    searchParams.set(key, value)
  }
  const apiUrl = `${SERPLY_SEARCH_URL}?${searchParams.toString()}`
  const signal = createSearchRequestSignal(options.signal)

  try {
    const doFetch = config.fetch ?? fetch
    const response = await abortable(
      doFetch(apiUrl, {
        headers: {
          'X-Api-Key': apiKey,
          Accept: 'application/json',
          // Browsers drop this header; the server route sends it as-is.
          'User-Agent': 'deepfolio',
        },
        signal,
      }),
      signal,
    )
    const data = (await readSearchJson(response, signal)) as {
      results?: SerplySearchResult[]
      detail?: string
    }

    if (!response.ok) {
      throw httpError(data.detail || `HTTP ${response.status}`, response.status)
    }

    return (data.results ?? [])
      .flatMap((r): WebSearchResult[] => {
        if (!r.link || !r.description) return []
        return [
          {
            content: r.description,
            sourceType: 'search-result' as const,
            url: r.link,
            ...(r.title ? { title: r.title } : {}),
            ...(r.metadata?.published_time ? { publishedAt: r.metadata.published_time } : {}),
          },
        ]
      })
      .slice(0, maxResults)
  } catch (error: unknown) {
    throwIfAborted(signal)
    if (isAbortError(error)) throw error
    console.error('Serply search failed:', error)
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`Serply Error: ${message}`, { cause: error })
  }
}

/** Run a single web search with the given provider config. */
export async function searchWeb(
  config: WebSearchConfig,
  query: string,
  options: WebSearchOptions = {},
): Promise<WebSearchResult[]> {
  const constraints = searchConstraintsSchema.parse(options)
  options = { ...options, ...resolveSearchPlan({ ...constraints, query, researchGoal: '' }) }
  options.onNotice?.(buildSearchFilters(config.provider, options).limitations)
  switch (config.provider) {
    case 'firecrawl':
    case 'crw':
      return searchWithFirecrawlCompatible(config, query, options)
    case 'google-pse':
      return searchWithGooglePse(config, query, options)
    case 'youcom':
      return searchWithYoucom(config, query, options)
    case 'parallel':
      throw new Error('Parallel Search MCP requires Server Mode (NUXT_PUBLIC_SERVER_MODE=true).')
    case 'webrouter':
      throw new Error('WebRouter requires Server Mode (NUXT_PUBLIC_SERVER_MODE=true).')
    case 'serply':
      return searchWithSerply(config, query, options)
    case 'keenable':
      return searchWithKeenable(config, query, options)
    case 'exa':
      return searchWithExa(config, query, options)
    case 'tavily':
    default:
      return searchWithTavily(config, query, options)
  }
}

export function isFirecrawlCompatibleProvider(provider: ConfigWebSearchProvider) {
  return provider === 'firecrawl' || provider === 'crw'
}

/** Create a reusable search function bound to a fixed config snapshot. */
export function createWebSearch(config: WebSearchConfig): WebSearchFunction {
  const limiter = createRequestLimiter({
    concurrency: config.concurrencyLimit,
    retryOnRateLimit: isFirecrawlCompatibleProvider(config.provider),
  })
  const search: WebSearchFunction = (query, options) =>
    limiter.run(() => searchWeb(config, query, options), options.signal)
  const rawReadSource = createReadSource(config)
  search.readSource = rawReadSource
    ? (url, options) => limiter.run(() => rawReadSource(url, options), options.signal)
    : undefined
  search.provider = config.provider
  return search
}

/** Capability is explicit: CRW search compatibility does not imply scrape support. */
export function createReadSource(config: WebSearchConfig): ReadSourceFunction | undefined {
  if (config.provider === 'tavily')
    return async (url, { signal }) => {
      const response = await requestTavily<{ results: TavilyExtractResult[] }>(
        config,
        'extract',
        {
          urls: [url],
          extract_depth: 'basic',
          timeout: 15,
        },
        signal,
      )
      const result = response.results[0]
      if (!result?.raw_content) return undefined
      return { url, finalUrl: result.url, content: result.raw_content, sourceType: 'page' }
    }
  if (config.provider === 'keenable') return createKeenableReadSource(config)
  if (config.provider === 'exa') return createExaReadSource(config)
  if (config.provider === 'firecrawl')
    return async (url, { signal }) => {
      if (!url.trim()) throw new Error('URL cannot be empty')
      const result = await requestFirecrawl<Document>(
        config.apiBase || FIRECRAWL_DEFAULT_API_BASE,
        config.apiKey,
        'scrape',
        {
          url: url.trim(),
          formats: ['markdown'],
          onlyMainContent: true,
          timeout: 15_000,
        },
        signal,
      )
      if (!result?.markdown) return undefined
      return {
        url,
        finalUrl: result.metadata?.sourceURL ?? url,
        title: result.metadata?.title,
        content: result.markdown,
        sourceType: 'page',
      }
    }
  return undefined
}
