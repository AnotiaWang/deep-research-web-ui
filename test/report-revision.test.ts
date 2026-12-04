import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  findCitedReportBlocks,
  findReportBlocksForPatch,
  applyReportRevision,
  appendReportSources,
  ReportRevisionValidationError,
  validateReportRevision,
} from '../shared/utils/report-revision.ts'

describe('targeted report revisions', () => {
  const report =
    '# Report\n\nThe price is 10 [1].\n\nUnrelated fact [2].\n\n| Plan | Price |\n| --- | --- |\n| Basic | 10 [1] |\n\n```txt\nexample [1]\n```\n\n## Sources\n\n1. [Source](https://example.com)\n'

  it('selects cited paragraphs and whole tables, excluding code and sources', () => {
    const blocks = findCitedReportBlocks(report, 1)
    assert.equal(blocks.length, 2)
    assert.match(blocks[0].markdown, /^The price/)
    assert.match(blocks[1].markdown, /^\| Plan/)
    assert.deepEqual(findCitedReportBlocks(report, 11), [])
  })

  it('preserves all unrelated text and citation numbering', () => {
    const blocks = findCitedReportBlocks(report, 1)
    const { markdown: updated } = applyReportRevision(
      report,
      blocks,
      {
        patches: blocks.map((block) => ({
          id: block.id,
          markdown: block.markdown.replaceAll('10 [1]', '12 [3]'),
        })),
      },
      3,
    )
    assert.equal(updated, report.replaceAll('10 [1]', '12 [3]'))
  })

  it('preserves Windows line endings in imported reports', () => {
    const imported = report.replaceAll('\n', '\r\n')
    const blocks = findCitedReportBlocks(imported, 1)
    const { markdown: revised } = applyReportRevision(
      imported,
      blocks,
      {
        patches: blocks.map((block) => ({
          id: block.id,
          markdown: block.markdown.replaceAll('10 [1]', '12 [3]'),
        })),
      },
      3,
    )
    assert.equal(revised, imported.replaceAll('10 [1]', '12 [3]'))
  })

  it('rejects missing blocks, unknown IDs, duplicated IDs and invalid citations atomically', () => {
    const blocks = findCitedReportBlocks(report, 1)
    const patches = blocks.map((block) => ({ id: block.id, markdown: 'Price 12 [3].' }))
    for (const invalid of [
      patches.slice(0, 1),
      [...patches, patches[0]],
      [{ id: 999, markdown: 'Bad [3]' }, patches[1]],
      patches.map((patch) => ({ ...patch, markdown: 'Invented [99]' })),
      patches.map((patch) => ({ ...patch, markdown: 'No source' })),
    ]) {
      assert.throws(() => applyReportRevision(report, blocks, { patches: invalid }, 3))
    }
    assert.match(report, /The price is 10/)
  })

  it('selects explicit headings and their body without implicitly selecting nested headings', () => {
    const original = [
      '# Four products',
      'Four products are compared.',
      'A second intro paragraph.',
      '## Four use cases',
      'Overview [1].',
      '### Setup',
      'Setup [1].',
      '### Plan',
      'Plan [1].',
      '## Other',
      'Other [1].',
    ].join('\r\n\r\n')
    const selected = findReportBlocksForPatch(original, {
      headingQueries: ['# Four products', '## FOUR USE CASES', 'Setup'],
    })
    assert.deepEqual(
      selected.map(({ id, end, markdown }) => {
        assert.equal(original.slice(id, end), markdown)
        return markdown.trim()
      }),
      [
        '# Four products',
        'Four products are compared.',
        '## Four use cases',
        'Overview [1].',
        '### Setup',
        'Setup [1].',
        'Plan [1].',
      ],
    )
    const replacements = new Map([
      ['# Four products', '# Five products'],
      ['Four products are compared.', 'Five products are compared.'],
      ['## Four use cases', '## Five use cases'],
    ])
    const patches = selected.map(({ id, markdown }) => ({
      id,
      markdown: replacements.get(markdown.trim()) ?? markdown,
    }))
    const result = applyReportRevision(original, selected, { patches }, 1, {
      allowUncitedBlocks: true,
    })
    assert.equal(result.markdown, original.replaceAll('Four', 'Five'))
    assert.deepEqual(result.changedBlockIds, [0, 1, 3])
  })

  it('can include an existing intro and keeps explicit targets under the 40-block limit', () => {
    const original = [
      '# Report',
      'An intro.',
      '## Long section',
      ...Array.from({ length: 42 }, (_, index) => `Fact ${index} [1].`),
      '## Late section',
      'A late fact [1].',
    ].join('\n\n')
    const blocks = findReportBlocksForPatch(original, {
      headingQueries: ['Long section', 'Late section'],
      includeDocumentIntro: true,
    })
    assert.equal(blocks.length, 40)
    assert.deepEqual(
      [blocks[0], blocks[1], blocks[2], blocks[39]].map((block) => block?.markdown.trim()),
      ['# Report', 'An intro.', '## Long section', '## Late section'],
    )
    assert.deepEqual(
      findReportBlocksForPatch('Legacy intro.\n\n## Section\n\nBody.', {
        includeDocumentIntro: true,
      }).map((block) => block.markdown.trim()),
      ['Legacy intro.'],
    )
    assert.equal(
      findReportBlocksForPatch('# Report\n\n## Section\n\nBody.', {
        headingQueries: ['Report'],
      }).length,
      1,
    )
    assert.deepEqual(findReportBlocksForPatch(original, { headingQueries: ['missing'] }), [])
  })

  it('does not select the report intro when the local heading is a substring of the H1', () => {
    const markdown = '# Q1 Revenue Review\n\nReport intro.\n\n## Revenue\n\nQuarterly revenue [1].'
    assert.deepEqual(
      findReportBlocksForPatch(markdown, { headingQueries: ['Revenue'] }).map(({ markdown }) =>
        markdown.trim(),
      ),
      ['## Revenue', 'Quarterly revenue [1].'],
    )
  })

  it('exempts only the citation requirement for a single heading at the original level', () => {
    const original = 'An original heading\r\n===================\r\n'
    const [heading] = findReportBlocksForPatch(original, {
      headingQueries: ['An original heading'],
    })
    const patches = (markdown: string) => ({ patches: [{ id: heading!.id, markdown }] })
    assert.equal(
      applyReportRevision(original, [heading!], patches('# A new heading'), 1).markdown,
      '# A new heading\r\n',
    )
    const indented = '  # Indented title\r\n\r\nLegacy intro.'
    const [indentedHeading, intro] = findReportBlocksForPatch(indented, {
      headingQueries: ['Indented title'],
    })
    assert.deepEqual(
      applyReportRevision(
        indented,
        [indentedHeading!, intro!],
        {
          patches: [
            { id: indentedHeading!.id, markdown: '# Indented title' },
            { id: intro!.id, markdown: 'Updated intro.' },
          ],
        },
        1,
        { allowUncitedBlocks: true },
      ),
      { markdown: '  # Indented title\r\n\r\nUpdated intro.', changedBlockIds: [1] },
    )
    for (const replacement of ['New title as prose.', '## Wrong level', '# New\n\nAdded prose.']) {
      const { failedBlocks } = validateReportRevision(original, [heading!], patches(replacement), 1)
      assert.deepEqual(
        failedBlocks[0]?.issues.map(({ reason }) => reason),
        ['invalid_heading'],
      )
    }
    const { failedBlocks } = validateReportRevision(original, [heading!], patches('# New [2]'), 1)
    assert.equal(failedBlocks[0]?.issues[0]?.reason, 'out_of_range_citation')
  })

  it('reports failed blocks precisely and applies the batch only after the failed subset is fixed', () => {
    const original = 'Keep this [2].\n\nFirst [1].\n\nSecond [1].\n\nThird [1].'
    const [first, second, third] = findCitedReportBlocks(original, 1)
    const blocks = [first!, second!, third!]
    const patches = [
      { id: first!.id, markdown: 'First updated [1].' },
      { id: second!.id, markdown: 'Range [89]–[93] plus a separate citation [1].' },
      { id: third!.id, markdown: 'Missing evidence.' },
    ]
    const validation = validateReportRevision(original, blocks, { patches }, 93)
    assert.deepEqual(validation.validEdits, patches.slice(0, 1))
    assert.deepEqual(validation.failedBlocks, [
      {
        blockId: second!.id,
        rejectedMarkdown: patches[1]!.markdown,
        issues: [
          { reason: 'citation_range', invalidCitationNumbers: [], excerpt: patches[1]!.markdown },
        ],
      },
      {
        blockId: third!.id,
        rejectedMarkdown: patches[2]!.markdown,
        issues: [
          { reason: 'missing_citation', invalidCitationNumbers: [], excerpt: patches[2]!.markdown },
        ],
      },
    ])
    assert.throws(
      () => applyReportRevision(original, blocks, { patches }, 93),
      (error: unknown) =>
        error instanceof ReportRevisionValidationError &&
        error.failedBlocks.length === 2 &&
        error.message.includes(`Block ${second!.id}: citation_range`),
    )
    const repaired = validateReportRevision(
      original,
      [second!, third!],
      {
        patches: [
          { id: third!.id, markdown: 'Third updated [3].' },
          { id: second!.id, markdown: 'Second updated [89][93].' },
        ],
      },
      93,
    )
    assert.deepEqual(repaired.failedBlocks, [])
    assert.deepEqual(
      applyReportRevision(
        original,
        blocks,
        { patches: [...validation.validEdits, ...repaired.validEdits] },
        93,
      ),
      {
        markdown:
          'Keep this [2].\n\nFirst updated [1].\n\nSecond updated [89][93].\n\nThird updated [3].',
        changedBlockIds: [1, 2, 3],
      },
    )
    assert.throws(
      () => validateReportRevision(`X${original}`, blocks, { patches }, 93),
      /does not match the original report/,
    )
    assert.throws(
      () => validateReportRevision(original, blocks, { patches: patches.slice(1) }, 93),
      /exactly once/,
    )
  })

  it('distinguishes compact ranges, zero and out-of-range tags from numeric links', () => {
    const original = 'A supported fact [1].'
    const [block] = findCitedReportBlocks(original, 1)
    const validate = (markdown: string) =>
      validateReportRevision(original, [block!], { patches: [{ id: block!.id, markdown }] }, 5)
    const { failedBlocks } = validate(
      'Range [1-9], another [2]-[4], invalid [0], repeated [9], link [1-10](https://example.com).',
    )
    assert.deepEqual(
      failedBlocks[0]?.issues.map(({ reason, invalidCitationNumbers }) => ({
        reason,
        invalidCitationNumbers,
      })),
      [
        { reason: 'citation_range', invalidCitationNumbers: [] },
        { reason: 'out_of_range_citation', invalidCitationNumbers: ['0', '9'] },
      ],
    )
    assert.deepEqual(
      validate(
        'Independent [1][2], link [1-10](https://example.com).\n\nSupport [3]\n\n- [4] More support.',
      ).failedBlocks,
      [],
    )
  })

  it('appends safe source links with stable numbering', () => {
    const output = appendReportSources(
      report,
      [
        { url: 'https://example.com/new', title: 'A [new] source' },
        { url: 'javascript:alert(1)', title: 'Unsafe' },
      ],
      3,
    )
    assert.match(output, /3\. \[A \\\[new\\\] source\]/)
    assert.match(output, /4\. Unsafe$/)
    assert.equal(output.includes('javascript:'), false)
  })
})
