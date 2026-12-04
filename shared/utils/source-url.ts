import type { WebSearchResult } from '~~/shared/types/types'

const trackingParameter = /^(?:utm_.*|ref|fbclid|gclid|dclid|msclkid|gbraid|wbraid|mc_cid|mc_eid)$/i
const githubBlobSnapshot = /^\/([^/]+\/[^/]+)\/blob\/[a-fA-F0-9]{40}\/(.+)$/
const localePrefix =
  /^\/(en|zh|nl|ko|ja|ru|bg|tr)(?:[-_][a-z]{4})?(?:[-_](?:[a-z]{2}|\d{3}))?(?=\/|$)/i

function parseReadableUrl(value: string): URL | undefined {
  if (/(?:\{|%7b){2}/i.test(value)) return undefined
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url
  } catch {
    return undefined
  }
}

/** Only provider APIs fetch pages; never fetch arbitrary URLs from the app server. */
export function isReadableUrl(value: string): boolean {
  return !!parseReadableUrl(value)
}

function normalizedUrl(value: string): URL | undefined {
  const url = parseReadableUrl(value)
  if (!url) return undefined
  url.hash = ''
  if (url.search) {
    // Filter raw pairs so the remaining parameters keep their order and encoding.
    const pairs = url.search.slice(1).split('&')
    const kept = pairs.filter((pair) => {
      const key = new URLSearchParams(`key=${pair.split('=', 1)[0]}`).get('key') ?? ''
      return !trackingParameter.test(key)
    })
    if (kept.length !== pairs.length) url.search = kept.some(Boolean) ? kept.join('&') : ''
  }
  return url
}

export function normalizeReadableUrl(value: string): string | undefined {
  return normalizedUrl(value)?.href
}

/** Filter and rank search candidates without changing the URLs used as evidence. */
export function cleanSearchResults(
  results: readonly WebSearchResult[],
  options?: { targetLanguage?: string; foldGithubSnapshots?: boolean },
): WebSearchResult[] {
  const targetLanguage = (options?.targetLanguage?.trim() || 'en').toLowerCase().split(/[-_]/)[0]
  const urls = new Set<string>()
  const snapshots = new Set<string>()
  const candidates: Array<{ result: WebSearchResult; language?: string; pageKey: string }> = []
  for (const result of results) {
    const url = normalizedUrl(result.url)
    if (!url || urls.has(url.href)) continue
    urls.add(url.href)

    const isGitHub = url.hostname === 'github.com'
    if (isGitHub && options?.foldGithubSnapshots !== false) {
      const snapshot = githubBlobSnapshot.exec(url.pathname)
      if (snapshot) {
        const [, repo, path] = snapshot
        const key = JSON.stringify([url.host, repo!.toLowerCase(), path, url.search])
        if (snapshots.has(key)) continue
        snapshots.add(key)
      }
    }

    // The first path segment on GitHub identifies a repository owner.
    const prefix = isGitHub ? null : localePrefix.exec(url.pathname)
    const language = prefix?.[1]?.toLowerCase()
    const path = url.pathname.slice(prefix?.[0].length ?? 0) || '/'
    candidates.push({ result, language, pageKey: `${url.host}${path}${url.search}` })
  }

  const hasTargetLanguage = candidates.some(({ language }) => language === targetLanguage)
  const mainPages = new Set(
    candidates
      .filter(({ language }) => !language || language === 'en')
      .map(({ pageKey }) => pageKey),
  )
  const preferred: WebSearchResult[] = []
  const demoted: WebSearchResult[] = []
  for (const { result, language, pageKey } of candidates) {
    const isForeignMirror = language && language !== 'en' && language !== targetLanguage
    const destination =
      isForeignMirror && (hasTargetLanguage || mainPages.has(pageKey)) ? demoted : preferred
    destination.push(result)
  }
  return [...preferred, ...demoted]
}
