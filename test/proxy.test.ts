import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net'
import { describe, it } from 'node:test'
import { requestFirecrawl } from '../lib/core/firecrawl-request.ts'
import {
  applyAxiosProxyEnv,
  createProxyFetch,
  isAxiosCompatibleProxy,
  parseProxyUrl,
  redactProxyUrl,
  resolveProxyConfig,
  shouldBypassProxy,
} from '../server/utils/proxy.ts'

describe('parseProxyUrl', () => {
  it('parses http proxy with auth', () => {
    const parsed = parseProxyUrl('http://user:pass@gate.example.com:7777')
    assert.equal(parsed.protocol, 'http:')
    assert.equal(parsed.host, 'gate.example.com')
    assert.equal(parsed.port, 7777)
    assert.equal(parsed.username, 'user')
    assert.equal(parsed.password, 'pass')
  })

  it('accepts socks5h and keeps the scheme', () => {
    const parsed = parseProxyUrl('socks5h://u:p@eu.example.io:7777')
    assert.equal(parsed.protocol, 'socks5h:')
    assert.equal(parsed.port, 7777)
  })

  it('applies default ports', () => {
    assert.equal(parseProxyUrl('http://h').port, 8080)
    assert.equal(parseProxyUrl('https://h').port, 8080)
    assert.equal(parseProxyUrl('socks5://h').port, 1080)
    assert.equal(parseProxyUrl('socks5h://h').port, 1080)
  })

  it('rejects unsupported protocols and garbage', () => {
    assert.throws(() => parseProxyUrl('ftp://h:21'), /Unsupported proxy protocol/)
    assert.throws(() => parseProxyUrl('not a url'), /Invalid proxy URL/)
    assert.throws(() => parseProxyUrl(''), /Invalid proxy URL/)
  })

  it('asks for URL-encoding instead of throwing a raw URIError', () => {
    assert.throws(() => parseProxyUrl('http://u:100%@h:8080'), /URL-encoded/)
    const encoded = parseProxyUrl('http://u:100%25@h:8080')
    assert.equal(encoded.password, '100%')
  })
})

describe('redactProxyUrl', () => {
  it('never leaks credentials', () => {
    const redacted = redactProxyUrl('http://user:s3cret@gate.example.com:7777')
    assert.match(redacted, /gate\.example\.com/)
    assert.doesNotMatch(redacted, /s3cret/)
    assert.match(redacted, /\*\*\*/)
  })

  it('handles empty and invalid input without throwing', () => {
    assert.equal(redactProxyUrl(undefined), '(no proxy)')
    assert.equal(redactProxyUrl(''), '(no proxy)')
    assert.equal(redactProxyUrl('garbage'), '(invalid proxy url)')
  })
})

describe('shouldBypassProxy', () => {
  it('matches exact hosts and parent domains', () => {
    assert.equal(shouldBypassProxy('localhost', 'localhost,127.0.0.1'), true)
    assert.equal(shouldBypassProxy('api.example.com', 'example.com'), true)
    assert.equal(shouldBypassProxy('example.com', '.example.com'), true)
    assert.equal(shouldBypassProxy('other.com', 'example.com'), false)
  })

  it('does not let suffixes leak across domains', () => {
    assert.equal(shouldBypassProxy('notexample.com', 'example.com'), false)
  })

  it('supports wildcard and is case-insensitive', () => {
    assert.equal(shouldBypassProxy('anything.io', '*'), true)
    assert.equal(shouldBypassProxy('LOCALHOST', 'localhost'), true)
    assert.equal(shouldBypassProxy('h', ''), false)
    assert.equal(shouldBypassProxy('h', undefined), false)
  })
})

describe('resolveProxyConfig', () => {
  it('returns null without any proxy env', () => {
    const saved = { ...process.env }
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ]) {
      delete process.env[key]
    }
    try {
      assert.equal(resolveProxyConfig({}), null)
    } finally {
      process.env = saved
    }
  })

  it('prefers explicit input and defaults NO_PROXY to localhost', () => {
    const resolved = resolveProxyConfig({ proxyUrl: 'http://u:p@h:8080' })
    assert.ok(resolved)
    assert.equal(resolved!.noProxy, 'localhost,127.0.0.1,::1')
  })

  it('falls back to standard env vars', () => {
    const savedHttp = process.env.HTTP_PROXY
    const savedNo = process.env.NO_PROXY
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ]) {
      delete process.env[key]
    }
    process.env.HTTP_PROXY = 'http://u:p@env-proxy:8080'
    try {
      const resolved = resolveProxyConfig({})
      assert.ok(resolved)
      assert.equal(resolved!.proxy.host, 'env-proxy')
    } finally {
      if (savedHttp === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = savedHttp
      if (savedNo === undefined) delete process.env.NO_PROXY
      else process.env.NO_PROXY = savedNo
    }
  })

  it('fail-fast on explicit invalid input, ignores ambient garbage', () => {
    assert.throws(() => resolveProxyConfig({ proxyUrl: 'not a url' }), /Invalid proxy URL/)
    const saved = { ...process.env }
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ]) {
      delete process.env[key]
    }
    process.env.HTTP_PROXY = 'not a url'
    try {
      assert.equal(resolveProxyConfig({}), null)
    } finally {
      process.env = saved
    }
  })
})

