import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { testAiConnection, testSearchConnection } from '../app/utils/provider-connection-test.ts'
import type { ConfigWebSearch } from '../shared/types/config.ts'

const signal = new AbortController().signal

function mockRequest(respond: () => Response | Promise<Response>) {
  const calls: { url: URL; options?: RequestInit }[] = []
  const request: typeof fetch = async (input, options) => {
    calls.push({ url: new URL(String(input)), options })
    return respond()
  }
  return { request, calls }
}

describe('AI connection test', () => {
  it('uses model discovery with the configured base and no generation request', async () => {
    const { request, calls } = mockRequest(() => Response.json({ data: [{ id: 'listed-model' }] }))
    const result = await testAiConnection(
      {
        provider: 'siliconflow',
        model: '',
        apiBase: 'https://models.example/v1/',
        apiKey: ' key ',
      },
      signal,
      request,
    )
    assert.ok(result.ok)
    assert.deepEqual(
      result.value.map((model) => model.id),
      ['listed-model'],
    )
    assert.equal(calls.length, 1)
    const { url, options } = calls[0]!
    assert.equal(url.href, 'https://models.example/v1/models?sub_type=chat')
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer key')
    assert.equal(options?.body, undefined)
  })

  it('allows a local keyless provider and handles missing credentials and invalid base locally', async () => {
    const { request, calls } = mockRequest(() => Response.json({ models: [] }))
    for (const [ai, code] of [
      [{ provider: 'openai-compatible', model: 'manual' }, 'missingFields'],
      [{ provider: 'ollama', model: 'manual', apiBase: 'file:///tmp' }, 'invalidBase'],
    ] as const) {
      assert.deepEqual(await testAiConnection(ai, signal, request), {
        ok: false,
        code,
        status: undefined,
      })
    }
    assert.equal(calls.length, 0)
    assert.deepEqual(await testAiConnection({ provider: 'ollama', model: '' }, signal, request), {
      ok: true,
      value: [],
    })
    assert.equal(calls[0]?.url.href, 'http://localhost:11434/v1/models')
    assert.equal(new Headers(calls[0]?.options?.headers).has('authorization'), false)
  })
})

