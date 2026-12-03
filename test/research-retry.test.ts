import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hasResearchRetryEvidence, resolveResearchRetryQuery } from '../app/utils/research-retry.ts'

it('accepts evidence from descendants of the retried node, excluding other branches', () => {
  const result = { learnings: [{ url: 'https://example.com', learning: 'Verified finding' }] }
  assert.equal(hasResearchRetryEvidence({ '0-2': result }, '0-2'), true)
  assert.equal(hasResearchRetryEvidence({ '0-2-0': result }, '0-2'), true)
  assert.equal(hasResearchRetryEvidence({ '0': result, '0-20-0': result }, '0-2'), false)
})

describe('research retry query', () => {
  it('keeps the original combined query when retrying the root node', () => {
    assert.equal(
      resolveResearchRetryQuery('Initial Query: original topic', { id: '0', label: 'Start' }),
      'Initial Query: original topic',
    )
  })

  it('uses the node query when retrying a non-root node', () => {
    assert.equal(
      resolveResearchRetryQuery('Initial Query: original topic', {
        id: '0-1',
        label: 'specific follow-up',
      }),
      'specific follow-up',
    )
  })
})