describe('axios proxy env', () => {
  it('only http(s) proxies are axios-compatible', () => {
    assert.equal(isAxiosCompatibleProxy(parseProxyUrl('http://h:8080')), true)
    assert.equal(isAxiosCompatibleProxy(parseProxyUrl('https://h:8080')), true)
    assert.equal(isAxiosCompatibleProxy(parseProxyUrl('socks5h://h:1080')), false)
  })

  it('applies env for http proxies without touching socks', () => {
    const saved = { ...process.env }
    try {
      const http = applyAxiosProxyEnv(
        resolveProxyConfig({ proxyUrl: 'http://u:p@h:8080', noProxy: 'local' }),
      )
      assert.equal(http.applied, true)
      assert.equal(process.env.HTTP_PROXY, 'http://u:p@h:8080')
      assert.equal(process.env.NO_PROXY, 'local')

      for (const key of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'http_proxy',
        'https_proxy',
        'NO_PROXY',
        'no_proxy',
      ]) {
        delete process.env[key]
      }
      const socks = applyAxiosProxyEnv(resolveProxyConfig({ proxyUrl: 'socks5h://u:p@h:1080' }))
      assert.equal(socks.applied, false)
      assert.equal(process.env.HTTP_PROXY, undefined)
      assert.match(socks.reason, /Use an HTTP\(S\) proxy/)
    } finally {
      process.env = saved
    }
  })
})

describe('proxy failure sanitizing', () => {
  it('redacts proxy password and API keys from the thrown cause', async () => {
    // Dead proxy on a closed localhost port: offline-safe, fails fast.
    const resolved = resolveProxyConfig({ proxyUrl: 'http://puser:pw-secret@127.0.0.1:9' })!
    const proxyFetch = createProxyFetch(resolved)
    const error = await proxyFetch('http://example.com/', {
      headers: { Authorization: 'Bearer sk-secret' },
      signal: AbortSignal.timeout(15000),
    }).then(
      () => null,
      (e: unknown) => e as Error,
    )
    assert.ok(error instanceof TypeError)
    assert.doesNotMatch(error.message, /pw-secret/)
    assert.doesNotMatch(error.message, /sk-secret/)
    const cause = (error as { cause?: unknown }).cause as {
      config?: { proxy?: { auth?: unknown }; headers?: { get?: (n: string) => string } }
    }
    assert.equal(cause?.config?.proxy?.auth, '(redacted)')
    assert.equal(cause?.config?.headers?.get?.('Authorization'), '(redacted)')
  })
})

function listenOnLoopback(server: ReturnType<typeof createTcpServer>) {
  server.listen(0, '127.0.0.1')
  return once(server, 'listening').then(() => (server.address() as AddressInfo).port)
}

function closeServer(server: ReturnType<typeof createTcpServer>) {
  return new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
}

function readSocketBytes(socket: Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      socket.off('readable', read)
      socket.off('close', close)
    }
    function close() {
      cleanup()
      reject(new Error('Socket closed during the test SOCKS5 handshake'))
    }
    function read() {
      const bytes: Buffer | null = socket.read(length)
      if (bytes === null) return
      cleanup()
      resolve(bytes)
    }
    socket.on('readable', read)
    socket.once('close', close)
    read()
  })
}

