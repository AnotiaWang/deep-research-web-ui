import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  escapePromptAttribute,
  finalizeLearningsFromSearchResults,
  type LearningAnchorFailure,
} from '../shared/utils/search-learning.ts'
import { deduplicateLearnings } from '../shared/utils/research-learning.ts'

describe('finalizeLearningsFromSearchResults', () => {
  const results = [
    { url: 'https://example.com/a', title: 'A' },
    { url: 'https://example.com/b', title: 'B' },
  ]

  it('keeps only learnings whose URL is in the search results', () => {
    assert.deepEqual(
      finalizeLearningsFromSearchResults(
        [
          { url: 'https://example.com/a', learning: ' Fact A ' },
          { url: 'https://hallucinated.example/x', learning: 'Fake' },
          { url: 'https://example.com/b', learning: 'Fact B' },
          { url: 'https://example.com/a', learning: '   ' },
        ],
        results,
      ),
      [
        { url: 'https://example.com/a', learning: 'Fact A', title: 'A' },
        { url: 'https://example.com/b', learning: 'Fact B', title: 'B' },
      ],
    )
  })

  it('returns an empty list when learnings are missing', () => {
    assert.deepEqual(finalizeLearningsFromSearchResults(undefined, results), [])
  })

  it('saves only excerpts matched against retrieved source content', () => {
    const source = {
      url: 'https://example.com/a',
      title: 'A',
      content: 'The current price\nis 12 per month.',
      sourceType: 'page' as const,
    }
    const findings = finalizeLearningsFromSearchResults(
      [
        { url: source.url, learning: 'Price is 12', quote: 'The current price is 12 per month.' },
        { url: source.url, learning: 'Unsupported', quote: 'The current price is 99 per month.' },
      ],
      [source],
      '2026-09-07T00:00:00Z',
    )
    assert.deepEqual(findings[0].evidence, {
      excerpt: 'The current price is 12 per month.',
      sourceType: 'page',
      retrievedAt: '2026-09-07T00:00:00Z',
    })
    assert.equal(findings[1].evidence, undefined)
  })

  it('prefers matching full-page evidence while preserving snippet-only attribution', () => {
    const url = 'https://example.com/shared'
    const commonQuote = 'The project started in May.'
    const snippetQuote = 'Only in the snippet.'
    const findings = finalizeLearningsFromSearchResults(
      [
        { url, learning: 'May start date', quote: commonQuote },
        { url, learning: 'Snippet-only fact', quote: snippetQuote },
      ],
      [
        { url, content: `${commonQuote} ${snippetQuote}`, sourceType: 'search-result' },
        { url, content: `The full report confirms: ${commonQuote}`, sourceType: 'page' },
      ],
    )
    assert.deepEqual(
      findings.map(({ evidence }) => evidence?.sourceType),
      ['page', 'search-result'],
    )
  })

  it('reports anchors absent from the excerpt even when they appear elsewhere in the same page', () => {
    const url = results[0].url
    const table = 'Cloud requirements: 24 vCPUs and 64 GB of RAM.'
    const runtime = 'The tool requires Node.js 18+ to run.'
    const failures: LearningAnchorFailure[] = []
    const findings = finalizeLearningsFromSearchResults(
      [
        { url, quote: table, learning: 'RTX 4090 24 GB runs 70B models at 40–60 tok/s.' },
        { url, quote: runtime, learning: 'Node.js 18+; 100,000 stars and CVE-2026-25253.' },
        { url, quote: runtime, learning: 'Requires Node.js 18 or later.' },
      ],
      [
        {
          url,
          content: `${table}\n${runtime}\n4090 24 GB 70B 40–60 tok/s, 100,000 stars, CVE-2026-25253.`,
        },
      ],
      undefined,
      (failure) => failures.push(failure),
    )
    assert.deepEqual(failures, [
      { url, draftIndex: 0, missingAnchors: ['4090', '24 GB', '70B', '40-60 tok/s'] },
      { url, draftIndex: 1, missingAnchors: ['CVE-2026-25253', '100,000'] },
    ])
    assert.equal(findings[0]?.evidence, undefined)
    assert.equal(findings[1]?.evidence, undefined)
    assert.equal(findings[2]?.evidence?.excerpt, runtime)
  })

  it('matches equivalent bilingual amounts, units, ranges, and identifier forms', () => {
    const cases = [
      ['The repository has 100,000 stars.', '仓库有 10 万颗星。'],
      ['The repository has 100k stars.', '仓库有十万颗星。'],
      ['Capacity is 24 gigabytes.', '容量为 ２４ 吉字节。'],
      ['Throughput was 40–60 tokens per second.', '每秒 40 至 60 个词元。'],
      ['The cost rose 15 percent to USD 120,000.', '上涨百分之 15，达到 12 万美元。'],
      ['The reported price is CNY 120,000.', '价格为人民币 12 万元。'],
      ['The price is $123.45.', '价格为 0.012345 万美元。'],
      ['Fixes cve-2026-25253 in version 1.2.3-rc.1.', '修复 CVE-2026-25253，版本 v1.2.3-rc.1。'],
      ['Version 18 or later is required.', '需要版本 18 及以上。'],
      ['At least one variant was described.', 'Pi 5 系列至少描述了一个变体。'],
    ] as const
    for (const [quote, learning] of cases) {
      const url = results[0].url
      const [finding] = finalizeLearningsFromSearchResults(
        [{ url, quote, learning }],
        [{ url, content: quote }],
      )
      assert.equal(finding?.evidence?.excerpt, quote, learning)
    }
  })

  it('matches bilingual prices, bandwidth and context sizes next to rate and option slashes', () => {
    const url = results[0].url
    const cases = [
      ['Pro plan costs $20/month', 'Pro 方案每月 20 美元'],
      ['Includes 100GB/month bandwidth', '包含每月 100 GB 带宽'],
      ['Supports 128K / 256K context', '支持 128K 上下文'],
      ['API costs $5 / 1M tokens', 'API 价格为每百万 tokens 5 美元'],
    ]
    for (const [quote, learning] of cases) {
      const [finding] = finalizeLearningsFromSearchResults(
        [{ url, quote, learning }],
        [{ url, content: quote }],
      )
      assert.equal(finding?.evidence?.excerpt, quote, learning)
    }
  })

  it('rejects an unsupported monthly price even when both prices use a slash', () => {
    const url = results[0].url
    const quote = 'Pro plan costs $20/month'
    const failures: LearningAnchorFailure[] = []
    const [finding] = finalizeLearningsFromSearchResults(
      [{ url, quote, learning: 'Pro 方案每月 $999/month' }],
      [{ url, content: quote }],
      undefined,
      (failure) => failures.push(failure),
    )
    assert.equal(finding?.evidence, undefined)
    assert.deepEqual(failures, [{ url, draftIndex: 0, missingAnchors: ['$999'] }])
  })

  it('distinguishes yuan prices from Chinese words that start with 元', () => {
    const url = results[0].url
    const cases = [
      ['This contains 1,000 elements.', '包含 1000 元素。', true],
      ['New Year’s Day in 2026.', '2026 元旦。', true],
      ['The kit includes 1,000 components.', '包含 1000 元件。', true],
      ['This contains 1,000 elements.', '费用为 1000 元。', false],
      ['The price is 20 CNY.', '费用为 20 元。', true],
      ['The price is 50 USD.', '费用为 50 美元。', true],
      ['The price is 100,000 CNY.', '费用为 10 万元。', true],
    ] as const
    for (const [quote, learning, verified] of cases) {
      const [finding] = finalizeLearningsFromSearchResults(
        [{ url, quote, learning }],
        [{ url, content: quote }],
      )
      assert.equal(finding?.evidence?.excerpt, verified ? quote : undefined, learning)
    }
  })

  it('does not treat slash dates or either side of an unqualified fraction as an anchor', () => {
    const url = results[0].url
    const quote = 'The release shipped in January; half of the sample met the criteria.'
    for (const learning of [
      'The release shipped on 2026/1/5.',
      'The release shipped on 1/5/2026.',
      'The share was 1/2.',
      'The share was 1000 / 2000.',
    ]) {
      const [finding] = finalizeLearningsFromSearchResults(
        [{ url, quote, learning }],
        [{ url, content: quote }],
      )
      assert.equal(finding?.evidence?.excerpt, quote, learning)
    }
  })

  it('does not confuse neighboring numbers, distinct units, currencies, or versions', () => {
    const cases = [
      ['The reported increase was 115%.', 'The reported increase was 15%.'],
      ['This used 24 vCPUs and 64 GB.', 'This used 24 GB.'],
      ['Measured a transfer rate of 24 GB/s.', 'Capacity is 24 GB.'],
      ['The price was EUR 100,000.', 'The price was USD 100,000.'],
      ['The price was USD 100,000.01.', 'The price was USD 100,000.02.'],
      ['The value was 15 percentage points.', 'The value was 15%.'],
      ['40 requests completed. The other test reached 60 tok/s.', 'Throughput was 40–60 tok/s.'],
      ['Confirmed CVE-2026-252530.', 'Confirmed CVE-2026-25253.'],
      ['The SDK requires version 1.2.30.', 'SDK v1.2.3 is required.'],
      ['The tool requires Node.js 18.', 'The tool requires Node.js 18+.'],
    ] as const
    for (const [quote, learning] of cases) {
      const url = results[0].url
      const [finding] = finalizeLearningsFromSearchResults(
        [{ url, quote, learning }],
        [{ url, content: quote }],
      )
      assert.equal(finding?.evidence, undefined, learning)
    }
  })

  it('deduplicates repeated facts without losing other facts or evidence', () => {
    const evidence = {
      excerpt: 'The current price is 12.',
      sourceType: 'page' as const,
      retrievedAt: '2026-09-07',
    }
    const findings = deduplicateLearnings([
      { url: 'a', learning: 'Price is 12', evidence },
      { url: 'a', learning: 'Supports local deployment' },
      { url: 'a', learning: 'Price is 12' },
    ])
    assert.equal(findings.length, 2)
    assert.deepEqual(findings[0].evidence, evidence)
  })
})

describe('escapePromptAttribute', () => {
  it('escapes quotes and ampersands for prompt attributes', () => {
    assert.equal(
      escapePromptAttribute('https://example.com/q?a=1&b="x"'),
      'https://example.com/q?a=1&amp;b=&quot;x&quot;',
    )
  })
})
