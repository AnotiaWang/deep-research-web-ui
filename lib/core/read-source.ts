import { normalizeReadableUrl } from '~~/shared/utils/source-url'
import pLimit from 'p-limit'
import { normalizeConcurrencyLimit } from '~~/lib/core/rate-limit'
import { abortable, throwIfAborted } from '~~/shared/utils/abort'
import type { WebSearchResult } from '~~/shared/types/types'

export type ReadSourceFunction = (
  url: string,
  options: { signal?: AbortSignal },
) => Promise<WebSearchResult | undefined>

export const sourceReadLimits = { perNode: 2, perRun: 6, concurrency: 2, timeoutMs: 20_000 }

export function computeDynamicReadBudget(maxSearches: number): number {
  return Math.max(sourceReadLimits.perRun, Math.min(16, maxSearches * 2))
}

/** A fresh runtime per research operation, shared by all recursive branches. */
export function createSourceReader(
  readSource?: ReadSourceFunction,
  signal?: AbortSignal,
  options?: {
    concurrency?: number
    maxReads?: number
    initialAttemptedUrls?: ReadonlyArray<string>
    /** When supplied, maxReads is a total cap; otherwise it is this step's remaining cap. */
    initialUsedReads?: number
  },
) {
  const pages = new Map<string, WebSearchResult>()
  const requests = new Map<string, Promise<WebSearchResult | undefined>>()
  const priorAttempted = new Set(options?.initialAttemptedUrls?.map(normalizeReadableUrl))
  const initialUsedReads = Math.max(0, Math.floor(options?.initialUsedReads ?? 0))
  const requestedMaxReads = options?.maxReads ?? sourceReadLimits.perRun
  const minimumReads =
    options?.initialAttemptedUrls !== undefined || options?.initialUsedReads !== undefined ? 0 : 1
  const maxReads = Number.isFinite(requestedMaxReads)
    ? Math.max(minimumReads, Math.floor(requestedMaxReads))
    : sourceReadLimits.perRun
  const concurrency = Math.min(
    sourceReadLimits.concurrency,
    normalizeConcurrencyLimit(options?.concurrency, sourceReadLimits.concurrency),
  )
  const limit = pLimit(concurrency)
  const usedReads = () => initialUsedReads + requests.size
  const remainingReads = () => Math.max(0, maxReads - usedReads())
  return {
    available: !!readSource,
    get maxReads() {
      return maxReads
    },
    usedReads,
    remainingReads,
    getAttemptedUrls: () => [...requests.keys()],
    hasReadAttempt(url: string) {
      const id = normalizeReadableUrl(url)
      return id !== undefined && (priorAttempted.has(id) || requests.has(id))
    },
    remember(results: WebSearchResult[]) {
      for (const source of results) {
        if (source.sourceType !== 'page' || !source.content.trim()) continue
        const id = normalizeReadableUrl(source.url)
        if (id) pages.set(id, source)
      }
    },
    async read(source: Pick<WebSearchResult, 'url' | 'title'>) {
      throwIfAborted(signal)
      const id = normalizeReadableUrl(source.url)
      if (!id) return undefined
      const cached = pages.get(id)
      if (cached) return { ...cached, url: source.url }
      if (!readSource || priorAttempted.has(id)) return undefined
      if (!requests.has(id)) {
        if (!remainingReads()) return undefined
        // Reserve synchronously, including failures, before any asynchronous work.
        requests.set(
          id,
          limit(async () => {
            throwIfAborted(signal)
            const controller = new AbortController()
            const cancel = () => controller.abort(signal?.reason)
            signal?.addEventListener('abort', cancel, { once: true })
            const timer = setTimeout(() => controller.abort(), sourceReadLimits.timeoutMs)
            try {
              const result = await abortable(
                readSource(source.url, { signal: controller.signal }),
                controller.signal,
              )
              throwIfAborted(signal)
              if (!result?.content.trim()) return undefined
              const page: WebSearchResult = {
                ...result,
                url: source.url,
                title: result.title ?? source.title,
                sourceType: 'page',
                finalUrl: result.finalUrl ?? result.url,
              }
              pages.set(id, page)
              const finalId = page.finalUrl && normalizeReadableUrl(page.finalUrl)
              if (finalId) pages.set(finalId, page)
              return page
            } catch {
              throwIfAborted(signal)
              // Unreadable pages and timeouts preserve the search evidence.
              return undefined
            } finally {
              clearTimeout(timer)
              signal?.removeEventListener('abort', cancel)
            }
          }),
        )
      }
      const result = await abortable(requests.get(id)!, signal)
      throwIfAborted(signal)
      return result ? { ...result, url: source.url } : undefined
    },
  }
}

export type SourceReader = ReturnType<typeof createSourceReader>
