import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  learningsSignature,
  splitMarkdownBlocks,
  splitStreamingMarkdownBlocks,
} from '../app/utils/markdown.ts'

describe('Markdown citation signatures', () => {
  it('ignores array identity and metadata that cannot affect the rendered links', () => {
    const source = { url: 'https://example.com/a', title: '', learning: 'Original evidence' }
    const updated = { ...source, title: source.url, learning: 'New evidence' }
    assert.equal(learningsSignature([source]), learningsSignature([updated]))
  })

  it('detects append, removal, reorder, and changes before the last source', () => {
    const first = { url: 'https://example.com/a', title: 'A' }
    const middle = { url: 'https://example.com/b', title: 'B' }
    const last = { url: 'https://example.com/c', title: 'C' }
    const signature = learningsSignature([first, middle, last])
    for (const changed of [
      [first, middle, last, first],
      [first, last],
      [middle, first, last],
      [first, { ...middle, title: 'New title' }, last],
      [first, { ...middle, url: 'https://example.com/new' }, last],
    ]) {
      assert.notEqual(learningsSignature(changed), signature)
    }
  })
})

describe('incremental Markdown blocks', () => {
  it('agrees with the full lexer after each delta, including partially typed syntax', () => {
    const report = [
      '# Summary\nA result [1].',
      'Another paragraph with ~~strikethrough~~ and [a link](https://example.com).',
      'Setext heading\n---',
      '正文新段落',
      'Header | Value\n--- | ---\nA | B',
      '- [x] First\n\n  Continued paragraph [1]\n- Second\n  - Nested',
      '> One line\nlazy continuation\n>\n> Another paragraph',
      '    indented code',
      '```md\n# Not a heading\n\nInside a fence.\n```',
      '```spec\n{"op":"add","path":"/root","value":"card"}\n```',
      '<!-- A comment\n\n## Still in the comment\n-->',
      '### Read more\n\n[Earlier reference][ref] and [002].',
      'Text between the link and the definition.',
      '[ref]: <https://example.com/ref> "Reference title"',
      '> [002]: https://example.com/second',
      'End.',
    ].join('\n\n')

    for (const unit of [report, report.replaceAll('\n', '\r\n')]) {
      let state = splitStreamingMarkdownBlocks('')
      for (let end = 1; end <= unit.length; end++) {
        const source = unit.slice(0, end)
        state = splitStreamingMarkdownBlocks(source, state)
        assert.deepEqual(state.blocks, splitMarkdownBlocks(source), `delta at offset ${end}`)
      }
    }
  })

  it('reuses the earlier block objects on append and re-lexes a growing tail', () => {
    const first = splitStreamingMarkdownBlocks('First [1].\n\nSecond [2].\n\nThird\n')
    const next = splitStreamingMarkdownBlocks(`${first.source}continued`, first)
    assert.ok(first.resumeOffset > 0)
    assert.strictEqual(next.blocks[0], first.blocks[0])
    assert.strictEqual(next.blocks[1], first.blocks[1])
    assert.notStrictEqual(next.blocks[2], first.blocks[2])
    assert.deepEqual(next.blocks, splitMarkdownBlocks(next.source))
    assert.strictEqual(splitStreamingMarkdownBlocks(next.source, next), next)
  })

  it('invalidates earlier inline tokens when a definition appears in the suffix', () => {
    const first = splitStreamingMarkdownBlocks('First [1].\n\nSecond prose.\n\n## Details\n')
    const next = splitStreamingMarkdownBlocks(`${first.source}\n[1]: https://example.com`, first)
    assert.ok(first.resumeOffset > 0)
    assert.equal(next.resumeOffset, 0)
    assert.notEqual(next.definitions, first.definitions)
    assert.notStrictEqual(next.blocks[0], first.blocks[0])
    assert.deepEqual(next.blocks, splitMarkdownBlocks(next.source))

    const revisedSource = next.source.replace('https://example.com', 'https://example.org')
    const revised = splitStreamingMarkdownBlocks(revisedSource, next)
    assert.notEqual(revised.definitions, next.definitions)
    assert.deepEqual(revised.blocks, splitMarkdownBlocks(revisedSource))
  })

  it('restarts on replacement and recomputes the zero-based IDs', () => {
    const first = splitStreamingMarkdownBlocks('Repeated.\n\nRepeated.\n\n## Next\n')
    const revisedSource = `Inserted.\n\n${first.source}`
    const revised = splitStreamingMarkdownBlocks(revisedSource, first)
    assert.deepEqual(revised.blocks, splitMarkdownBlocks(revisedSource))
    assert.deepEqual(
      revised.blocks.map(({ id }) => id),
      [0, 1, 2, 3],
    )
    assert.notStrictEqual(revised.blocks[1], first.blocks[0])
  })
})
