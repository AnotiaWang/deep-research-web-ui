import pLimit, { type LimitFunction } from 'p-limit'
import { abortable, isAbortError, throwIfAborted } from '~~/shared/utils/abort'

export const DEFAULT_WEB_SEARCH_CONCURRENCY = 2
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3
const DEFAULT_BASE_RETRY_DELAY_MS = 1_000
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000

const RETRY_AFTER_MESSAGE_RE =
  /(?:retry|try\s+again)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)?\b/i

export interface RequestLimiterOptions {
  concurrency?: unknown
  retryOnRateLimit?: boolean
  maxRetries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface RequestLimiter {
  readonly concurrency: number
  setConcurrency: (value: unknown) => void
  run: <T>(fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>
}

/** Normalize user or environment concurrency settings into a valid positive integer. */
export function normalizeConcurrencyLimit(
  value: unknown,
  fallback = DEFAULT_WEB_SEARCH_CONCURRENCY,
): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  return Number.isFinite(numeric) && numeric >= 1 ? Math.floor(numeric) : fallback
}

/** True when an error (or its cause chain) represents an HTTP 429 rate-limit response. */
export function isRateLimitError(error: unknown): boolean {
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth++) {
    const value = current as {
      status?: unknown
      statusCode?: unknown
      response?: { status?: unknown }
      cause?: unknown
    }
    const status = value.response?.status ?? value.status ?? value.statusCode
    if (typeof status === 'number') return status === 429
    current = value.cause
  }
  return false
}

function parseRetryAfterHeader(header: unknown, now: () => number): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const delay = Number(trimmed) * 1_000
    return Number.isFinite(delay) ? delay : undefined
  }
  const dateMs = Date.parse(trimmed)
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - now()) : undefined
}

function parseRetryAfterPayload(payload: unknown): number | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const record = payload as Record<string, unknown>
  if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs)) {
    return Math.max(0, record.retryAfterMs)
  }
  for (const key of ['retryAfterSeconds', 'retry_after_seconds', 'retryAfter', 'retry_after']) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value * 1_000
    }
  }
  return undefined
}

function parseRetryAfterMessage(message: unknown): number | undefined {
  if (typeof message !== 'string') return undefined
  const match = RETRY_AFTER_MESSAGE_RE.exec(message)
  if (!match) return undefined
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount < 0) return undefined
  const unit = (match[2] ?? 's').toLowerCase()
  if (unit === 'ms' || unit.startsWith('millisecond')) return amount
  if (unit === 'm' || unit.startsWith('min')) return amount * 60_000
  return amount * 1_000
}

function parseRetryAfterMs(error: unknown, now: () => number) {
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth++) {
    const value = current as {
      message?: unknown
      details?: unknown
      response?: {
        headers?: Record<string, unknown>
        data?: unknown
      }
      cause?: unknown
    }
    const headers = value.response?.headers
    const fromHeader = parseRetryAfterHeader(
      headers?.['retry-after'] ?? headers?.['Retry-After'],
      now,
    )
    if (fromHeader !== undefined) return { delay: fromHeader, fromHeader: true }

    const fromDetails =
      parseRetryAfterPayload(value.details) ?? parseRetryAfterPayload(value.response?.data)
    if (fromDetails !== undefined) return { delay: fromDetails, fromHeader: false }

    const fromMessage = parseRetryAfterMessage(value.message)
    if (fromMessage !== undefined) return { delay: fromMessage, fromHeader: false }

    current = value.cause
  }
  return undefined
}

/** Determine the backoff delay (in ms) for an HTTP 429 rate-limit error. */
export function getRateLimitDelayMs(
  error: unknown,
  attempt: number,
  options?: { baseDelayMs?: number; maxDelayMs?: number; now?: () => number },
): number {
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS
  const now = options?.now ?? Date.now
  const hinted = parseRetryAfterMs(error, now)
  const delay = hinted?.delay ?? baseDelayMs * 2 ** Math.max(0, attempt)
  return Math.max(0, Math.ceil(hinted?.fromHeader ? delay : Math.min(maxDelayMs, delay)))
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      try {
        throwIfAborted(signal)
      } catch (error) {
        reject(error)
      }
    }
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      },
      Math.min(ms, 2_147_483_647),
    )
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function runWithLimit<T>(
  limit: LimitFunction,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal)
  const task = limit(async () => {
    throwIfAborted(signal)
    return await fn()
  })
  if (!signal) return task
  // Avoid unhandled rejection if abortable() rejects before a queued task runs.
  task.catch(() => {})
  return abortable(task, signal)
}

/**
 * Concurrency gate with optional shared HTTP 429 cooldown and retry backoff.
 * Shared across search and source-read requests so providers never exceed their configured limit.
 */
export function createRequestLimiter(options: RequestLimiterOptions = {}): RequestLimiter {
  let concurrency = normalizeConcurrencyLimit(options.concurrency)
  const limit = pLimit(concurrency)
  const retryOnRateLimit = options.retryOnRateLimit ?? false
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? sleepAbortable
  let cooldownUntil = 0

  async function waitForCooldown(signal?: AbortSignal) {
    while (true) {
      throwIfAborted(signal)
      const remaining = cooldownUntil - now()
      if (remaining <= 0) return
      await sleep(remaining, signal)
    }
  }

  return {
    get concurrency() {
      return concurrency
    },
    setConcurrency(value: unknown) {
      const next = normalizeConcurrencyLimit(value)
      if (next === concurrency) return
      concurrency = next
      limit.concurrency = next
    },
    async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        await waitForCooldown(signal)
        try {
          return await runWithLimit(
            limit,
            async () => {
              await waitForCooldown(signal)
              try {
                return await fn()
              } catch (error) {
                if (
                  retryOnRateLimit &&
                  !signal?.aborted &&
                  !isAbortError(error) &&
                  isRateLimitError(error)
                ) {
                  const delayMs = getRateLimitDelayMs(error, attempt, {
                    baseDelayMs,
                    maxDelayMs,
                    now,
                  })
                  cooldownUntil = Math.max(cooldownUntil, now() + delayMs)
                }
                throw error
              }
            },
            signal,
          )
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) throw error
          if (!retryOnRateLimit || attempt >= maxRetries || !isRateLimitError(error)) {
            throw error
          }
        }
      }
    },
  }
}
