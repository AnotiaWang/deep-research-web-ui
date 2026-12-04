import { z } from 'zod'
import {
  finalizeLearningsFromSearchResults,
  type LearningAnchorFailure,
} from '~~/shared/utils/search-learning'
import type { WebSearchResult } from '~~/shared/types/types'

export const searchAssessmentSchema = z.object({
  reason: z.enum([
    'verified',
    'no_results',
    'already_extracted',
    'irrelevant',
    'no_findings',
    'unmatched_sources',
    'unmatched_quotes',
  ]),
  resultsCount: z.number().int().nonnegative(),
  relevantCount: z.number().int().nonnegative(),
  findingsCount: z.number().int().nonnegative(),
  verifiedCount: z.number().int().nonnegative(),
  extractionRetried: z.boolean(),
})

export type SearchAssessment = z.infer<typeof searchAssessmentSchema>

/** Relevance is model-assessed; source, excerpt, and anchor matching are deterministic. */
export function assessSearchLearnings(
  drafts: Parameters<typeof finalizeLearningsFromSearchResults>[0],
  results: WebSearchResult[],
  relevantUrls: string[],
  extractionRetried = false,
) {
  const relevant = results.filter((item) => relevantUrls.includes(item.url))
  const anchorFailures: LearningAnchorFailure[] = []
  const candidates = finalizeLearningsFromSearchResults(drafts, relevant, undefined, (failure) => {
    anchorFailures.push(failure)
  })
  const learnings = candidates.filter((item) => !!item.evidence)
  const assessment: SearchAssessment = {
    reason: learnings.length
      ? 'verified'
      : !results.length
        ? 'no_results'
        : relevantUrls.length && !relevant.length
          ? 'unmatched_sources'
          : !relevant.length
            ? 'irrelevant'
            : !drafts?.some((item) => item.learning?.trim())
              ? 'no_findings'
              : !candidates.length
                ? 'unmatched_sources'
                : 'unmatched_quotes',
    resultsCount: new Set(results.map((item) => item.url)).size,
    relevantCount: new Set(relevant.map((item) => item.url)).size,
    findingsCount: drafts?.length ?? 0,
    verifiedCount: learnings.length,
    extractionRetried,
  }
  return { learnings, assessment, anchorFailures }
}

const failurePriority = [
  'unmatched_quotes',
  'unmatched_sources',
  'no_findings',
  'irrelevant',
  'already_extracted',
  'no_results',
] as const

/** Keep the initial result/relevance counts; pass the final deduplicated verified count. */
export function mergeSearchAssessments(
  initial: SearchAssessment,
  subsequent: readonly SearchAssessment[],
  verifiedCount: number,
): SearchAssessment {
  const passes = [initial, ...subsequent]
  return {
    ...initial,
    reason: verifiedCount
      ? 'verified'
      : (failurePriority.find((reason) => passes.some((pass) => pass.reason === reason)) ??
        'no_findings'),
    findingsCount: passes.reduce((count, pass) => count + pass.findingsCount, 0),
    verifiedCount,
    extractionRetried: passes.some((pass) => pass.extractionRetried),
  }
}
