import axios from 'axios'
import { sleepAbortable } from '~~/lib/core/rate-limit'
import { throwIfAborted } from '~~/shared/utils/abort'

interface FirecrawlResponse<T> {
  success?: boolean
  data?: T
  code?: string
  error?: string
  message?: string
  details?: { state?: string; retryAfterSeconds?: number }
}

/** Use the HTTP transport directly so cancellation and Retry-After reach the limiter. */
export async function requestFirecrawl<T>(
  apiBase: string,
  apiKey: string | undefined,
  endpoint: 'search' | 'scrape',
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  const fallbackKey = typeof process !== 'undefined' ? process.env.FIRECRAWL_API_KEY : undefined
  const key = (apiKey ?? fallbackKey ?? '').trim()
  let gatewayRetries = 0
  let scrapeResumes = 0
  let resumeWaitMs = 0

  while (true) {
    throwIfAborted(signal)
    const response = await axios
      .post<FirecrawlResponse<T>>(`/v2/${endpoint}`, body, {
        baseURL: apiBase,
        headers: key ? { Authorization: `Bearer ${key}` } : undefined,
        timeout: endpoint === 'scrape' ? 330_000 : 300_000,
        signal,
        validateStatus: () => true,
      })
      .catch((error: unknown) => {
        throwIfAborted(signal)
        // Axios errors carry the original request configuration, including the API key.
        if (!axios.isAxiosError(error)) throw new Error('Firecrawl request failed')
        throw Object.assign(new Error(error.message), { code: error.code })
      })
    const { status, data, headers } = response
    if (status === 200 && data?.success) return data.data

    // Preserve the SDK's retry behavior for transient gateway errors.
    if (status === 502 && gatewayRetries < 2) {
      const delay = 500 * 2 ** gatewayRetries
      gatewayRetries++
      await sleepAbortable(delay, signal)
      continue
    }

    // A timed-out scrape can still be processing upstream.
    if (
      endpoint === 'scrape' &&
      status === 408 &&
      data?.code === 'SCRAPE_TIMEOUT' &&
      data.details?.state === 'processing_continues' &&
      scrapeResumes < 5
    ) {
      const hintedSeconds = data.details.retryAfterSeconds ?? Number(headers['retry-after'])
      const seconds = Number.isFinite(hintedSeconds) ? hintedSeconds : 60
      const delay = Math.min(600_000, Math.max(5_000, seconds * 1_000))
      if (resumeWaitMs + delay <= 1_200_000) {
        resumeWaitMs += delay
        scrapeResumes++
        gatewayRetries = 0
        await sleepAbortable(delay, signal)
        continue
      }
    }

    throw Object.assign(
      new Error(data?.error || data?.message || `Firecrawl ${endpoint} failed: HTTP ${status}`),
      { status, details: data?.details ?? data, response: { status, headers } },
    )
  }
}
