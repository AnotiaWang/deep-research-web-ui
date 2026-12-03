import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { diffReportBlocks } from '~/utils/report-diff'

function diff(previous: string, current: string) {
  return diffReportBlocks(previous, current).map((block) => [
    block.kind,
    'before' in block ? block.before.markdown.replace(/\n+$/, '') : null,
    'after' in block ? block.after.markdown.replace(/\n+$/, '') : null,
  ])
}

describe('report block diff', () => {
  it('handles empty and unchanged reports', () => {
    assert.deepEqual(diff('', '\n\n'), [])
    assert.deepEqual(diff('', 'First paragraph.'), [['added', null, 'First paragraph.']])
    assert.deepEqual(diff('Last paragraph.', ''), [['removed', 'Last paragraph.', null]])
    assert.deepEqual(diff('## Heading\n\nSame text.', '## Heading\n\nSame text.\n\n'), [
      ['unchanged', null, '## Heading'],
      ['unchanged', null, 'Same text.'],
    ])
  })

  it('localizes insertions, edits, and deletions between unchanged blocks', () => {
    const previous = '## Findings\n\nOld assessment.\n\n## Context\n\nDelete me.\n\n## End'
    const current =
      'Intro.\n\n## Findings\n\nNew assessment.\n\n## Context\n\n## End\n\nConclusion.'
    assert.deepEqual(diff(previous, current), [
      ['added', null, 'Intro.'],
      ['unchanged', null, '## Findings'],
      ['modified', 'Old assessment.', 'New assessment.'],
      ['unchanged', null, '## Context'],
      ['removed', 'Delete me.', null],
      ['unchanged', null, '## End'],
      ['added', null, 'Conclusion.'],
    ])
  })

  it('does not pair unrelated block types or ambiguous splits', () => {
    assert.deepEqual(diff('## Old heading', 'A new paragraph.'), [
      ['removed', '## Old heading', null],
      ['added', null, 'A new paragraph.'],
    ])
    assert.deepEqual(diff('One paragraph.', 'First paragraph.\n\nSecond paragraph.'), [
      ['removed', 'One paragraph.', null],
      ['added', null, 'First paragraph.'],
      ['added', null, 'Second paragraph.'],
    ])
  })

  it('aligns repeated content deterministically and keeps version-local block IDs', () => {
    const previous = 'Start.\n\nRepeat.\n\nRepeat.\n\nEnd.'
    const current = 'Start.\n\nRepeat.\n\nInserted.\n\nRepeat.\n\nEnd.'
    const changes = diffReportBlocks(previous, current)
    assert.deepEqual(
      changes.map(({ kind }) => kind),
      ['unchanged', 'unchanged', 'added', 'unchanged', 'unchanged'],
    )
    assert.deepEqual(
      changes.map((change) => 'after' in change && change.after.id),
      [0, 1, 2, 3, 4],
    )
    assert.deepEqual(diffReportBlocks(previous, current), changes)
  })

  it('normalizes line endings while preserving significant Markdown whitespace', () => {
    assert.deepEqual(diff('First\r\nsecond.\r\n', 'First\nsecond.\n'), [
      ['unchanged', null, 'First\nsecond.'],
    ])
    assert.deepEqual(diff('First  \nsecond.', 'First\nsecond.'), [
      ['modified', 'First  \nsecond.', 'First\nsecond.'],
    ])
    assert.deepEqual(diff('```js\n  x()\n```', '```js\nx()\n```'), [
      ['modified', '```js\n  x()\n```', '```js\nx()\n```'],
    ])
  })

  it('keeps a table and a fenced GenUI spec atomic', () => {
    const table = '| Metric |\n| --- |\n| 1 |'
    const spec = '```spec\n{"value":1}\n```'
    const changes = diffReportBlocks(
      `${table}\n\n${spec}`,
      `${table}\n\n${spec}`.replaceAll('1', '2'),
    )
    assert.deepEqual(
      changes.map(({ kind }) => kind),
      ['modified', 'modified'],
    )
    assert.deepEqual(
      changes.map((change) => 'after' in change && change.after.token.type),
      ['table', 'code'],
    )
  })

  it('uses ordered unique anchors when a long report exceeds the alignment budget', () => {
    const repeated = Array.from({ length: 520 }, () => 'Repeated item.').join('\n\n')
    const previous = `Start.\n\nOld.\n\n${repeated}\n\nUnique anchor.\n\n${repeated}\n\nOld end.`
    const current = `Start.\n\nExtra finding.\n\nNew.\n\n${repeated}\n\nUnique anchor.\n\n${repeated}\n\nNew end.`
    const changes = diffReportBlocks(previous, current)
    assert.equal(changes[0]?.kind, 'unchanged')
    assert.ok(
      changes.some(
        (block) => block.kind === 'unchanged' && block.after.markdown.trim() === 'Unique anchor.',
      ),
    )
    assert.deepEqual(
      changes.filter(({ kind }) => kind !== 'unchanged').map(({ kind }) => kind),
      ['removed', 'added', 'added', 'modified'],
    )
  })
})
