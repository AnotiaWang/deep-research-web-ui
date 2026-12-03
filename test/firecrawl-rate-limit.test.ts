import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import type { RuntimeConfig } from 'nuxt/schema'
import {
  createRequestLimiter,
  getRateLimitDelayMs,
  isRateLimitError,
  normalizeConcurrencyLimit,
} from '../lib/core/rate-limit.ts'
import { createSourceReader } from '../lib/core/read-source.ts'
import { createWebSearch } from '../lib/core/web-search.ts'

// Nitro supplies this global when loading the route in production.
const globals = globalThis as any
const previousHandler = globals.defineEventHandler
globals.defineEventHandler = (handler: unknown) => handler
const { createServerWebSearch } = await import('../server/api/research.post.ts')
if (previousHandler === undefined) delete globals.defineEventHandler
else globals.defineEventHandler = previousHandler

async function withServer(
  handler: Parameters<typeof createServer>[0],
  fn: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const { port } = server.address() as { port: number }
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
}

describe('rate-limit utilities', () => {
  it('normalizes user and environment concurrency limits safely', () => {
    assert.equal(normalizeConcurrencyLimit(1), 1)
    assert.equal(normalizeConcurrencyLimit('1'), 1)
    assert.equal(normalizeConcurrencyLimit(' 4 '), 4)
    assert.equal(normalizeConcurrencyLimit(3.9), 3)
    assert.equal(normalizeConcurrencyLimit(0), 2)
    assert.equal(normalizeConcurrencyLimit(-2), 2)
    assert.equal(normalizeConcurrencyLimit(''), 2)
    assert.equal(normalizeConcurrencyLimit('abc'), 2)
    assert.equal(normalizeConcurrencyLimit(undefined), 2)
    assert.equal(normalizeConcurrencyLimit(undefined, 5), 5)
  })

  it('detects HTTP 429 errors across SDK, axios and cause chains', () => {
    assert.equal(isRateLimitError({ status: 429 }), true)
    assert.equal(isRateLimitError({ response: { status: 429 } }), true)
    assert.equal(isRateLimitError(new Error('wrapped', { cause: { statusCode: 429 } })), true)
    assert.equal(isRateLimitError({ status: 401 }), false)
    assert.equal(isRateLimitError({ status: 500 }), false)
    assert.equal(isRateLimitError(new Error('network error')), false)
  })

  it('parses retry hints from Firecrawl errors, headers and falls back to exponential backoff', () => {
    const now = () => 100_000
    assert.equal(
      getRateLimitDelayMs(
        { status: 429, message: 'Rate limit exceeded. Please retry after 12s' },
        0,
        { now },
      ),
      12_000,
    )
    assert.equal(
      getRateLimitDelayMs({ status: 429, message: 'Too many requests, try again in 250ms' }, 0, {
        now,
      }),
      250,
    )
    assert.equal(
      getRateLimitDelayMs({ status: 429, details: { retryAfterSeconds: 7 } }, 0, { now }),
      7_000,
    )
    assert.equal(
      getRateLimitDelayMs({ response: { status: 429, headers: { 'retry-after': '5' } } }, 0, {
        now,
      }),
      5_000,
    )
    assert.equal(
      getRateLimitDelayMs(
        {
          response: {
            status: 429,
            headers: { 'retry-after': new Date(now() + 90_000).toUTCString() },
          },
          details: { retryAfterSeconds: 1 },
        },
        0,
        { now },
      ),
      90_000,
    )
    assert.equal(
      getRateLimitDelayMs({ status: 429, message: 'Rate limit exceeded' }, 2, {
        baseDelayMs: 500,
        now,
      }),
      2_000,
    )
    assert.equal(
      getRateLimitDelayMs({ status: 429, details: { retryAfterSeconds: 999 } }, 0, {
        maxDelayMs: 10_000,
        now,
      }),
      10_000,
    )
  })
})

