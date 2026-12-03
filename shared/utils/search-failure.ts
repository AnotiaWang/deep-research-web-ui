import { z } from 'zod'
import { isAbortError, isTimeoutError } from '~~/shared/utils/abort'

export const searchFailureReasonSchema = z.enum([
  'timeout',
  'rate_limit',
  'authentication',
  'network',
])
export type SearchFailureReason = z.infer<typeof searchFailureReasonSchema>

const timeoutCodes = new Set([
  'ECONNABORTED',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

const networkCodes = new Set(['ERR_NETWORK', 'ENOTFOUND', 'ECONNREFUSED'])
const fetchNetworkMessages = new Set([
  'failed to fetch',
  'fetch failed',
  'networkerror when attempting to fetch resource.',
  'load failed',
])

const reasonsByStatus: Partial<Record<number, SearchFailureReason>> = {
  401: 'authentication',
  403: 'authentication',
  408: 'timeout',
  429: 'rate_limit',
  504: 'timeout',
}

/** Use transport metadata and exact native fetch signatures; never surface provider error text. */
export function getSearchFailureReason(error: unknown): SearchFailureReason | undefined {
  let current = error
  let networkFailure = false
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth++) {
    if (isAbortError(current)) return
    const { status, statusCode, response, code, cause } = current as {
      status?: unknown
      statusCode?: unknown
      response?: { status?: unknown }
      code?: unknown
      cause?: unknown
    }
    const httpStatus = response?.status ?? status ?? statusCode
    const reason = typeof httpStatus === 'number' ? reasonsByStatus[httpStatus] : undefined
    if (reason) return reason
    if (isTimeoutError(current) || (typeof code === 'string' && timeoutCodes.has(code))) {
      return 'timeout'
    }
    if (
      (typeof code === 'string' && networkCodes.has(code)) ||
      (current instanceof TypeError && fetchNetworkMessages.has(current.message.toLowerCase()))
    ) {
      networkFailure = true
    }
    current = cause
  }
  if (networkFailure) return 'network'
}
