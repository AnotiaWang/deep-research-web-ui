import { throwIfAborted } from '~~/shared/utils/abort'

export const SEARCH_REQUEST_TIMEOUT_MS = 25_000

export function createSearchRequestSignal(callerSignal?: AbortSignal): AbortSignal {
  throwIfAborted(callerSignal)
  const timeout = AbortSignal.timeout(SEARCH_REQUEST_TIMEOUT_MS)
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
}
