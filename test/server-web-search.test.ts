import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { RuntimeConfig } from 'nuxt/schema'

import { createServerWebSearch } from '../server/utils/server-runtime.ts'
import { getApiKeyPool } from '../server/utils/api-key-pool.ts'

function config(apiKey?: string, provider = 'youcom') {
  return {
    public: { webSearchProvider: provider },
    webSearchApiKey: apiKey,
  } as RuntimeConfig
}

it('uses keyless You.com search without creating a key pool when no key is configured', async () => {
  const previous = globalThis.fetch
  const requests: URL[] = []
  globalThis.fetch = async (input, init) => {
    requests.push(new URL(String(input)))
    assert.equal(new Headers(init?.headers).has('X-API-Key'), false)
    return Response.json({
      results: { web: [{ url: 'https://example.com', description: 'Result' }] },
    })
  }
  try {
    for (const key of [undefined, '', '   ']) {
      const results = await createServerWebSearch(config(key))('Nuxt', {})
      assert.equal(results[0]?.content, 'Result')
    }
    assert.equal(requests.length, 3)
    assert.ok(
      requests.every(
        (url) => url.origin === 'https://api.you.com' && url.pathname === '/v1/agents/search',
      ),
    )
  } finally {
    globalThis.fetch = previous
  }
})

it('rotates configured You.com keys and does not silently switch to keyless when all are disabled', async () => {
  const previous = globalThis.fetch
  const previousCwd = process.cwd()
  const cacheRoot = mkdtempSync(path.join(tmpdir(), 'youcom-keypool-test-'))
  const keys: (string | null)[] = []
  let fail = false
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'ydc-index.io')
    keys.push(new Headers(init?.headers).get('X-API-Key'))
    return fail ? new Response('', { status: 401 }) : Response.json({ results: { web: [] } })
  }
  process.chdir(cacheRoot)
  try {
    const search = createServerWebSearch(config('test-key-one, test-key-two'))
    await search('Nuxt', {})
    await search('Nuxt', {})
    assert.deepEqual(keys, ['test-key-one', 'test-key-two'])
    fail = true
    for (let index = 0; index < 10; index++) {
      await assert.rejects(() => search('Nuxt', {}), /HTTP 401/)
    }
    const requestCount = keys.length
    await assert.rejects(() => search('Nuxt', {}), /No active You.com API keys available/)
    assert.equal(keys.length, requestCount)
  } finally {
    globalThis.fetch = previous
    process.chdir(previousCwd)
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})

it('rotates configured Serply keys and stops once every key is disabled', async () => {
  const previous = globalThis.fetch
  const previousCwd = process.cwd()
  const cacheRoot = mkdtempSync(path.join(tmpdir(), 'serply-keypool-test-'))
  const keys: (string | null)[] = []
  let fail = false
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).hostname, 'api.serply.io')
    keys.push(new Headers(init?.headers).get('X-Api-Key'))
    return fail
      ? Response.json({ detail: 'Invalid API key' }, { status: 401 })
      : Response.json({ results: [] })
  }
  process.chdir(cacheRoot)
  try {
    const search = createServerWebSearch(config('test-key-one, test-key-two', 'serply'))
    await search('Nuxt', {})
    await search('Nuxt', {})
    assert.deepEqual(keys, ['test-key-one', 'test-key-two'])
    fail = true
    for (let index = 0; index < 10; index++) {
      await assert.rejects(() => search('Nuxt', {}), /Invalid API key/)
    }
    const requestCount = keys.length
    await assert.rejects(() => search('Nuxt', {}), /No active Serply API keys available/)
    assert.equal(keys.length, requestCount)
  } finally {
    globalThis.fetch = previous
    process.chdir(previousCwd)
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})

it('uses keyless Keenable search and source reading without a key pool when no key is configured', async () => {
  const previous = globalThis.fetch
  const requests: { url: URL; headers: Headers }[] = []
  globalThis.fetch = async (input, init) => {
    requests.push({ url: new URL(String(input)), headers: new Headers(init?.headers) })
    return requests.at(-1)!.url.pathname.startsWith('/v1/fetch')
      ? Response.json({ results: [{ url: 'https://8.8.8.8/', content: 'Page body' }] })
      : Response.json({ results: [{ url: 'https://example.com', snippet: 'Result' }] })
  }
  try {
    for (const key of [undefined, '', '   ']) {
      const search = createServerWebSearch(config(key, 'keenable'))
      const results = await search('Nuxt', {})
      assert.equal(results[0]?.content, 'Result')
      const page = await search.readSource!('https://8.8.8.8/', {})
      assert.equal(page?.content, 'Page body')
    }
    assert.equal(requests.length, 6)
    assert.ok(
      requests.every(
        ({ url, headers }) =>
          url.origin === 'https://api.keenable.ai' &&
          url.pathname.endsWith('/public') &&
          !headers.has('X-API-Key') &&
          headers.get('X-Keenable-Title') === 'deepfolio',
      ),
    )
  } finally {
    globalThis.fetch = previous
  }
})