describe('search connection test', () => {
  const scenarios: {
    config: ConfigWebSearch
    url: string
    auth?: [name: string, value: string]
    body?: Record<string, unknown>
    response?: unknown
  }[] = [
    {
      config: { provider: 'tavily', apiKey: 'key', tavilyAdvancedSearch: true },
      url: 'https://api.tavily.com/search',
      auth: ['authorization', 'Bearer key'],
      body: { max_results: 1, search_depth: 'basic' },
    },
    {
      config: { provider: 'firecrawl', apiKey: 'key' },
      url: 'https://api.firecrawl.dev/v2/search',
      auth: ['authorization', 'Bearer key'],
      body: { limit: 1 },
      response: { success: true, data: { web: [] } },
    },
    {
      config: { provider: 'crw', apiBase: 'https://search.example/custom/' },
      url: 'https://search.example/custom/v2/search',
      body: { limit: 1 },
      response: { success: true, data: { web: [] } },
    },
    {
      config: { provider: 'google-pse', apiKey: 'key', googlePseId: 'pse' },
      url: 'https://www.googleapis.com/customsearch/v1?key=key&cx=pse&q=example.com&num=1',
      response: { kind: 'customsearch#search' },
    },
    {
      config: { provider: 'youcom', apiKey: 'key' },
      url: 'https://ydc-index.io/v1/search?query=example.com&count=1',
      auth: ['x-api-key', 'key'],
      response: { results: { web: [] } },
    },
    {
      config: { provider: 'youcom' },
      url: 'https://api.you.com/v1/agents/search?query=example.com&count=1',
      response: { results: { web: [] } },
    },
    {
      config: { provider: 'serply', apiKey: 'key' },
      url: 'https://api.serply.io/v1/search?q=example.com&num=1',
      auth: ['x-api-key', 'key'],
    },
    {
      config: { provider: 'keenable', apiKey: 'key' },
      url: 'https://api.keenable.ai/v1/search',
      auth: ['x-api-key', 'key'],
      body: { max_results: 1 },
    },
    {
      config: { provider: 'keenable' },
      url: 'https://api.keenable.ai/v1/search/public',
      auth: ['x-keenable-title', 'deepfolio'],
      body: { max_results: 1 },
    },
    {
      config: { provider: 'exa', apiKey: 'key' },
      url: 'https://api.exa.ai/search',
      auth: ['x-api-key', 'key'],
      body: { numResults: 1 },
    },
  ]
  for (const { config, url, auth, body, response } of scenarios) {
    it(`sends one minimal probe for ${config.provider}${config.apiKey ? ' with a key' : ''}`, async () => {
      const { request, calls } = mockRequest(() => Response.json(response ?? { results: [] }))
      assert.deepEqual(await testSearchConnection(config, signal, request), {
        ok: true,
        value: true,
      })
      assert.equal(calls.length, 1)
      const call = calls[0]!
      assert.equal(call.url.href, url)
      const headers = new Headers(call.options?.headers)
      if (auth) assert.equal(headers.get(auth[0]), auth[1])
      else assert.ok(!headers.has('authorization') && !headers.has('x-api-key'))
      assert.equal(call.options?.method ?? 'GET', body ? 'POST' : 'GET')
      assert.deepEqual(
        call.options?.body ? JSON.parse(String(call.options.body)) : undefined,
        body ? { query: 'example.com', ...body } : undefined,
      )
    })
  }

  it('does not fetch when the provider is server-only or the draft is missing required fields', async () => {
    const { request, calls } = mockRequest(() => Response.json({}))
    for (const [config, code] of [
      [{ provider: 'parallel' }, 'unsupported'],
      [{ provider: 'google-pse', apiKey: 'key', googlePseId: ' ' }, 'missingFields'],
      [{ provider: 'crw', apiBase: '//not-absolute.example' }, 'invalidBase'],
    ] as const) {
      assert.deepEqual(await testSearchConnection(config, signal, request), {
        ok: false,
        code,
        status: undefined,
      })
    }
    assert.equal(calls.length, 0)
  })
})

describe('probe results', () => {
  const ai = { provider: 'ollama', model: '' } as const
  for (const [status, code] of [
    [401, 'unauthorized'],
    [402, 'paymentRequired'],
    [403, 'forbidden'],
    [429, 'rateLimited'],
    [502, 'httpError'],
  ] as const) {
    it(`classifies HTTP ${status} without retrying or returning the raw body`, async () => {
      const { request, calls } = mockRequest(() => new Response('raw error details', { status }))
      assert.deepEqual(await testAiConnection(ai, signal, request), { ok: false, code, status })
      assert.equal(calls.length, 1)
    })
  }

  it('distinguishes an unreadable success response from network or CORS failure', async () => {
    const { request: invalid } = mockRequest(() => new Response('<html></html>'))
    const { request: offline } = mockRequest(() => {
      throw new TypeError('Failed to fetch')
    })
    const badResponse = await testAiConnection(ai, signal, invalid)
    const badNetwork = await testAiConnection(ai, signal, offline)
    assert.ok(!badResponse.ok && !badNetwork.ok)
    assert.equal(badResponse.code, 'invalidResponse')
    assert.equal(badNetwork.code, 'networkOrCors')
  })

  for (const [name, code] of [
    ['AbortError', 'cancelled'],
    ['TimeoutError', 'timeout'],
  ] as const) {
    it(`settles an in-flight request on ${code}, even if the transport does not settle`, async () => {
      const controller = new AbortController()
      const { request, calls } = mockRequest(() => new Promise(() => {}))
      const result = testAiConnection(ai, controller.signal, request)
      assert.equal(calls[0]?.options?.signal, controller.signal)
      controller.abort(new DOMException('Stopped', name))
      assert.deepEqual(await result, { ok: false, code, status: undefined })
    })
  }
})