describe('proxy transports over loopback', () => {
  it('routes Firecrawl through the ambient HTTP proxy and honors NO_PROXY', async (t) => {
    const saved = { ...process.env }
    t.after(() => {
      process.env = saved
    })
    const record = async (request: IncomingMessage) => ({
      url: request.url,
      method: request.method,
      authorization: request.headers.authorization,
      proxyAuthorization: request.headers['proxy-authorization'],
      body: JSON.parse((await Array.fromAsync(request)).join('')),
    })
    const proxyRequests: Awaited<ReturnType<typeof record>>[] = []
    const directRequests: Awaited<ReturnType<typeof record>>[] = []
    const response = (value: string) => JSON.stringify({ success: true, data: { value } })
    const origin = createServer(async (request, reply) => {
      directRequests.push(await record(request))
      reply.end(response('direct'))
    })
    const proxy = createServer(async (request, reply) => {
      proxyRequests.push(await record(request))
      reply.end(response('proxy'))
    })
    const originPort = await listenOnLoopback(origin)
    const proxyPort = await listenOnLoopback(proxy)
    t.after(async () => {
      origin.closeAllConnections()
      proxy.closeAllConnections()
      await Promise.all([closeServer(origin), closeServer(proxy)])
    })

    const baseUrl = `http://127.0.0.1:${originPort}`
    const proxyUrl = `http://fixture:password@127.0.0.1:${proxyPort}`
    const params = { query: 'test query' }
    const search = () =>
      requestFirecrawl(baseUrl, 'test-key', 'search', params, AbortSignal.timeout(3_000))

    applyAxiosProxyEnv(resolveProxyConfig({ proxyUrl, noProxy: 'other.invalid' }))
    assert.deepEqual(await search(), { value: 'proxy' })
    assert.deepEqual(proxyRequests, [
      {
        url: `${baseUrl}/v2/search`,
        method: 'POST',
        authorization: 'Bearer test-key',
        proxyAuthorization: `Basic ${Buffer.from('fixture:password').toString('base64')}`,
        body: params,
      },
    ])
    assert.deepEqual(directRequests, [])

    applyAxiosProxyEnv(resolveProxyConfig({ proxyUrl, noProxy: '127.0.0.1' }))
    assert.deepEqual(await search(), { value: 'direct' })
    assert.equal(proxyRequests.length, 1)
    assert.deepEqual(directRequests, [
      {
        url: '/v2/search',
        method: 'POST',
        authorization: 'Bearer test-key',
        proxyAuthorization: undefined,
        body: params,
      },
    ])
  })

  it('resolves the origin through a SOCKS5 proxy and cancels an in-flight request', async (t) => {
    const origin = createServer((request, response) => {
      if (request.url === '/ready') response.end('through SOCKS5')
    })
    const originPort = await listenOnLoopback(origin)
    const requestedHosts: string[] = []
    const sockets = new Set<Socket>()
    const proxy = createTcpServer((client) => {
      sockets.add(client)
      client.on('error', () => {})
      client.once('close', () => sockets.delete(client))
      void (async () => {
        const greeting = await readSocketBytes(client, 2)
        assert.equal(greeting[0], 5)
        assert.ok((await readSocketBytes(client, greeting[1]!)).includes(0))
        client.write(Buffer.from([5, 0])) // No authentication required.

        const connectRequest = await readSocketBytes(client, 5)
        assert.deepEqual(connectRequest.subarray(0, 4), Buffer.from([5, 1, 0, 3]))
        requestedHosts.push((await readSocketBytes(client, connectRequest[4]!)).toString())
        assert.equal((await readSocketBytes(client, 2)).readUInt16BE(), originPort)

        // The fixture always relays to the test server on loopback.
        const target = connect(originPort, '127.0.0.1')
        client.once('close', () => target.destroy())
        target.once('error', (error) => client.destroy(error))
        await once(target, 'connect')
        client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        client.pipe(target).pipe(client)
      })().catch((error: Error) => client.destroy(error))
    })
    const proxyPort = await listenOnLoopback(proxy)
    t.after(async () => {
      for (const socket of sockets) socket.destroy()
      origin.closeAllConnections()
      await Promise.all([closeServer(origin), closeServer(proxy)])
    })

    const proxyFetch = createProxyFetch(
      resolveProxyConfig({
        proxyUrl: `socks5h://127.0.0.1:${proxyPort}`,
        noProxy: 'other.invalid',
      })!,
    )
    const hostname = 'proxy-fixture.invalid'
    const originUrl = `http://${hostname}:${originPort}`
    const response = await proxyFetch(`${originUrl}/ready`, { signal: AbortSignal.timeout(3_000) })
    assert.equal(await response.text(), 'through SOCKS5')
    assert.deepEqual(requestedHosts, [hostname])

    const controller = new AbortController()
    const timeout = AbortSignal.timeout(3_000)
    const pendingRequest = once(origin, 'request', { signal: timeout })
    const aborted = assert.rejects(
      proxyFetch(`${originUrl}/pending`, {
        signal: AbortSignal.any([controller.signal, timeout]),
      }),
      { name: 'AbortError' },
    )
    const [incoming, pendingResponse]: [IncomingMessage, ServerResponse] =
      (await pendingRequest) as [IncomingMessage, ServerResponse]
    assert.equal(incoming.url, '/pending')
    const closed = once(pendingResponse, 'close', { signal: timeout })
    controller.abort()
    await aborted
    await closed
  })
})
