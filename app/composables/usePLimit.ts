import pLimit from 'p-limit'
import { DEFAULT_WEB_SEARCH_CONCURRENCY, normalizeConcurrencyLimit } from '~~/lib/core/rate-limit'

/**
 * The concurrency value used by the global limit.
 * This represents the *actual* limit value.
 * The value in `globalLimit` should not be used, because `deepResearch` uses recursive calls,
 * and `globalLimit.concurrency` can be much higher than the actual one.
 */
let globalLimitConcurrency = DEFAULT_WEB_SEARCH_CONCURRENCY
const globalLimit = pLimit(globalLimitConcurrency)

export function usePLimit() {
  const { config } = useConfigStore()
  const newLimit = normalizeConcurrencyLimit(config.webSearch.concurrencyLimit)

  if (globalLimitConcurrency !== newLimit) {
    console.log(
      `[usePLimit] Updating concurrency from ${globalLimitConcurrency} to ${newLimit}. Current concurrency: ${globalLimit.concurrency}`,
    )
    const diff = newLimit - globalLimitConcurrency
    globalLimitConcurrency = newLimit
    globalLimit.concurrency = Math.max(1, globalLimit.concurrency + diff)
  }

  return globalLimit
}
