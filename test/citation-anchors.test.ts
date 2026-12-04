import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createCitationHtml, parseCitationIndex } from '../app/utils/markdown.ts'

describe('citation anchors', () => {
  it('uses the one-based citation number, even when references repeat or skip numbers', () => {
    const html = ['[2]', '[15]', '[2]']
      .map((label) => createCitationHtml(label, 'https://example.com/evidence', 'Evidence'))
      .join('')
    assert.deepEqual(
      Array.from(html.matchAll(/data-citation-index="(\d+)"/g), (match) => match[1]),
      ['2', '15', '2'],
    )
    assert.match(
      html,
      /target="_blank" rel="noopener noreferrer" aria-label="\[15\] Evidence">\[15\]<\/a>/,
    )
    assert.doesNotMatch(html, /\btitle=/)
  })

  it('keeps padded labels while emitting a canonical numeric anchor', () => {
    const html = createCitationHtml('[007]', 'https://example.com/', 'Evidence')
    assert.match(html, /data-citation-index="7"/)
    assert.match(html, />\[007\]<\/a>/)
    assert.equal(parseCitationIndex('007'), 7)
  })

  it('rejects missing, non-decimal and out-of-range anchor indices', () => {
    for (const index of [
      undefined,
      null,
      '',
      '0',
      '-1',
      '1.5',
      '1e2',
      ' 1',
      '1\n',
      '9007199254740992',
    ]) {
      assert.equal(parseCitationIndex(index), undefined)
    }
    assert.equal(parseCitationIndex('9007199254740991'), Number.MAX_SAFE_INTEGER)
  })

  it('keeps unsafe URLs and invalid labels out of the citation markup', () => {
    assert.equal(createCitationHtml('[1]', 'javascript:alert(1)', 'Unsafe'), '[1]')
    assert.equal(createCitationHtml('[0]', 'https://example.com/', 'Invalid'), '[0]')
    assert.equal(createCitationHtml('<b>', 'https://example.com/', 'Invalid'), '&lt;b&gt;')
    assert.match(
      createCitationHtml('[1]', 'https://example.com/', 'A "quoted" <title>'),
      /aria-label="\[1\] A &quot;quoted&quot; &lt;title&gt;"/,
    )
  })
})
