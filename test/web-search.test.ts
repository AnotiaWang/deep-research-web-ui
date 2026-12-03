import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import axios, { AxiosError } from 'axios'
import { resolveWebSearchApiBase } from '../lib/core/web-search.ts'
import { getSearchFailureReason } from '../shared/utils/search-failure.ts'

describe('resolveWebSearchApiBase', () => {
  it('uses Firecrawl default when apiBase is missing', () => {
    assert.equal(resolveWebSearchApiBase('firecrawl'), 'https://api.firecrawl.dev')
  })

  it('uses fastCRW default when apiBase is missing', () => {
    assert.equal(resolveWebSearchApiBase('crw'), 'https://fastcrw.com/api')
  })

  it('prefers explicit apiBase for Firecrawl-compatible providers', () => {
    assert.equal(resolveWebSearchApiBase('firecrawl', 'https://example.com'), 'https://example.com')
    assert.equal(resolveWebSearchApiBase('crw', 'https://crw.local/api'), 'https://crw.local/api')
  })

  it('returns undefined for providers without a configurable API base', () => {
    assert.equal(resolveWebSearchApiBase('tavily'), undefined)
    assert.equal(resolveWebSearchApiBase('tavily', 'https://ignored.example'), undefined)
    assert.equal(resolveWebSearchApiBase('google-pse'), undefined)
    assert.equal(resolveWebSearchApiBase('google-pse', 'https://www.googleapis.com'), undefined)
  })
})

import { buildSearchFilters, mapFirecrawlResults, searchWeb } from '../lib/core/web-search.ts'
import { searchPlanSchema, resolveSearchPlan } from '../shared/utils/search-plan.ts'

describe('provider search filters', () => {
  it('maps news, time and domains to Tavily and Firecrawl native filters', () => {
    const options = {
      intent: 'news' as const,
      timeRange: 'week' as const,
      includeDomains: ['example.com'],
      lang: 'en',
    }
    const tavily = buildSearchFilters('tavily', options)
    assert.equal(tavily.tavily.topic, 'news')
    assert.equal(tavily.tavily.timeRange, 'week')
    assert.deepEqual(tavily.tavily.includeDomains, ['example.com'])
    assert.equal(tavily.tavily.language, 'en')
    const firecrawl = buildSearchFilters('firecrawl', options)
    assert.deepEqual(firecrawl.firecrawl.sources, ['news'])
    assert.equal(firecrawl.firecrawl.tbs, 'qdr:w')
    assert.deepEqual(firecrawl.limitations, ['language'])
  })
  it('maps calendar dates without leaking dates into keywords', () => {
    const options = { startDate: '2026-09-01', endDate: '2026-09-07' }
    assert.equal(
      buildSearchFilters('firecrawl', options).firecrawl.tbs,
      'cdr:1,cd_min:09/01/2026,cd_max:09/07/2026',
    )
    assert.equal(buildSearchFilters('tavily', options).tavily.start_date, options.startDate)
    assert.deepEqual(buildSearchFilters('google-pse', options).limitations, ['time'])
  })
  it('maps PSE relative dates, one domain, and its Chinese language code', () => {
    const filters = buildSearchFilters('google-pse', {
      intent: 'news',
      timeRange: 'week',
      includeDomains: ['example.com'],
      lang: 'zh',
    })
    assert.deepEqual(filters.google, {
      lr: 'lang_zh-CN',
      dateRestrict: 'w1',
      siteSearch: 'example.com',
      siteSearchFilter: 'i',
    })
    assert.deepEqual(filters.limitations, ['news'])
    assert.deepEqual(
      buildSearchFilters('google-pse', { includeDomains: ['a.com', 'b.com'] }).limitations,
      ['domains'],
    )
  })
  it('does not assume CRW implements Firecrawl-specific search filters', () => {
    const filters = buildSearchFilters('crw', {
      intent: 'news',
      timeRange: 'week',
      includeDomains: ['example.com'],
      lang: 'en',
    })
    assert.deepEqual(filters.firecrawl, {})
    assert.deepEqual(filters.limitations, ['news', 'time', 'domains', 'language'])
  })
  it('retains news snippets and dates even when scraping returns no markdown', () => {
    assert.deepEqual(
      mapFirecrawlResults([
        {
          url: 'https://example.com/news',
          title: 'Launch',
          snippet: 'A new product',
          date: '2 hours ago',
        },
      ]),
      [
        {
          url: 'https://example.com/news',
          title: 'Launch',
          content: 'A new product',
          sourceType: 'search-result',
          publishedAt: '2 hours ago',
        },
      ],
    )
    assert.equal(
      mapFirecrawlResults([
        { markdown: 'Page body', metadata: { sourceURL: 'https://example.com' } },
      ])[0]?.sourceType,
      'page',
    )
    assert.deepEqual(mapFirecrawlResults([{ title: 'No usable text' }]), [])
  })
  it('sends native PSE filters on the actual request', async () => {
    const previous = globalThis.fetch
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('q'), 'AI product launches')
      assert.equal(url.searchParams.get('dateRestrict'), 'w1')
      assert.equal(url.searchParams.get('lr'), 'lang_en')
      return Response.json({
        items: [{ link: 'https://example.com', title: 'A launch', snippet: 'News content' }],
      })
    }
    try {
      const notices: string[][] = []
      const results = await searchWeb(
        { provider: 'google-pse', apiKey: 'test-only', googlePseId: 'test-only' },
        'AI product launches',
        {
          intent: 'news',
          timeRange: 'week',
          lang: 'en',
          onNotice: (value) => notices.push(value),
        },
      )
      assert.equal(results.length, 1)
      assert.deepEqual(notices, [['news']])
    } finally {
      globalThis.fetch = previous
    }
  })
})

