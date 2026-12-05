import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { RuntimeConfig } from 'nuxt/schema'
import project from '../public/version.json' with { type: 'json' }
import { searchWeb } from '../lib/core/web-search.ts'
import { createServerWebSearch } from '../server/utils/server-runtime.ts'
import {
  createWebRouterWebSearch,
  WEBROUTER_DEFAULT_MCP_URL,
} from '../server/utils/webrouter-search.ts'

type RpcRequest = { id?: number; method: string; params?: any }
function fixture(
  toolResponse: (request: RpcRequest) => unknown,
  endpoint = WEBROUTER_DEFAULT_MCP_URL,
) {
  const requests: { rpc: RpcRequest; headers: Headers }[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    assert.equal(String(input), endpoint)
    assert.equal(init?.redirect, 'error')
    if (init?.method === 'GET') return new Response('', { status: 405 })
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    const rpc = JSON.parse(String(init?.body)) as RpcRequest
    const headers = new Headers(init?.headers)
    requests.push({ rpc, headers })
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result =
      rpc.method === 'initialize'
        ? {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : toolResponse(rpc)
    if (result instanceof Response) return result
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result })
  }
  return { fetch, requests }
}
const toolResult = (data: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
})
const result = {
  url: 'https://example.com/article',
  title: 'Article',
  content: 'A short snippet',
}

it('loads the server provider keyless on the default endpoint, maps results and reads pages', async () => {
  const mock = fixture((request) =>
    request.params.name === 'extract'
      ? toolResult({
          provider: 'nimble',
          documents: [{ ...result, content: '# Article\n\nFull page' }],
          handle: 'extract-1',
        })
      : toolResult({
          provider: 'nimble',
          results: [result, { url: 'https://example.org', title: 'Empty', content: ' ' }],
          handle: 'search-1',
        }),
  )
  const previous = globalThis.fetch
  globalThis.fetch = mock.fetch
  try {
    const search = createServerWebSearch({
      public: { webSearchProvider: 'webrouter' },
    } as RuntimeConfig)
    assert.equal(search.provider, 'webrouter')
    assert.deepEqual(await search('official source', { maxResults: 3 }), [
      {
        url: result.url,
        title: 'Article',
        content: 'A short snippet',
        sourceType: 'search-result',
      },
    ])
    assert.deepEqual(await search.readSource!(result.url, {}), {
      url: result.url,
      finalUrl: result.url,
      title: 'Article',
      content: '# Article\n\nFull page',
      sourceType: 'page',
    })
    await search.close?.()
    const calls = mock.requests.filter(({ rpc }) => rpc.method === 'tools/call')
    assert.deepEqual(
      calls.map(({ rpc }) => rpc.params),
      [
        {
          name: 'search',
          arguments: {
            query: 'official source',
            max_results: 3,
            search_depth: 'lite',
            data_apis: false,
          },
        },
        {
          name: 'extract',
          arguments: { urls: [result.url], format: 'markdown', data_apis: false },
        },
      ],
    )
    assert.ok(mock.requests.every(({ headers }) => !headers.has('Authorization')))
    assert.ok(
      mock.requests.every(
        ({ headers }) => headers.get('User-Agent') === `deepfolio/${project.version}`,
      ),
    )
    assert.equal(mock.requests.filter(({ rpc }) => rpc.method === 'initialize').length, 1)
  } finally {
    globalThis.fetch = previous
  }
})

it('uses the configured endpoint and sends the configured token as a bearer header', async () => {
  const endpoint = 'http://webrouter:8000/mcp'
  const mock = fixture(() => toolResult({ results: [result] }), endpoint)
  const search = createWebRouterWebSearch({
    apiBase: ` ${endpoint} `,
    apiKey: ' server-token ',
    fetch: mock.fetch,
  })
  assert.equal((await search('query', {})).length, 1)
  assert.ok(
    mock.requests.every(({ headers }) => headers.get('Authorization') === 'Bearer server-token'),
  )
})

it('reports unsupported filters and caps results locally without sending extra arguments', async () => {
  const mock = fixture(() =>
    toolResult({ results: [result, { ...result, url: 'https://example.org/other' }] }),
  )
  let notices: unknown
  const results = await createWebRouterWebSearch({ fetch: mock.fetch })('news', {
    intent: 'news',
    timeRange: 'week',
    includeDomains: ['example.com'],
    lang: 'en',
    maxResults: 1,
    onNotice: (value) => {
      notices = value
    },
  })
  assert.deepEqual(notices, ['news', 'time', 'domains', 'language'])
  assert.equal(results.length, 1)
  const args = mock.requests.find(({ rpc }) => rpc.method === 'tools/call')!.rpc.params.arguments
  assert.deepEqual(Object.keys(args).sort(), ['data_apis', 'max_results', 'query', 'search_depth'])
})

it('supports text-only success and surfaces tool, payload and HTTP errors', async () => {
  const cases: [unknown, RegExp | undefined][] = [
    [{ content: [{ type: 'text', text: JSON.stringify({ results: [] }) }] }, undefined],
    [toolResult({ results: [{ title: 'no url' }] }), /url/],
    [{ content: [{ type: 'text', text: 'broken JSON' }] }, /JSON/],
    [{ content: [{ type: 'text', text: 'no backend' }], isError: true }, /tool error: no backend/],
    [new Response('Unauthorized', { status: 401 }), /401/],
  ]
  for (const [response, error] of cases) {
    const mock = fixture(() => response)
    const run = () => createWebRouterWebSearch({ fetch: mock.fetch })('query', {})
    if (error) await assert.rejects(run, error)
    else assert.deepEqual(await run(), [])
  }
})

it('returns no page when extract has no content and refuses calls after close', async () => {
  const mock = fixture(() => toolResult({ documents: [{ url: result.url, content: '' }] }))
  const search = createWebRouterWebSearch({ fetch: mock.fetch })
  assert.equal(await search.readSource!(result.url, {}), undefined)
  await search.close?.()
  await assert.rejects(() => search('query', {}), /closed/)
})

it('requires Server Mode outside the server runtime', async () => {
  await assert.rejects(
    () => searchWeb({ provider: 'webrouter' }, 'query'),
    /WebRouter requires Server Mode/,
  )
})
