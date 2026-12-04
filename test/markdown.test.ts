import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  appendReportSources,
  createCitationHtml,
  escapeHtml,
  splitMarkdownBlocks,
  toSafeHttpUrl,
} from '../app/utils/markdown.ts'
import { markdownParser } from '../shared/utils/markdown-blocks.ts'

describe('safe Markdown helpers', () => {
  it('only allows HTTP URLs', () => {
    assert.equal(toSafeHttpUrl('https://example.com/source'), 'https://example.com/source')
    assert.equal(toSafeHttpUrl('http://example.com/source'), 'http://example.com/source')
    assert.equal(toSafeHttpUrl('javascript:alert(1)'), undefined)
    assert.equal(toSafeHttpUrl('data:text/html,malicious'), undefined)
    assert.equal(toSafeHttpUrl('/relative'), undefined)
  })

  it('escapes citation attributes and rejects unsafe links', () => {
    assert.equal(createCitationHtml('[1]', 'javascript:alert(1)', 'Unsafe'), '[1]')
    const html = createCitationHtml('[1]', 'https://example.com/?q="unsafe"', 'A "quoted" <title>')
    assert.match(
      html,
      /href="https:\/\/example\.com\/\?q=%22unsafe%22".*aria-label="\[1\] A &quot;quoted&quot; &lt;title&gt;"/,
    )
    assert.doesNotMatch(html, /\btitle=/)
  })

  it('escapes HTML when a thread title is passed to the print iframe', () => {
    assert.equal(escapeHtml('</title> A & B'), '&lt;/title&gt; A &amp; B')
  })
})

describe('report Markdown helpers', () => {
  it('keeps single tildes literal and parses double-tilde strikethrough with nested Markdown', () => {
    for (const raw of ['29~30 °C，预报气温范围为 21~30 °C', '18~23 °C、17~19 °C', '~single~']) {
      assert.equal(markdownParser.parse(raw), `<p>${raw}</p>\n`)
    }
    for (const [raw, html] of [
      ['~~deleted~~', '<del>deleted</del>'],
      ['~~old **bold** and 21~30~~', '<del>old <strong>bold</strong> and 21~30</del>'],
      ['29~30 ~~old~~ 21~30', '29~30 <del>old</del> 21~30'],
    ] as const) {
      assert.equal(markdownParser.parse(raw), `<p>${html}</p>\n`)
    }
  })

  it('leaves tildes in code, escaped delimiters, and inline triple delimiters untouched', () => {
    const code = '~single~ ~~double~~ ~~~triple~~~'
    assert.equal(markdownParser.parse(`\`${code}\``), `<p><code>${code}</code></p>\n`)
    assert.equal(
      markdownParser.parse(`\`\`\`md\n${code}\n\`\`\``),
      `<pre><code class="language-md">${code}\n</code></pre>\n`,
    )
    assert.equal(markdownParser.parse(`~~~\n${code}\n~~~`), `<pre><code>${code}\n</code></pre>\n`)
    assert.equal(
      markdownParser.parse(String.raw`\~~escaped~~ and \~\~also escaped\~\~`),
      '<p>~~escaped~~ and ~~also escaped~~</p>\n',
    )
    const triple = 'Text ~~~triple~~~ ~~~open~~ and ~~close~~~'
    assert.equal(markdownParser.parse(triple), `<p>${triple}</p>\n`)
  })

  it('splits blocks with the same inline tokens used for rendering', () => {
    const markdown = '29~30 °C\n\n29~30 ~~old **bold** and 21~30~~ 21~30'
    const blocks = splitMarkdownBlocks(markdown)
    const plain = blocks[0]?.token.tokens
    assert.deepEqual(
      plain?.map(({ type, raw }) => [type, raw]),
      [['text', '29~30 °C']],
    )
    const mixed = blocks[1]?.token.tokens
    assert.deepEqual(
      mixed?.map(({ type, raw }) => [type, raw]),
      [
        ['text', '29~30 '],
        ['del', '~~old **bold** and 21~30~~'],
        ['text', ' 21~30'],
      ],
    )
    const deleted = mixed?.[1]
    assert.equal(deleted?.type, 'del')
    assert.deepEqual(
      deleted.tokens.map(({ type, raw }) => [type, raw]),
      [
        ['text', 'old '],
        ['strong', '**bold**'],
        ['text', ' and 21~30'],
      ],
    )
    assert.equal(
      markdownParser.parser(blocks.map(({ token }) => token)),
      markdownParser.parse(markdown),
    )
  })

  it('keeps fenced code, lists, blockquotes and GFM tables as individual revision blocks', () => {
    const markdown = [
      '# Heading',
      'Line one\nline two.',
      '- First\n- Second',
      '| Key | Value |\n| --- | --- |\n| A | B |',
      '> A quote\n>\n> Second paragraph',
      '```md\n# Not a heading\n```',
    ].join('\r\n\r\n')
    const blocks = splitMarkdownBlocks(markdown)
    assert.deepEqual(
      blocks.map(({ id }) => id),
      [0, 1, 2, 3, 4, 5],
    )
    assert.deepEqual(
      blocks.map(({ token }) => token.type),
      ['heading', 'paragraph', 'list', 'table', 'blockquote', 'code'],
    )
    assert.equal(blocks[3]?.markdown.trimEnd(), '| Key | Value |\n| --- | --- |\n| A | B |')
  })

  it('resolves reference links before splitting and gives definitions no block ID', () => {
    assert.deepEqual(splitMarkdownBlocks(' \n\n'), [])
    const blocks = splitMarkdownBlocks('[example][url]\n\n[url]: https://example.com')
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0]?.token.tokens?.[0]?.type, 'link')
  })

  it('preserves sparse citation numbers and escapes source labels and unsafe links', () => {
    assert.equal(appendReportSources('Report  \n', []), 'Report  \n')
    assert.equal(
      appendReportSources(
        '# Report\n\nFindings [2] [15].\n\n',
        [
          { url: 'https://example.com/?q=(source)', title: 'A [title]\nnext', citationNumber: 2 },
          { url: 'javascript:alert(1)', title: '<unsafe>', citationNumber: 15 },
        ],
        '参考资料',
      ),
      '# Report\n\nFindings [2] [15].\n\n## 参考资料\n\n- [\\[2\\] A \\[title\\] next](<https://example.com/?q=(source)>)\n- \\[15\\] \\<unsafe\\>',
    )
  })

  it('keeps an existing source appendix when exporting a migrated report', () => {
    const markdown = '# Report\n\n## Sources\n\n1. [Original](https://example.com)'
    assert.equal(appendReportSources(markdown, [{ url: 'https://example.com' }]), markdown)
  })
})