describe('search plan validation', () => {
  it('copies inherited domain restrictions while allowing domains for unrestricted searches', () => {
    const inherited = { includeDomains: ['example.com'] }
    const plan = { query: 'Acme details', researchGoal: '', includeDomains: ['outside.example'] }
    const resolved = resolveSearchPlan(plan, inherited)
    assert.deepEqual(resolved.includeDomains, ['example.com'])
    resolved.includeDomains!.push('another.example')
    assert.deepEqual(inherited.includeDomains, ['example.com'])
    assert.deepEqual(resolveSearchPlan(plan).includeDomains, plan.includeDomains)
    assert.deepEqual(
      resolveSearchPlan(plan, { includeDomains: [] }).includeDomains,
      plan.includeDomains,
    )
  })

  it('accepts legacy query objects, rejects invalid dates/domains, and never truncates meaningful queries', () => {
    const query =
      'A detailed entity-specific query with a meaningful long product name and comparison'
    assert.equal(searchPlanSchema.parse({ query, researchGoal: '' }).query, query)
    assert.equal(
      searchPlanSchema.safeParse({ query, researchGoal: '', startDate: '2026-02-30' }).success,
      false,
    )
    assert.equal(
      searchPlanSchema.safeParse({
        query,
        researchGoal: '',
        includeDomains: ['https://example.com/path'],
      }).success,
      false,
    )
  })
  it('preserves inherited dates and rejects inverted intervals', () => {
    const plan = { query: 'AI news', researchGoal: '', timeRange: 'year' as const }
    const resolved = resolveSearchPlan(plan, { startDate: '2026-09-01', endDate: '2026-09-07' })
    assert.equal(resolved.timeRange, undefined)
    assert.equal(resolved.startDate, '2026-09-01')
    assert.throws(() =>
      resolveSearchPlan({ ...plan, startDate: '2026-09-07', endDate: '2026-09-01' }),
    )
  })
})

import { createServer } from 'node:http'
import { once } from 'node:events'

it('sends Firecrawl native news filters and consumes its news response', async () => {
  let request: any
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    request = JSON.parse(body)
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        success: true,
        data: {
          news: [
            {
              title: 'Launch',
              url: 'https://example.com',
              snippet: 'New editor',
              date: '2026-09-06',
            },
          ],
        },
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address() as { port: number }
    const results = await searchWeb(
      { provider: 'firecrawl', apiKey: 'test-only', apiBase: `http://127.0.0.1:${address.port}` },
      'AI product launches',
      { intent: 'news', timeRange: 'week' },
    )
    assert.equal(request.query, 'AI product launches')
    assert.equal(request.tbs, 'qdr:w')
    assert.deepEqual(request.sources, ['news'])
    assert.deepEqual(request.scrapeOptions.formats, ['markdown'])
    assert.equal(results[0]?.publishedAt, '2026-09-06')
    assert.equal(results[0]?.sourceType, 'search-result')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
})

import { createReadSource, createWebSearch } from '../lib/core/web-search.ts'

it('sends Tavily search defaults and filters in their REST form and maps useful results', async (t) => {
  const previousAdapter = axios.defaults.adapter
  t.after(() => {
    axios.defaults.adapter = previousAdapter
  })
  const requestBodies: unknown[] = []
  axios.defaults.adapter = async (request) => {
    assert.equal(request.url, 'https://api.tavily.com/search')
    assert.equal(request.method, 'post')
    assert.equal(request.headers.get('Authorization'), 'Bearer test-only')
    requestBodies.push(JSON.parse(request.data))
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      config: request,
      data: {
        results: [
          {
            url: 'https://example.com/news',
            title: 'Product release',
            content: 'Release details',
            published_date: '2026-10-01',
            score: 0.88,
          },
          { url: 'https://example.com/empty', content: '' },
          { content: 'A result missing its URL' },
        ],
      },
    }
  }
  const config = {
    provider: 'tavily' as const,
    apiKey: 'test-only',
    apiBase: 'https://ignored.example',
    tavilyAdvancedSearch: true,
    tavilySearchTopic: 'finance' as const,
  }
  await searchWeb(config, 'quarterly results', { timeRange: 'week' })
  const sources = await searchWeb(config, 'product release', {
    maxResults: 7,
    intent: 'news',
    timeRange: 'month',
    startDate: '2026-10-01',
    endDate: '2026-10-10',
    includeDomains: ['example.com'],
    lang: 'en',
  })
  assert.deepEqual(requestBodies, [
    {
      query: 'quarterly results',
      max_results: 5,
      search_depth: 'advanced',
      topic: 'finance',
      time_range: 'week',
    },
    {
      query: 'product release',
      max_results: 7,
      search_depth: 'advanced',
      topic: 'news',
      start_date: '2026-10-01',
      end_date: '2026-10-10',
      include_domains: ['example.com'],
      language: 'en',
    },
  ])
  assert.deepEqual(sources, [
    {
      url: 'https://example.com/news',
      title: 'Product release',
      content: 'Release details',
      sourceType: 'search-result',
      publishedAt: '2026-10-01',
      score: 0.88,
    },
  ])
})

