import { z } from 'zod'
import { isTimeoutError } from '~~/shared/utils/abort'

export const searchFailureReasonSchema = z.enum(['timeout', 'rate_limit', 'authentication'])
export type SearchFailureReason = z.infer<typeof searchFailureReasonSchema>

const timeoutCodes = new Set([
  'ECONNABORTED',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

const reasonsByStatus: Partial<Record<number, SearchFailureReason>> = {
  401: 'authentication',
  403: 'authentication',
  408: 'timeout',
  429: 'rate_limit',
  504: 'timeout',
}

/** Use only transport metadata; upstream messages can contain credentials. */
export function getSearchFailureReason(error: unknown): SearchFailureReason | undefined {
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth++) {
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
    current = cause
  }
}
