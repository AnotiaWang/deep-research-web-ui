function parseReadableUrl(value: string): URL | undefined {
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

export function normalizeReadableUrl(value: string): string | undefined {
  const url = parseReadableUrl(value)
  if (!url) return undefined
  url.hash = ''
  return url.href
}