it('extracts Tavily page text and handles failed or empty page results', async (t) => {
  const previousAdapter = axios.defaults.adapter
  t.after(() => {
    axios.defaults.adapter = previousAdapter
  })
  let results = [{ url: 'https://example.com/final', raw_content: 'Verified page body' }]
  axios.defaults.adapter = async (config) => {
    assert.equal(config.url, 'https://api.tavily.com/extract')
    assert.equal(config.headers.get('Authorization'), 'Bearer test-only')
    const body = JSON.parse(config.data)
    assert.deepEqual(body, {
      urls: ['https://example.com/page'],
      extract_depth: 'basic',
      timeout: 15,
    })
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
      data: {
        results,
        failed_results: results.length
          ? []
          : [{ url: 'https://example.com/page', error: 'Blocked' }],
      },
    }
  }
  const read = createWebSearch({ provider: 'tavily', apiKey: 'test-only' }).readSource!
  assert.deepEqual(await read('https://example.com/page', {}), {
    content: 'Verified page body',
    url: 'https://example.com/page',
    finalUrl: 'https://example.com/final',
    sourceType: 'page',
  })
  results = []
  assert.equal(await read('https://example.com/page', {}), undefined)
  results = [{ url: 'https://example.com/final', raw_content: '' }]
  assert.equal(await read('https://example.com/page', {}), undefined)
  assert.equal(createReadSource({ provider: 'google-pse' }), undefined)
  assert.equal(createReadSource({ provider: 'crw' }), undefined)
})

it('keeps Tavily keyed, supports the environment fallback, and preserves HTTP statuses', async (t) => {
  const previousAdapter = axios.defaults.adapter
  const previousKey = process.env.TAVILY_API_KEY
  t.after(() => {
    axios.defaults.adapter = previousAdapter
    if (previousKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousKey
  })
  let requestCount = 0
  axios.defaults.adapter = async (config) => {
    requestCount++
    assert.equal(config.headers.get('Authorization'), 'Bearer from-env')
    const response = { status: 401, statusText: 'Unauthorized', headers: {}, config, data: {} }
    throw new AxiosError('Unauthorized', AxiosError.ERR_BAD_REQUEST, config, undefined, response)
  }

  delete process.env.TAVILY_API_KEY
  await assert.rejects(searchWeb({ provider: 'tavily' }, 'test', {}), /No API key provided/)
  assert.equal(requestCount, 0)
  process.env.TAVILY_API_KEY = 'from-env'
  const unauthorized = (error: unknown) =>
    axios.isAxiosError(error) && error.response?.status === 401
  await assert.rejects(searchWeb({ provider: 'tavily' }, 'test', {}), unauthorized)
  const read = createReadSource({ provider: 'tavily' })!
  await assert.rejects(read('https://example.com/page', {}), unauthorized)
  assert.equal(requestCount, 2)
})

it('passes cancellation to Tavily search and extraction HTTP requests', async (t) => {
  const previousAdapter = axios.defaults.adapter
  t.after(() => {
    axios.defaults.adapter = previousAdapter
  })
  const config = { provider: 'tavily' as const, apiKey: 'test-only' }
  const read = createReadSource(config)!
  const requests = [
    (signal: AbortSignal) => searchWeb(config, 'test', { signal }),
    (signal: AbortSignal) => read('https://example.com/page', { signal }),
  ]

  for (const request of requests) {
    const controller = new AbortController()
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>()
    axios.defaults.adapter = async (request) => {
      markStarted()
      const signal = request.signal as AbortSignal
      if (request.url?.endsWith('/extract')) assert.equal(signal, controller.signal)
      else assert.equal(request.timeout, 25_000)
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new AxiosError('Canceled')), {
          once: true,
        })
      })
    }
    const pending = request(controller.signal)
    await started
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
  }
})