describe('createRequestLimiter', () => {
  it('shares the 429 cooldown across queued requests and retries after backoff', async () => {
    let clock = 0
    const sleeps: number[] = []
    const startedAt: number[] = []
    let firstAttempt = true

    const limiter = createRequestLimiter({
      concurrency: 1,
      retryOnRateLimit: true,
      maxRetries: 2,
      baseDelayMs: 100,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
    })

    const [a, b] = await Promise.all([
      limiter.run(async () => {
        startedAt.push(clock)
        if (firstAttempt) {
          firstAttempt = false
          throw Object.assign(new Error('Rate limit exceeded. Retry after 250ms'), { status: 429 })
        }
        return 'first'
      }),
      limiter.run(async () => {
        startedAt.push(clock)
        return 'second'
      }),
    ])

    assert.equal(a, 'first')
    assert.equal(b, 'second')
    assert.deepEqual(sleeps, [250])
    // Second queued task waited for the 250ms cooldown before starting.
    assert.deepEqual(startedAt, [0, 250, 250])
  })

  it('aborts queued and cooling-down tasks immediately without invoking fn', async () => {
    const controller = new AbortController()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let secondCalled = false
    const limiter = createRequestLimiter({ concurrency: 1, retryOnRateLimit: true })

    const first = limiter.run(async () => {
      await firstGate
      return 'ok'
    })
    const second = limiter.run(async () => {
      secondCalled = true
      return 'never'
    }, controller.signal)

    controller.abort()
    await assert.rejects(() => second, { name: 'AbortError' })
    releaseFirst()
    assert.equal(await first, 'ok')
    assert.equal(secondCalled, false)
  })

  it('does not retry non-429 errors and surfaces 429 once retries are exhausted', async () => {
    const limiter = createRequestLimiter({
      concurrency: 1,
      retryOnRateLimit: true,
      maxRetries: 1,
      baseDelayMs: 1,
      sleep: async () => {},
    })

    let authCalls = 0
    await assert.rejects(
      () =>
        limiter.run(async () => {
          authCalls++
          throw Object.assign(new Error('Unauthorized'), { status: 401 })
        }),
      /Unauthorized/,
    )
    assert.equal(authCalls, 1)

    let rateLimitCalls = 0
    await assert.rejects(
      () =>
        limiter.run(async () => {
          rateLimitCalls++
          throw Object.assign(new Error('Rate limit exceeded'), { status: 429 })
        }),
      /Rate limit exceeded/,
    )
    assert.equal(rateLimitCalls, 2)
  })
})

