import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { extractReasoningPreview } from '~~/app/utils/reasoning-preview'

describe('extractReasoningPreview', () => {
  it('returns empty string for empty or undefined input', () => {
    assert.equal(extractReasoningPreview(undefined), '')
    assert.equal(extractReasoningPreview(''), '')
  })

  it('returns short text unchanged', () => {
    const text = 'Checking sources...\nComparing findings.'
    assert.equal(extractReasoningPreview(text), text)
  })

  it('keeps only the latest tail within maxChars for huge reasoning chains', () => {
    const prefix = 'A'.repeat(10_000)
    const tail = '\nFinal step: synthesize China hybrid work findings.'
    const result = extractReasoningPreview(prefix + tail, { maxChars: 200, maxLines: 8 })
    assert.ok(result.length <= 200)
    assert.ok(result.includes('Final step: synthesize China hybrid work findings.'))
  })

  it('limits output to the latest maxLines lines', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n')
    const result = extractReasoningPreview(lines, { maxChars: 1000, maxLines: 4 })
    assert.equal(result, 'Line 17\nLine 18\nLine 19\nLine 20')
  })

  it('drops partial leading line when truncated near a newline', () => {
    const text = 'truncated-prefix\nSecond full line\nThird full line'
    const result = extractReasoningPreview(text, { maxChars: 42, maxLines: 8 })
    assert.equal(result, 'Second full line\nThird full line')
  })
})