it(
  'bounds all six slow search requests and preserves caller cancellation',
  { timeout: 3000 },
  async (t) => {
    const previousAdapter = axios.defaults.adapter
    t.after(() => {
      axios.defaults.adapter = previousAdapter
    })
    for (const provider of [
      'tavily',
      'google-pse',
      'youcom',
      'serply',
      'exa',
      'keenable',
    ] as const) {
      for (const phase of ['headers', 'body', 'caller'] as const) {
        // Axios resolves only after the whole body, so its adapter represents both phases.
        if (provider === 'tavily' && phase === 'body') continue
        const deadline = new AbortController()
        const caller = new AbortController()
        const timeout = t.mock.method(AbortSignal, 'timeout', (ms) => {
          assert.equal(ms, 25_000)
          return deadline.signal
        })
        const { promise: reached, resolve: markReached } = Promise.withResolvers<AbortSignal>()
        const pending = () => new Promise<never>(() => {})
        axios.defaults.adapter = (request) => {
          assert.equal(request.timeout, 25_000)
          markReached(request.signal as AbortSignal)
          return pending()
        }
        const fetch: typeof globalThis.fetch = async (_input, init) => {
          assert.ok(init?.signal)
          const signal = init.signal
          if (phase !== 'body') {
            markReached(signal)
            return pending()
          }
          const response = new Response()
          response.json = () => {
            markReached(signal)
            return pending()
          }
          return response
        }
        try {
          const search = searchWeb({ provider, apiKey: 'test', googlePseId: 'id', fetch }, 'test', {
            signal: caller.signal,
          })
          const signal = await reached
          const manual = phase === 'caller'
          const reason = new DOMException('test', manual ? 'AbortError' : 'TimeoutError')
          const rejected = assert.rejects(search, (error: unknown) => {
            assert.equal(error, reason, `${provider}/${phase}`)
            assert.equal(getSearchFailureReason(error), manual ? undefined : 'timeout')
            return true
          })
          const controller = manual ? caller : deadline
          controller.abort(reason)
          await rejected
          assert.equal(signal.reason, reason)
          assert.equal(timeout.mock.callCount(), 1)
          assert.equal(caller.signal.aborted, manual)
        } finally {
          timeout.mock.restore()
        }
      }
    }
  },
)

it('classifies a network disconnect while reading a successful search response', async () => {
  const fetch: typeof globalThis.fetch = async () => {
    const response = new Response()
    response.json = async () => {
      throw new TypeError('Failed to fetch')
    }
    return response
  }
  await assert.rejects(
    searchWeb({ provider: 'serply', apiKey: 'test', fetch }, 'test'),
    (error: unknown) => getSearchFailureReason(error) === 'network',
  )
})