describe('self-hosted Firecrawl concurrency and rate-limit enforcement', () => {
  for (const endpoint of ['search', 'scrape'] as const) {
    it(
      `cancels an in-flight ${endpoint} before starting the next request`,
      { timeout: 5_000 },
      async () => {
        let firstRequestStarted!: () => void
        const started = new Promise<void>((resolve) => {
          firstRequestStarted = resolve
        })
        let firstConnectionClosed = false
        let requests = 0
        const controller = new AbortController()

        await withServer(
          async (req, res) => {
            for await (const _chunk of req) {
              // Drain the request body.
            }
            if (++requests === 1) {
              assert.equal(req.url, `/v2/${endpoint}`)
              res.once('close', () => {
                firstConnectionClosed = true
              })
              firstRequestStarted()
              return
            }
            assert.equal(firstConnectionClosed, true)
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ success: true, data: { web: [] } }))
          },
          async (apiBase) => {
            const search = createWebSearch({ provider: 'firecrawl', apiBase, concurrencyLimit: 1 })
            const first =
              endpoint === 'search'
                ? search('first query', { signal: controller.signal })
                : search.readSource!('https://example.com/source', { signal: controller.signal })
            const rejected = assert.rejects(first, { name: 'AbortError' })
            await started
            const second = search('next query', {})
            controller.abort()
            await rejected
            assert.deepEqual(await second, [])
            assert.equal(requests, 2)
          },
        )
      },
    )
  }

  it(
    'honors a Retry-After header from the real Firecrawl HTTP response',
    { timeout: 8_000 },
    async () => {
      const startedAt: number[] = []
      await withServer(
        async (req, res) => {
          for await (const _chunk of req) {
            // Drain the request body.
          }
          startedAt.push(performance.now())
          res.setHeader('Content-Type', 'application/json')
          if (startedAt.length === 1) {
            res.writeHead(429, { 'Retry-After': '2' })
            res.end(JSON.stringify({ success: false, error: 'Rate limit exceeded' }))
            return
          }
          res.end(JSON.stringify({ success: true, data: { web: [] } }))
        },
        async (apiBase) => {
          const search = createWebSearch({ provider: 'firecrawl', apiBase, concurrencyLimit: 1 })
          assert.deepEqual(await search('query', {}), [])
          assert.equal(startedAt.length, 2)
          assert.ok(
            startedAt[1]! - startedAt[0]! >= 1_950,
            'retried before the Retry-After deadline',
          )
        },
      )
    },
  )

  it('enforces concurrencyLimit across search and readSource and retries HTTP 429', async () => {
    let inFlight = 0
    let peakInFlight = 0
    let search429s = 1
    let scrape429s = 1
    let totalRequests = 0

    await withServer(
      async (req, res) => {
        totalRequests++
        inFlight++
        peakInFlight = Math.max(peakInFlight, inFlight)
        // Consume body before delaying so axios never sees an abrupt socket state.
        for await (const _chunk of req) {
          // drain
        }
        await new Promise((resolve) => setTimeout(resolve, 15))
        inFlight--

        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/v2/search') {
          if (search429s > 0) {
            search429s--
            res.statusCode = 429
            res.end(
              JSON.stringify({
                success: false,
                error: 'Rate limit exceeded. Please retry after 20ms',
              }),
            )
            return
          }
          res.end(
            JSON.stringify({
              success: true,
              data: {
                web: [
                  {
                    url: 'https://example.com/a',
                    title: 'Result',
                    markdown: 'Self-hosted Firecrawl search content',
                  },
                ],
              },
            }),
          )
          return
        }

        if (req.url === '/v2/scrape') {
          if (scrape429s > 0) {
            scrape429s--
            res.statusCode = 429
            res.end(
              JSON.stringify({
                success: false,
                error: 'Rate limit exceeded. Please retry after 20ms',
              }),
            )
            return
          }
          res.end(
            JSON.stringify({
              success: true,
              data: {
                markdown: 'Scraped markdown body',
                metadata: { title: 'Page', sourceURL: 'https://example.com/page' },
              },
            }),
          )
          return
        }

        res.statusCode = 404
        res.end(JSON.stringify({ success: false, error: 'Not found' }))
      },
      async (apiBase) => {
        const search = createWebSearch({
          provider: 'firecrawl',
          apiKey: 'self-hosted-key',
          apiBase,
          concurrencyLimit: 1,
        })
        assert.ok(search.readSource)

        const [s1, s2, p1, p2] = await Promise.all([
          search('query one', {}),
          search('query two', {}),
          search.readSource!('https://example.com/1', {}),
          search.readSource!('https://example.com/2', {}),
        ])

        assert.equal(peakInFlight, 1)
        assert.equal(totalRequests, 6) // 2 searches + 2 scrapes + 2 retried 429s
        assert.equal(s1[0]?.content, 'Self-hosted Firecrawl search content')
        assert.equal(s2[0]?.content, 'Self-hosted Firecrawl search content')
        assert.equal(p1?.content, 'Scraped markdown body')
        assert.equal(p2?.content, 'Scraped markdown body')
      },
    )
  })

  it('shares the server-mode concurrency limit and 429 backoff across requests for self-hosted Firecrawl', async () => {
    let inFlight = 0
    let peakInFlight = 0
    let remaining429s = 1

    await withServer(
      async (req, res) => {
        inFlight++
        peakInFlight = Math.max(peakInFlight, inFlight)
        for await (const _chunk of req) {
          // drain
        }
        await new Promise((resolve) => setTimeout(resolve, 15))
        inFlight--

        res.setHeader('Content-Type', 'application/json')
        if (remaining429s > 0) {
          remaining429s--
          res.statusCode = 429
          res.end(
            JSON.stringify({
              success: false,
              error: 'Rate limit exceeded. Please retry after 20ms',
            }),
          )
          return
        }
        if (req.url === '/v2/scrape') {
          res.end(
            JSON.stringify({
              success: true,
              data: {
                markdown: 'Server scrape body',
                metadata: { title: 'Server page', sourceURL: 'https://example.com/s' },
              },
            }),
          )
          return
        }
        res.end(
          JSON.stringify({
            success: true,
            data: {
              web: [{ url: 'https://example.com/s', title: 'S', markdown: 'Server search body' }],
            },
          }),
        )
      },
      async (apiBase) => {
        const runtimeConfig = {
          public: {
            webSearchProvider: 'firecrawl',
            webSearchConcurrencyLimit: 1,
          },
          webSearchApiKey: 'self-hosted-key',
          webSearchApiBase: apiBase,
        } as unknown as RuntimeConfig

        // Two separate server handlers simulating concurrent /api/research requests.
        const first = createServerWebSearch(runtimeConfig)
        const second = createServerWebSearch(runtimeConfig)

        const [r1, r2, p1] = await Promise.all([
          first('query 1', {}),
          second('query 2', {}),
          second.readSource!('https://example.com/s', {}),
        ])

        assert.equal(peakInFlight, 1)
        assert.equal(r1[0]?.content, 'Server search body')
        assert.equal(r2[0]?.content, 'Server search body')
        assert.equal(p1?.content, 'Server scrape body')
      },
    )
  })

  it('respects an explicit concurrency cap in createSourceReader', async () => {
    let active = 0
    let peak = 0
    const reader = createSourceReader(
      async (url) => {
        active++
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active--
        return { url, content: 'Page content' }
      },
      undefined,
      { concurrency: 1 },
    )

    const pages = await Promise.all([
      reader.read({ url: 'https://example.com/a' }),
      reader.read({ url: 'https://example.com/b' }),
    ])
    assert.equal(peak, 1)
    assert.equal(pages.filter(Boolean).length, 2)
  })
})
