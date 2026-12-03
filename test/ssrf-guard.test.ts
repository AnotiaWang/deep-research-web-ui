import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
import { it } from 'node:test'
import type { RuntimeConfig } from 'nuxt/schema'
import {
  createServerWebSearch,
  wrapReadSourceWithSsrfGuard,
} from '../server/utils/server-runtime.ts'
import {
  isBlockedIpAddress,
  SsrfBlockedError,
  validateSafePublicUrl,
  validateSafePublicUrlStatic,
} from '../server/utils/ssrf-guard.ts'

it('rejects unsupported protocols, control characters, credentials, and local names', () => {
  for (const url of [
    'file:///etc/passwd',
    'ftp://example.com',
    'gopher://example.com',
    'javascript:alert(1)',
    'data:text/plain,hello',
    'https://user:pass@example.com',
    'https://exam\nple.com',
    `https://example.com/${'x'.repeat(2048)}`,
    'http://localhost.',
    'http://a.LOCALHOST',
    'http://foo.local',
    'http://bar.internal',
    'http://metadata.google.internal',
    'http://home.arpa',
    'http://redis',
    'http://instance-data',
  ]) {
    assert.throws(() => validateSafePublicUrlStatic(url), SsrfBlockedError, url)
  }
})

it('blocks private and reserved IP space, including normalized literals and embedded IPv4', () => {
  for (const ip of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:101:101:1',
    '0:0:0:0:0:FFFF:A9FE:A9FE',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '100::1',
    'fc00::1',
    'fd12::1',
    'fe80::1%eth0',
    'ff02::1',
    '2001:db8::1',
    '2002:7f00:0001::1',
    '2002:a9fe:a9fe::1',
  ]) {
    assert.equal(isBlockedIpAddress(ip), true, ip)
    if (!ip.includes('%')) {
      const literal = ip.includes(':') ? `[${ip}]` : ip
      assert.throws(() => validateSafePublicUrlStatic(`http://${literal}`), SsrfBlockedError, ip)
    }
  }
  for (const ip of ['2130706433', '0x7f000001', '0177.0.0.1']) {
    assert.throws(() => validateSafePublicUrlStatic(`http://${ip}`), SsrfBlockedError, ip)
  }
  for (const ip of ['8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8', '2002:0808:0808::1'])
    assert.equal(isBlockedIpAddress(ip), false, ip)
})

it('allows only all-public DNS answers and does not look up public IP literals', async () => {
  const answers = [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:4700::1111', family: 6 },
  ]
  assert.deepEqual(
    await validateSafePublicUrl('https://EXAMPLE.com./path', {
      lookup: async (hostname) => {
        assert.equal(hostname, 'example.com')
        return answers
      },
    }),
    { url: 'https://example.com./path', resolvedIps: answers.map(({ address }) => address) },
  )
  assert.deepEqual(
    await validateSafePublicUrl('https://93.184.216.34/path', {
      lookup: async () => assert.fail('IP literals do not need DNS'),
    }),
    { url: 'https://93.184.216.34/path', resolvedIps: ['93.184.216.34'] },
  )
  await assert.rejects(
    validateSafePublicUrl('https://example.com', {
      lookup: async () => [...answers, { address: '::ffff:127.0.0.1', family: 6 }],
      allowDnsFailureBehindProxy: true,
    }),
    SsrfBlockedError,
  )
})

it('fails DNS closed except for explicitly permitted proxy name-resolution errors', async () => {
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'EACCES']) {
    const lookup = async () => {
      throw Object.assign(new Error('private DNS error details'), { code })
    }
    await assert.rejects(validateSafePublicUrl('https://example.com', { lookup }), SsrfBlockedError)
    const behindProxy = validateSafePublicUrl('https://example.com', {
      lookup,
      allowDnsFailureBehindProxy: true,
    })
    if (code === 'EACCES') await assert.rejects(behindProxy, SsrfBlockedError)
    else assert.deepEqual((await behindProxy).resolvedIps, [])
  }
  const proxy = { allowDnsFailureBehindProxy: true }
  await assert.rejects(
    validateSafePublicUrl('https://example.com', { ...proxy, lookup: async () => [] }),
    SsrfBlockedError,
  )
  await assert.rejects(
    validateSafePublicUrl('https://example.com', {
      ...proxy,
      lookup: () => new Promise(() => {}),
      dnsTimeoutMs: 5,
    }),
    /DNS lookup timed out/,
  )
})

it('guards provider reads on both sides and withholds bodies redirected to non-public targets', async () => {
  let calls = 0
  const readSource = wrapReadSourceWithSsrfGuard(async (url) => {
    calls++
    return { url, content: 'discard this body', finalUrl: 'http://127.0.0.1/report' }
  }, null)
  await assert.rejects(readSource('http://127.0.0.1/report', {}), SsrfBlockedError)
  assert.equal(calls, 0)
  await assert.rejects(readSource('https://8.8.8.8/report', {}), SsrfBlockedError)
  assert.equal(calls, 1)
})

it('checks DNS for a provider-reported final hostname before returning the source body', async (t) => {
  const lookup = t.mock.method(dns, 'lookup', async (hostname: string) => {
    assert.equal(hostname, 'redirect.example.com')
    return [{ address: '192.168.1.1', family: 4 }]
  })
  syncBuiltinESMExports()
  t.after(() => {
    lookup.mock.restore()
    syncBuiltinESMExports()
  })
  const read = wrapReadSourceWithSsrfGuard(
    async (url) => ({
      url,
      finalUrl: 'https://redirect.example.com/report',
      content: 'discard this body',
    }),
    null,
  )
  await assert.rejects(
    read('https://8.8.8.8/report', {}),
    /DNS lookup returned a non-public address/,
  )
  assert.equal(lookup.mock.callCount(), 1)
})

it('only permits proxy name resolution for supported providers and non-bypassed hosts', async (t) => {
  const lookup = t.mock.method(dns, 'lookup', async () => {
    throw Object.assign(new Error('test DNS lookup failed'), { code: 'ENOTFOUND' })
  })
  syncBuiltinESMExports()
  t.after(() => {
    lookup.mock.restore()
    syncBuiltinESMExports()
  })
  const url = 'https://target.example.com/report'
  const validate = (provider: string, proxyUrl: string, noProxy = '') =>
    createServerWebSearch({
      proxyUrl,
      noProxy,
      public: { webSearchProvider: provider },
    } as RuntimeConfig).validateReadUrl(url)
  await assert.rejects(validate('tavily', 'socks5://proxy.example:1080'), SsrfBlockedError)
  await assert.rejects(validate('firecrawl', 'socks5://proxy.example:1080'), SsrfBlockedError)
  await assert.rejects(
    validate('parallel', 'socks5://proxy.example:1080', '.example.com'),
    SsrfBlockedError,
  )
  await assert.rejects(
    validate('parallel', 'socks5://proxy.example:1080', 'search.parallel.ai'),
    SsrfBlockedError,
  )
  assert.deepEqual((await validate('parallel', 'socks5://proxy.example:1080')).resolvedIps, [])
  const exaProxy = 'socks5h://proxy.example:1080'
  assert.deepEqual((await validate('exa', exaProxy)).resolvedIps, [])
  await assert.rejects(validate('exa', exaProxy, '.example.com'), SsrfBlockedError)
  await assert.rejects(validate('exa', exaProxy, 'api.exa.ai'), SsrfBlockedError)
  await assert.rejects(validate('exa', ''), SsrfBlockedError)
  assert.deepEqual((await validate('tavily', 'http://proxy.example:8080')).resolvedIps, [])
})