it('scrapes Firecrawl markdown using the configured API base', async () => {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    assert.equal(req.url, '/v2/scrape')
    assert.equal(body.url, 'https://example.com/page')
    assert.deepEqual(body.formats, ['markdown'])
    assert.equal(body.onlyMainContent, true)
    assert.equal(body.timeout, 15_000)
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        success: true,
        data: {
          markdown: 'Official body',
          metadata: { title: 'Official page', sourceURL: 'https://example.com/final' },
        },
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const { port } = server.address() as { port: number }
    const read = createReadSource({
      provider: 'firecrawl',
      apiKey: 'test-only',
      apiBase: `http://127.0.0.1:${port}`,
    })!
    assert.deepEqual(await read('https://example.com/page', {}), {
      url: 'https://example.com/page',
      finalUrl: 'https://example.com/final',
      title: 'Official page',
      content: 'Official body',
      sourceType: 'page',
    })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

describe('youcom provider', () => {
  it('reports unsupported news/time/domain/language filters as limitations', () => {
    const filters = buildSearchFilters('youcom', {
      intent: 'news',
      timeRange: 'week',
      includeDomains: ['example.com'],
      lang: 'en',
    })
    assert.deepEqual(filters.limitations, ['news', 'time', 'domains', 'language'])
    assert.deepEqual(buildSearchFilters('youcom', {}).limitations, [])
  })

  it('sends the query through the keyless endpoint without auth headers', async () => {
    const previous = globalThis.fetch
    let requestedUrl: URL | undefined
    let requestedHeaders: Record<string, string> = {}
    globalThis.fetch = (async (input: any, init?: any) => {
      requestedUrl = new URL(String(input))
      requestedHeaders = init?.headers ?? {}
      return Response.json({
        results: {
          web: [
            {
              url: 'https://example.com/one',
              title: 'Result one',
              description: 'A curated summary',
              snippets: ['An excerpt from the page'],
              page_age: '2026-09-01T00:00:00',
            },
          ],
          news: [
            {
              url: 'https://example.com/news',
              title: 'Result news',
              description: 'A news summary',
            },
          ],
        },
      })
    }) as typeof fetch
    try {
      const notices: string[][] = []
      const results = await searchWeb({ provider: 'youcom' }, 'AI product launches', {
        maxResults: 7,
        onNotice: (value) => notices.push(value),
      })
      assert.equal(requestedUrl?.hostname, 'api.you.com')
      assert.equal(requestedUrl?.pathname, '/v1/agents/search')
      assert.equal(requestedUrl?.searchParams.get('query'), 'AI product launches')
      assert.equal(requestedUrl?.searchParams.get('count'), '7')
      assert.equal(requestedHeaders['X-API-Key'], undefined)
      assert.equal(results.length, 2)
      assert.equal(results[0]?.content, 'A curated summary\nAn excerpt from the page')
      assert.equal(results[0]?.publishedAt, '2026-09-01T00:00:00')
      assert.equal(results[0]?.sourceType, 'search-result')
      assert.equal(results[1]?.content, 'A news summary')
      // onNotice fires even with no limitations (same as other providers).
      assert.deepEqual(notices, [[]])
    } finally {
      globalThis.fetch = previous
    }
  })

  it('uses the keyed endpoint with X-API-Key when a key is configured', async () => {
    const previous = globalThis.fetch
    let requestedUrl: URL | undefined
    let requestedHeaders: Record<string, string> = {}
    globalThis.fetch = (async (input: any, init?: any) => {
      requestedUrl = new URL(String(input))
      requestedHeaders = init?.headers ?? {}
      return Response.json({ results: { web: [] } })
    }) as typeof fetch
    try {
      await searchWeb({ provider: 'youcom', apiKey: 'test-only' }, 'query')
      assert.equal(requestedUrl?.hostname, 'ydc-index.io')
      assert.equal(requestedUrl?.pathname, '/v1/search')
      assert.equal(requestedHeaders['X-API-Key'], 'test-only')
    } finally {
      globalThis.fetch = previous
    }
  })

  it('drops items without url or content and surfaces HTTP errors', async () => {
    const previous = globalThis.fetch
    globalThis.fetch = (async () =>
      Response.json(
        {
          results: {
            web: [
              { title: 'No url', description: 'orphan' },
              { url: 'https://example.com/empty', title: 'No text' },
            ],
          },
        },
        { status: 200 },
      )) as typeof fetch
    try {
      assert.deepEqual(await searchWeb({ provider: 'youcom' }, 'query'), [])
    } finally {
      globalThis.fetch = previous
    }

    globalThis.fetch = (async () =>
      new Response('Payment Required', { status: 402 })) as typeof fetch
    try {
      await assert.rejects(
        () => searchWeb({ provider: 'youcom' }, 'query'),
        /You.com search failed \(keyless\): HTTP 402/,
      )
    } finally {
      globalThis.fetch = previous
    }
  })
})

it('reports the news limitation when You.com returns only web results', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = async () =>
    Response.json({
      results: {
        web: [{ url: 'https://example.com/docs', description: 'Product documentation' }],
        news: [],
      },
    })
  try {
    const notices: string[][] = []
    const results = await searchWeb({ provider: 'youcom' }, 'Nuxt', {
      intent: 'news',
      onNotice: (value) => notices.push(value),
    })
    assert.equal(results.length, 1)
    assert.deepEqual(notices, [['news']])
  } finally {
    globalThis.fetch = previous
  }
})

describe('serply provider', () => {
  it('maps time, language and news to Google URL parameters and flags explicit dates', () => {
    const filters = buildSearchFilters('serply', {
      intent: 'news',
      timeRange: 'week',
      includeDomains: ['example.com'],
      lang: 'zh',
    })
    assert.deepEqual(filters.serply, { tbs: 'qdr:w', lr: 'lang_zh-CN', tbm: 'nws' })
    assert.deepEqual(filters.limitations, [])
    const dated = buildSearchFilters('serply', { startDate: '2024-01-01', endDate: '2024-02-01' })
    assert.deepEqual(dated.serply, {})
    assert.deepEqual(dated.limitations, ['time'])
  })

  it('sends the key header, a site clause for domains, and clamps num to the API cap', async () => {
    const previous = globalThis.fetch
    let requestedUrl: URL | undefined
    let requestedHeaders: Record<string, string> = {}
    globalThis.fetch = (async (input: any, init?: any) => {
      requestedUrl = new URL(String(input))
      requestedHeaders = init?.headers ?? {}
      return Response.json({
        results: Array.from({ length: 12 }, (_, index) => ({
          title: `Result ${index}`,
          link: `https://example.com/${index}`,
          description: `Snippet ${index}`,
          metadata: index === 0 ? { published_time: '2 days ago' } : {},
        })),
      })
    }) as typeof fetch
    try {
      const results = await searchWeb({ provider: 'serply', apiKey: 'test-only' }, 'nuxt', {
        includeDomains: ['nuxt.com', 'github.com'],
        maxResults: 11,
      })
      assert.equal(requestedUrl?.hostname, 'api.serply.io')
      assert.equal(requestedUrl?.pathname, '/v1/search')
      assert.equal(requestedUrl?.searchParams.get('q'), 'nuxt (site:nuxt.com OR site:github.com)')
      assert.equal(requestedUrl?.searchParams.get('num'), '10')
      assert.equal(requestedHeaders['X-Api-Key'], 'test-only')
      assert.equal(requestedHeaders['User-Agent'], 'deepfolio')
      assert.equal(results.length, 11)
      assert.deepEqual(results[0], {
        content: 'Snippet 0',
        sourceType: 'search-result',
        url: 'https://example.com/0',
        title: 'Result 0',
        publishedAt: '2 days ago',
      })
      assert.equal('publishedAt' in results[1]!, false)
    } finally {
      globalThis.fetch = previous
    }
  })

  it('requires a key, drops items without link or description, and surfaces API errors', async () => {
    await assert.rejects(() => searchWeb({ provider: 'serply' }, 'query'), /Serply API key not set/)

    const previous = globalThis.fetch
    globalThis.fetch = (async () =>
      Response.json({
        results: [
          { title: 'No link', description: 'orphan' },
          { link: 'https://example.com/empty', title: 'No text' },
        ],
      })) as typeof fetch
    try {
      assert.deepEqual(await searchWeb({ provider: 'serply', apiKey: 'k' }, 'query'), [])
    } finally {
      globalThis.fetch = previous
    }

    globalThis.fetch = (async () =>
      Response.json({ detail: 'Invalid API key' }, { status: 401 })) as typeof fetch
    try {
      await assert.rejects(
        () => searchWeb({ provider: 'serply', apiKey: 'k' }, 'query'),
        /Serply Error: Invalid API key/,
      )
    } finally {
      globalThis.fetch = previous
    }

    globalThis.fetch = (async () => new Response('Bad gateway', { status: 502 })) as typeof fetch
    try {
      await assert.rejects(
        () => searchWeb({ provider: 'serply', apiKey: 'k' }, 'query'),
        /Serply Error: HTTP 502/,
      )
    } finally {
      globalThis.fetch = previous
    }
  })
})

describe('keenable provider', () => {
  it('maps time, dates and a single domain natively and reports the rest', () => {
    const filters = buildSearchFilters('keenable', {
      intent: 'news',
      timeRange: 'week',
      includeDomains: ['example.com'],
      lang: 'en',
    })
    assert.deepEqual(filters.keenable, { published_after: '7d', site: 'example.com' })
    assert.deepEqual(filters.limitations, ['news', 'language'])

    const dated = buildSearchFilters('keenable', {
      startDate: '2024-01-01',
      endDate: '2024-02-29',
      includeDomains: ['a.example', 'b.example'],
    })
    // An inclusive end date stays on the requested calendar day.
    assert.deepEqual(dated.keenable, {
      published_after: '2024-01-01',
      published_before: '2024-02-29',
    })
    assert.deepEqual(dated.limitations, ['domains'])
    assert.deepEqual(buildSearchFilters('keenable', {}).limitations, [])
  })

  it('uses the keyless public endpoint with an app title and no API key', async () => {
    const previous = globalThis.fetch
    let requestedUrl: URL | undefined
    let requestInit: any
    globalThis.fetch = (async (input: any, init?: any) => {
      requestedUrl = new URL(String(input))
      requestInit = init
      // Shape returned live by POST /v1/search/public (checked 2026-11-15).
      return Response.json({
        query: 'AI product launches',
        mode: 'pro',
        results: [
          {
            title: 'Result one',
            url: 'https://example.com/one',
            description: '',
            snippet: 'An excerpt from the page',
            published_at: '2026-09-01T00:00:00Z',
            acquired_at: '2026-09-02T00:00:00Z',
          },
          { title: 'No url', url: '', snippet: 'orphan' },
          { title: 'No text', url: 'https://example.com/empty', snippet: '' },
          { url: 'https://example.com/two', description: 'Only a description' },
        ],
      })
    }) as typeof fetch
    try {
      const notices: string[][] = []
      const results = await searchWeb({ provider: 'keenable' }, 'AI product launches', {
        maxResults: 7,
        timeRange: 'month',
        onNotice: (value) => notices.push(value),
      })
      assert.equal(requestedUrl?.href, 'https://api.keenable.ai/v1/search/public')
      assert.equal(requestInit.method, 'POST')
      assert.equal(requestInit.headers['X-Keenable-Title'], 'deepfolio')
      assert.equal(requestInit.headers['X-API-Key'], undefined)
      assert.deepEqual(JSON.parse(requestInit.body), {
        query: 'AI product launches',
        max_results: 7,
        published_after: '1mo',
      })
      assert.deepEqual(results, [
        {
          content: 'An excerpt from the page',
          sourceType: 'search-result',
          url: 'https://example.com/one',
          title: 'Result one',
          publishedAt: '2026-09-01T00:00:00Z',
        },
        {
          content: 'Only a description',
          sourceType: 'search-result',
          url: 'https://example.com/two',
        },
      ])
      assert.deepEqual(notices, [[]])
    } finally {
      globalThis.fetch = previous
    }
  })

  it('uses the keyed endpoint with X-API-Key and surfaces HTTP errors with status', async () => {
    const previous = globalThis.fetch
    let requestedUrl: URL | undefined
    let requestHeaders: Record<string, string> = {}
    globalThis.fetch = (async (input: any, init?: any) => {
      requestedUrl = new URL(String(input))
      requestHeaders = init?.headers ?? {}
      return Response.json(
        { error: 'Authentication failed', message: 'Malformed API key' },
        { status: 401 },
      )
    }) as typeof fetch
    try {
      const error = await searchWeb({ provider: 'keenable', apiKey: 'test-only' }, 'query').then(
        () => assert.fail('expected an error'),
        (value: any) => value,
      )
      assert.equal(requestedUrl?.href, 'https://api.keenable.ai/v1/search')
      assert.equal(requestHeaders['X-API-Key'], 'test-only')
      assert.equal(requestHeaders['X-Keenable-Title'], undefined)
      assert.match(error.message, /Keenable search failed \(keyed\): HTTP 401: Malformed API key/)
      assert.equal(error.cause.status, 401)
    } finally {
      globalThis.fetch = previous
    }
  })

  it('reads a source page as markdown through the fetch endpoint', async () => {
    const previous = globalThis.fetch
    const requests: {
      url: URL
      headers: Record<string, string>
      method?: string
      body?: string
    }[] = []
    globalThis.fetch = (async (input: any, init?: any) => {
      requests.push({
        url: new URL(String(input)),
        headers: init?.headers ?? {},
        method: init?.method,
        body: init?.body,
      })
      return Response.json({
        results: [
          {
            url: 'https://example.com/final',
            title: 'Page',
            content: '# Page\n\nBody',
            truncated: false,
          },
        ],
      })
    }) as typeof fetch
    try {
      const keyless = createReadSource({ provider: 'keenable' })!
      const page = await keyless('https://example.com/a', {})
      assert.equal(
        requests[0]?.url.origin + requests[0]!.url.pathname,
        'https://api.keenable.ai/v1/fetch/public',
      )
      assert.equal(requests[0]?.url.search, '')
      assert.equal(requests[0]?.method, 'POST')
      assert.deepEqual(JSON.parse(requests[0]!.body!), { urls: ['https://example.com/a'] })
      assert.equal(requests[0]?.headers['X-Keenable-Title'], 'deepfolio')
      assert.deepEqual(page, {
        url: 'https://example.com/a',
        finalUrl: 'https://example.com/final',
        title: 'Page',
        content: '# Page\n\nBody',
        sourceType: 'page',
      })

      await createReadSource({ provider: 'keenable', apiKey: 'k' })!('https://example.com/b', {})
      assert.equal(requests[1]?.url.pathname, '/v1/fetch')
      assert.equal(requests[1]?.method, 'POST')
      assert.deepEqual(JSON.parse(requests[1]!.body!), { urls: ['https://example.com/b'] })
      assert.equal(requests[1]?.headers['X-API-Key'], 'k')
    } finally {
      globalThis.fetch = previous
    }

    globalThis.fetch = (async () => Response.json({ results: [{ content: '  ' }] })) as typeof fetch
    try {
      assert.equal(
        await createReadSource({ provider: 'keenable' })!('https://example.com', {}),
        undefined,
      )
    } finally {
      globalThis.fetch = previous
    }
  })
})

describe('exa provider', () => {
  const url = 'https://example.com/article'
  const config = {
    provider: 'exa',
    apiKey: ' test-key ',
    apiBase: 'https://ignored.example',
  } as const

  it('sends a highlights-only search and maps result content in priority order', async () => {
    const publishedDate = '2026-11-28T12:00:00.000Z'
    const notices: unknown[] = []
    const requests: unknown[] = []
    const results = await searchWeb(
      {
        ...config,
        fetch: async (input, init) => {
          assert.equal(input, 'https://api.exa.ai/search')
          assert.equal(init?.method, 'POST')
          assert.equal(new Headers(init?.headers).get('x-api-key'), 'test-key')
          requests.push(JSON.parse(String(init?.body)))
          return Response.json({
            results: [
              {
                url,
                title: 'Article',
                publishedDate,
                highlights: [' First ', ' ', 'Second'],
                text: 'Unused',
              },
              { url: 'https://example.org/post', highlights: [' '], text: ' Fallback ' },
              { url: 'https://example.org/empty', text: ' ' },
              { highlights: ['No URL'] },
            ],
          })
        },
      },
      'AI product launches',
      {
        intent: 'news',
        startDate: '2026-11-28',
        endDate: '2026-11-28',
        timeRange: 'week',
        includeDomains: ['example.com', 'example.org'],
        lang: 'ko',
        onNotice: (limitations) => notices.push(limitations),
      },
    )
    assert.deepEqual(requests, [
      {
        query: 'AI product launches',
        type: 'auto',
        numResults: 5,
        contents: { highlights: true },
        category: 'news',
        startPublishedDate: '2026-11-28T00:00:00.000Z',
        endPublishedDate: '2026-11-28T23:59:59.999Z',
        includeDomains: ['example.com', 'example.org'],
      },
    ])
    assert.deepEqual(notices, [['language']])
    assert.equal(results.length, 2)
    assert.deepEqual(results[0], {
      url,
      title: 'Article',
      publishedAt: publishedDate,
      content: 'First\nSecond',
      sourceType: 'search-result',
    })
    assert.equal(results[1]?.content, 'Fallback')
    assert.equal(results[1]?.sourceType, 'search-result')
  })

  it('maps each rolling window and keeps explicit one-sided dates', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-01T12:00:00Z') })
    for (const [timeRange, date] of [
      ['day', '2026-02-28'],
      ['week', '2026-02-22'],
      ['month', '2026-01-30'],
      ['year', '2025-03-01'],
    ] as const) {
      assert.deepEqual(buildSearchFilters('exa', { timeRange }).exa, {
        startPublishedDate: `${date}T12:00:00.000Z`,
      })
    }
    assert.deepEqual(buildSearchFilters('exa', { endDate: '2024-02-29', timeRange: 'year' }).exa, {
      endPublishedDate: '2024-02-29T23:59:59.999Z',
    })
    assert.deepEqual(buildSearchFilters('exa', { startDate: '2026-01-01' }).exa, {
      startPublishedDate: '2026-01-01T00:00:00.000Z',
    })
    assert.deepEqual(buildSearchFilters('exa', { intent: 'general', includeDomains: [] }).exa, {})
    assert.deepEqual(buildSearchFilters('exa', {}).limitations, [])
  })

  it('clamps the requested and returned result counts and rejects invalid dates before fetching', async () => {
    const counts: number[] = []
    const searchConfig = {
      ...config,
      fetch: async (_input: unknown, init?: RequestInit) => {
        counts.push(JSON.parse(String(init?.body)).numResults)
        return Response.json({
          results: Array.from({ length: 110 }, () => ({ url, text: 'Result' })),
        })
      },
    }
    for (const [maxResults, count] of [
      [0, 1],
      [120, 100],
      [6.9, 6],
      [NaN, 5],
    ]) {
      assert.equal((await searchWeb(searchConfig, 'query', { maxResults })).length, count)
    }
    await assert.rejects(
      searchWeb(searchConfig, 'query', { startDate: '2026-02-30' }),
      /Invalid calendar date/,
    )
    await assert.rejects(
      searchWeb(searchConfig, 'query', { startDate: '2026-03-02', endDate: '2026-03-01' }),
      /must not be after/,
    )
    assert.deepEqual(counts, [1, 100, 6, 5])
  })

  it('reads compact text on demand and skips page errors and empty text', async () => {
    const finalUrl = 'https://example.com/final'
    const page = { url: finalUrl, title: 'Page', text: '# Page\n\nBody' }
    const signal = new AbortController().signal
    let payload: unknown = { results: [page], statuses: [{ status: 'success' }] }
    const read = createWebSearch({
      ...config,
      fetch: async (input, init) => {
        assert.equal(input, 'https://api.exa.ai/contents')
        assert.equal(init?.method, 'POST')
        assert.equal(new Headers(init?.headers).get('x-api-key'), 'test-key')
        assert.equal(init?.signal, signal)
        assert.deepEqual(JSON.parse(String(init?.body)), {
          urls: [url],
          text: { verbosity: 'compact' },
          livecrawlTimeout: 15_000,
        })
        return Response.json(payload)
      },
    }).readSource!
    assert.deepEqual(await read(url, { signal }), {
      url,
      finalUrl,
      title: 'Page',
      content: page.text,
      sourceType: 'page',
    })
    payload = { results: [page], statuses: [{ status: 'error', error: { httpStatusCode: 403 } }] }
    assert.equal(await read(url, { signal }), undefined)
    payload = { results: [{ text: ' ' }] }
    assert.equal(await read(url, { signal }), undefined)
  })

  it('preserves HTTP error detail and cancels both requests', async (t) => {
    const fetchError = async () => Response.json({ error: 'Invalid API key' }, { status: 401 })
    await assert.rejects(searchWeb({ ...config, fetch: fetchError }, 'query'), {
      message: /HTTP 401: Invalid API key/,
      status: 401,
    })
    const readError = createReadSource({
      ...config,
      fetch: async () => new Response('upstream unavailable', { status: 503 }),
    })!
    await assert.rejects(readError(url, {}), { message: /HTTP 503$/, status: 503 })

    const pending = t.mock.fn(() => new Promise<Response>(() => {}))
    const controller = new AbortController()
    const controllerOptions = { signal: controller.signal }
    const pendingConfig = { ...config, fetch: pending }
    const search = searchWeb(pendingConfig, 'query', controllerOptions)
    const read = createReadSource(pendingConfig)!(url, controllerOptions)
    controller.abort()
    await assert.rejects(search, { name: 'AbortError' })
    await assert.rejects(read, { name: 'AbortError' })
    await assert.rejects(searchWeb(pendingConfig, 'query', controllerOptions), {
      name: 'AbortError',
    })
    assert.equal(pending.mock.callCount(), 2)
  })
})
