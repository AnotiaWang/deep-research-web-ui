import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assessSearchLearnings,
  mergeSearchAssessments,
  searchAssessmentSchema,
} from '../shared/utils/search-assessment.ts'
import { deduplicateLearnings } from '../shared/utils/research-learning.ts'
import { searchQueryGuidance } from '../shared/utils/search-plan.ts'
import { createWebSearch } from '../lib/core/web-search.ts'

const source = { url: 'https://example.com', content: 'A sufficiently long source excerpt.' }
const finding = { url: source.url, learning: 'A finding', quote: source.content }

describe('search evidence diagnostics', () => {
  it('distinguishes empty results, irrelevant sources, empty findings and mismatched URLs', () => {
    assert.equal(assessSearchLearnings([], [], []).assessment.reason, 'no_results')
    assert.equal(assessSearchLearnings([finding], [source], []).assessment.reason, 'irrelevant')
    assert.equal(assessSearchLearnings([], [source], [source.url]).assessment.reason, 'no_findings')
    assert.equal(
      assessSearchLearnings([{ ...finding, url: 'https://other.com' }], [source], [source.url])
        .assessment.reason,
      'unmatched_sources',
    )
  })
  it('keeps deterministic excerpt matching and records verified counts', () => {
    const success = assessSearchLearnings([finding], [source], [source.url])
    assert.equal(success.learnings.length, 1)
    assert.equal(success.assessment.reason, 'verified')
    assert.equal(success.assessment.verifiedCount, 1)
    const failed = assessSearchLearnings(
      [{ ...finding, quote: 'Translated or fabricated excerpt' }],
      [source],
      [source.url],
      true,
    )
    assert.equal(failed.assessment.reason, 'unmatched_quotes')
    assert.equal(failed.assessment.extractionRetried, true)
    assert.equal(failed.learnings.length, 0)
  })
  it('does not count model-invented relevant URLs as actual relevant results', () => {
    assert.equal(
      assessSearchLearnings([finding], [source], ['https://other.com']).assessment.relevantCount,
      0,
    )
  })

  it('reports missing anchors for repair even when other findings pass', () => {
    const unsupported = { ...finding, learning: 'The increase was 15%.' }
    const failed = assessSearchLearnings([unsupported], [source], [source.url])
    assert.equal(failed.assessment.reason, 'unmatched_quotes')
    assert.deepEqual(failed.learnings, [])
    assert.deepEqual(failed.anchorFailures, [
      { url: source.url, draftIndex: 0, missingAnchors: ['15%'] },
    ])

    const mixed = assessSearchLearnings([finding, unsupported], [source], [source.url])
    assert.equal(mixed.assessment.reason, 'verified')
    assert.equal(mixed.assessment.verifiedCount, 1)
    assert.equal(mixed.anchorFailures[0]?.draftIndex, 1)
    assert.equal('anchorFailures' in mixed.assessment, false)
  })
})

describe('mergeSearchAssessments', () => {
  it('keeps initial SERP counts and counts only retained evidence as verified', () => {
    const otherSources = Array.from({ length: 4 }, (_, index) => ({
      url: `https://example.com/${index}`,
      content: '',
    }))
    const initial = assessSearchLearnings(
      [finding],
      [source, ...otherSources],
      [source.url, otherSources[0].url],
    )
    const page = { ...source, sourceType: 'page' as const }
    const afterRead = assessSearchLearnings(
      [finding, { ...finding, learning: 'Unsupported: 15%.' }],
      [page],
      [source.url],
    )
    const repair = assessSearchLearnings(
      [{ ...finding, learning: 'Separately supported qualitative detail.' }],
      [page],
      [source.url],
      true,
    )
    const retained = deduplicateLearnings([
      ...initial.learnings,
      ...afterRead.learnings,
      ...repair.learnings,
    ])
    assert.equal(retained[0]?.evidence?.sourceType, 'page')
    const merged = mergeSearchAssessments(
      initial.assessment,
      [afterRead.assessment, repair.assessment],
      retained.length,
    )
    assert.deepEqual(searchAssessmentSchema.parse(merged), {
      reason: 'verified',
      resultsCount: 5,
      relevantCount: 2,
      findingsCount: 4,
      verifiedCount: 2,
      extractionRetried: true,
    })
    assert.equal(initial.assessment.findingsCount, 1)
  })

  it('preserves actionable failures and handles a single pass without changing it', () => {
    const initial = assessSearchLearnings(
      [{ ...finding, quote: 'Not present' }],
      [source],
      [source.url],
    ).assessment
    const empty = assessSearchLearnings([], [], [], true).assessment
    assert.deepEqual(mergeSearchAssessments(initial, [], 0), initial)
    assert.deepEqual(mergeSearchAssessments(initial, [empty], 0), {
      ...initial,
      extractionRetried: true,
    })
  })
})

describe('provider-aware search syntax', () => {
  it('advertises only confirmed operator support and keeps provider identity on bound searches', () => {
    for (const provider of ['firecrawl', 'google-pse', 'tavily', 'crw'] as const) {
      assert.equal(createWebSearch({ provider }).provider, provider)
    }
    assert.match(searchQueryGuidance('firecrawl'), /filetype:/)
    assert.match(searchQueryGuidance('google-pse'), /OR between closely related alternatives/)
    assert.match(searchQueryGuidance('tavily'), /Advanced operators are not confirmed/)
    assert.match(searchQueryGuidance('crw'), /Advanced operators are not confirmed/)
    assert.match(searchQueryGuidance(), /exact identifier text/)
  })
})
