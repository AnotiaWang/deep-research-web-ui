import { lookup as lookupDns } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

export class SsrfBlockedError extends Error {
  override name = 'SsrfBlockedError'
  readonly code = 'ssrf_blocked' as const
  readonly reason: string

  constructor(reason: string) {
    super(`Source URL blocked: ${reason}.`)
    this.reason = reason
  }
}

const blockedIpv4 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedIpv4.addSubnet(network, prefix)
}

const globalIpv6 = new BlockList()
globalIpv6.addSubnet('2000::', 3, 'ipv6')
const reservedGlobalIpv6 = new BlockList()
reservedGlobalIpv6.addSubnet('2001::', 23, 'ipv6')
reservedGlobalIpv6.addSubnet('2001:db8::', 32, 'ipv6')
reservedGlobalIpv6.addSubnet('3fff::', 20, 'ipv6')

function embeddedIpv4(high: string, low: string) {
  const a = Number.parseInt(high, 16)
  const b = Number.parseInt(low, 16)
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`
}

export function isBlockedIpAddress(ip: string): boolean {
  const address = ip.split('%')[0]!
  const family = isIP(address)
  if (family === 4) return blockedIpv4.check(address)
  if (family !== 6) return true

  // WHATWG URL canonicalizes dotted tails, casing and alternate IPv6 spellings.
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical)
  if (mapped) return blockedIpv4.check(embeddedIpv4(mapped[1]!, mapped[2]!))
  if (canonical.startsWith('2002:')) {
    const [, high, low] = canonical.split(':')
    return blockedIpv4.check(embeddedIpv4(high || '0', low || '0'))
  }
  // Reject everything outside global unicast, including NAT64, private and link-local addresses.
  return !globalIpv6.check(canonical, 'ipv6') || reservedGlobalIpv6.check(canonical, 'ipv6')
}

function normalizedHostname(url: URL) {
  return url.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '')
}

export function validateSafePublicUrlStatic(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || rawUrl.length > 2048 || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new SsrfBlockedError('invalid URL text')
  }
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new SsrfBlockedError('invalid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new SsrfBlockedError('unsupported URL protocol')
  if (url.username || url.password) throw new SsrfBlockedError('URL contains credentials')

  const hostname = normalizedHostname(url)
  if (isIP(hostname)) {
    if (isBlockedIpAddress(hostname)) throw new SsrfBlockedError('non-public IP address')
  } else if (
    !hostname.includes('.') ||
    hostname.startsWith('.') ||
    hostname.endsWith('.') ||
    hostname.includes('..') ||
    /(?:^|\.)(?:localhost|local|internal|arpa)$/.test(hostname)
  ) {
    throw new SsrfBlockedError('non-public hostname')
  }
  return url
}

export async function validateSafePublicUrl(
  rawUrl: string,
  options: {
    lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
    allowDnsFailureBehindProxy?: boolean
    dnsTimeoutMs?: number
  } = {},
): Promise<{ url: string; resolvedIps: string[] }> {
  const url = validateSafePublicUrlStatic(rawUrl)
  const hostname = normalizedHostname(url)
  if (isIP(hostname)) return { url: url.href, resolvedIps: [hostname] }

  const lookup = options.lookup ?? ((name) => lookupDns(name, { all: true, verbatim: true }))
  let timeout: ReturnType<typeof setTimeout> | undefined
  let records: Awaited<ReturnType<typeof lookup>>
  try {
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () => reject(new SsrfBlockedError('DNS lookup timed out')),
        options.dnsTimeoutMs ?? 3_000,
      )
    })
    records = await Promise.race([lookup(hostname), deadline])
  } catch (error) {
    if (error instanceof SsrfBlockedError) throw error
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (options.allowDnsFailureBehindProxy && (code === 'ENOTFOUND' || code === 'EAI_AGAIN'))
      return { url: url.href, resolvedIps: [] }
    throw new SsrfBlockedError('DNS lookup failed')
  } finally {
    clearTimeout(timeout)
  }
  if (!records.length) throw new SsrfBlockedError('DNS lookup returned no addresses')
  const resolvedIps = records.map(({ address }) => address)
  if (resolvedIps.some(isBlockedIpAddress))
    throw new SsrfBlockedError('DNS lookup returned a non-public address')
  return { url: url.href, resolvedIps }
}