it('blocks non-public read targets before calling the provider and rejects non-public final URLs', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ results: [{ url: 'https://192.168.1.1/', content: 'Must be discarded' }] }),
  )
  const read = createServerWebSearch(config(undefined, 'keenable')).readSource!
  for (const ip of ['127.0.0.1', '10.0.0.1']) {
    await assert.rejects(read(`https://${ip}/`, {}), { name: 'SsrfBlockedError' })
  }
  assert.equal(upstream.mock.callCount(), 0)
  await assert.rejects(read('https://8.8.8.8/', {}), { name: 'SsrfBlockedError' })
  assert.equal(upstream.mock.callCount(), 1)
})

it('rotates configured Keenable keys and does not silently switch to keyless when all are disabled', async () => {
  const previous = globalThis.fetch
  const previousCwd = process.cwd()
  const cacheRoot = mkdtempSync(path.join(tmpdir(), 'keenable-keypool-test-'))
  const keys: (string | null)[] = []
  let fail = false
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).href, 'https://api.keenable.ai/v1/search')
    keys.push(new Headers(init?.headers).get('X-API-Key'))
    return fail
      ? Response.json({ message: 'Malformed API key' }, { status: 401 })
      : Response.json({ results: [] })
  }
  process.chdir(cacheRoot)
  try {
    const search = createServerWebSearch(config('test-key-one, test-key-two', 'keenable'))
    await search('Nuxt', {})
    await search('Nuxt', {})
    assert.deepEqual(keys, ['test-key-one', 'test-key-two'])
    fail = true
    for (let index = 0; index < 10; index++) {
      await assert.rejects(() => search('Nuxt', {}), /HTTP 401/)
    }
    const requestCount = keys.length
    await assert.rejects(() => search('Nuxt', {}), /No active Keenable API keys available/)
    assert.equal(keys.length, requestCount)
  } finally {
    globalThis.fetch = previous
    process.chdir(previousCwd)
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})

it('requires a configured Exa key for search and source reading', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch')
  const search = createServerWebSearch(config(undefined, 'exa'))
  await assert.rejects(search('query', {}), /NUXT_WEB_SEARCH_API_KEY environment variable not set/)
  await assert.rejects(
    search.readSource!('https://8.8.8.8/', {}),
    /NUXT_WEB_SEARCH_API_KEY environment variable not set/,
  )
  assert.equal(upstream.mock.callCount(), 0)
})

it('shares Exa key rotation across both endpoints and cools keys only for HTTP 401, 402 and 403', async (t) => {
  const cacheRoot = mkdtempSync(path.join(tmpdir(), 'exa-keypool-test-'))
  const previousCwd = process.cwd()
  const rawKeys = 'test-key-one, test-key-two'
  const url = 'https://8.8.8.8/'
  const requests: { path: string; key: string | null }[] = []
  let failure: number | Error | undefined
  let pageError = false
  let finalUrl = url
  const upstream = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const endpoint = new URL(String(input))
    assert.equal(endpoint.origin, 'https://api.exa.ai')
    requests.push({ path: endpoint.pathname, key: new Headers(init?.headers).get('x-api-key') })
    if (failure instanceof Error) throw failure
    if (failure) return new Response(null, { status: failure })
    if (endpoint.pathname === '/search') return Response.json({ results: [] })
    if (pageError) {
      return Response.json({ statuses: [{ status: 'error', error: { httpStatusCode: 403 } }] })
    }
    return Response.json({ results: [{ url: finalUrl, text: 'Page' }] })
  })

  process.chdir(cacheRoot)
  try {
    const search = createServerWebSearch({
      ...config(rawKeys, 'exa'),
      webSearchApiBase: 'https://ignored.example',
    })
    const runSearch = () => search('query', {})
    const runRead = () => search.readSource!(url, {})
    await runSearch()
    assert.equal((await runRead())?.content, 'Page')
    assert.deepEqual(requests, [
      { path: '/search', key: 'test-key-one' },
      { path: '/contents', key: 'test-key-two' },
    ])

    for (const error of [
      400,
      429,
      503,
      new TypeError('offline'),
      new DOMException('timeout', 'TimeoutError'),
      new DOMException('aborted', 'AbortError'),
    ]) {
      failure = error
      const expected = typeof error === 'number' ? { status: error } : { name: error.name }
      for (let attempt = 0; attempt < 5; attempt++) {
        await assert.rejects(runSearch, expected)
        await assert.rejects(runRead, expected)
      }
    }
    failure = undefined
    pageError = true
    for (let attempt = 0; attempt < 10; attempt++) assert.equal(await runRead(), undefined)
    pageError = false
    await runSearch()
    assert.equal((await runRead())?.content, 'Page')

    const beforeGuard = upstream.mock.callCount()
    await assert.rejects(search.readSource!('https://127.0.0.1/', {}), { name: 'SsrfBlockedError' })
    assert.equal(upstream.mock.callCount(), beforeGuard)
    finalUrl = 'https://192.168.1.1/'
    await assert.rejects(runRead, { name: 'SsrfBlockedError' })
    assert.equal(upstream.mock.callCount(), beforeGuard + 1)

    for (const status of [401, 402, 403, 401, 403]) {
      failure = status
      await assert.rejects(runSearch, { status })
      await assert.rejects(runRead, { status })
    }
    const afterCooldown = upstream.mock.callCount()
    await assert.rejects(runSearch, /No active Exa API keys available/)
    await assert.rejects(runRead, /No active Exa API keys available/)
    assert.equal(upstream.mock.callCount(), afterCooldown)
  } finally {
    process.chdir(previousCwd)
    await getApiKeyPool('exa', rawKeys).flush()
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})
