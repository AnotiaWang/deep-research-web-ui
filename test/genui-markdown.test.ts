import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { marked } from 'marked'
import {
  degradeSpecsInMarkdown,
  specToJsonlFence,
  specToMarkdown,
  validateGenUISpec,
} from '../shared/genui/index.ts'

const element = (type: string, props: object, children?: string[]) => ({ type, props, children })
const spec = (root: ReturnType<typeof element>, children = {}) => {
  const result = validateGenUISpec({ root: 'root', elements: { root, ...children } })
  assert.ok(result.ok)
  return result.spec
}
const render = (type: string, props: object) => specToMarkdown(spec(element(type, props)))

describe('GenUI Markdown degradation', () => {
  it('renders Stack and Grid in tree order without losing untitled or child citations', () => {
    const tree = spec(
      element('Stack', { title: 'Overview', citations: [1, 2] }, ['grid', 'note']),
      {
        grid: element('Grid', { citations: [3] }, ['metric']),
        metric: element('MetricCard', {
          label: 'Cost',
          value: '£42',
          unit: '/yr',
          delta: '-12%',
          note: 'Estimate',
          citations: [4],
        }),
        note: element('Callout', { body: 'Read carefully.' }),
      },
    )
    assert.equal(
      specToMarkdown(tree),
      '### Overview [1][2]\n\n[3]\n\n- **Cost**: £42/yr (-12%) — Estimate [4]\n\n> Read carefully.',
    )
  })

  it('renders MetricGrid tables with optional columns or falls back to child blocks', () => {
    const metric = element('MetricCard', { label: 'Cost|Year', value: '£42', citations: [1] })
    const metricWithNote = element('MetricCard', {
      label: 'Count',
      value: '3',
      delta: '+1',
      note: 'Sample\nsize',
    })
    assert.equal(
      specToMarkdown(spec(element('MetricGrid', { title: 'KPIs' }, ['a']), { a: metric })),
      '### KPIs\n\n| Metric | Value |\n| --- | --- |\n| Cost\\|Year | £42 [1] |',
    )
    const mixedMetrics = spec(element('MetricGrid', { subtitle: 'Last quarter' }, ['a', 'b']), {
      a: metric,
      b: metricWithNote,
    })
    const table = specToMarkdown(mixedMetrics)
    assert.match(table, /^Last quarter\n\n\| Metric \| Value \| Change \| Note \|/)
    assert.match(table, /^\| Count \| 3 \| \+1 \| Sample size \|$/m)
    const mixedChildren = spec(element('MetricGrid', {}, ['a', 'b']), {
      a: metric,
      b: element('Callout', { body: 'Comment' }),
    })
    assert.equal(specToMarkdown(mixedChildren), '- **Cost|Year**: £42 [1]\n\n> Comment')
  })

  it('renders an aligned GFM DataTable with escaped cells, missing values and per-row references', () => {
    const output = render('DataTable', {
      title: 'Comparison',
      caption: 'From the dataset',
      columns: [
        { key: 'label', label: 'Group | Cohort', align: 'left' },
        { key: 'total', label: 'Total', align: 'right' },
        { key: 'flag', label: 'Flag', align: 'center' },
      ],
      rows: [
        { cells: { label: 'A | B\nC', total: 0, flag: false }, citations: [2, 3] },
        { cells: { label: 'Other', total: null } },
      ],
      citations: [1],
    })
    assert.equal(
      output,
      [
        '### Comparison [1]',
        '',
        '| Group \\| Cohort | Total | Flag |',
        '| :--- | ---: | :---: |',
        '| A \\| B C | 0 | false [2][3] |',
        '| Other | — | — |',
        '',
        '*From the dataset*',
      ].join('\n'),
    )
    assert.ok(marked.lexer(output).some((token) => token.type === 'table'))
  })

  it('retains chart values, gaps, units and both chart and series citations', () => {
    assert.equal(
      render('ChartBlock', {
        title: 'Trend',
        chartType: 'line',
        categories: ['2024', '2025', '2026'],
        series: [
          { name: 'Baseline', values: [-1, 0], citations: [3] },
          { name: 'Measured', values: [2, null, 4] },
        ],
        unit: 'ms',
        citations: [1, 2],
      }),
      [
        '### Trend (ms) [1][2]',
        '',
        '| Category | Baseline [3] | Measured |',
        '| --- | --- | --- |',
        '| 2024 | -1 | 2 |',
        '| 2025 | 0 | — |',
        '| 2026 | — | 4 |',
      ].join('\n'),
    )
  })

  it('renders Timeline, ProsCons and Callout with evidence tails', () => {
    assert.equal(
      render('Timeline', {
        title: 'Rollout',
        citations: [1],
        items: [
          { date: 'Q1', title: 'Start', detail: 'Pilot', citations: [2] },
          { date: 'Q2', title: 'Release', citations: [3] },
        ],
      }),
      '### Rollout [1]\n\n- **Q1** — **Start**: Pilot [2]\n- **Q2** — **Release** [3]',
    )
    assert.equal(
      render('ProsCons', {
        prosLabel: 'Benefits',
        pros: [{ text: 'Quicker', detail: '10ms', citations: [2] }],
        cons: [{ text: 'Higher cost', citations: [3] }],
        citations: [1],
      }),
      '[1]\n\n**Benefits**\n\n- Quicker — 10ms [2]\n\n**Cons**\n\n- Higher cost [3]',
    )
    assert.equal(
      render('Callout', { title: 'Caveat', body: 'Sample size is small.', citations: [2] }),
      '> **Caveat** [2]\n> Sample size is small.',
    )
    assert.equal(render('Callout', { body: 'Untitled.', citations: [2] }), '> Untitled. [2]')
  })

  it('renders EntityCard and KeyValue links while keeping model text literal', () => {
    const profile = render('EntityCard', {
      name: 'Lab [A]',
      category: 'Research',
      summary: '<script>bad</script> [untrusted](https://example.com)',
      attributes: [{ label: 'Focus', value: 'Energy', citations: [2] }],
      url: 'https://example.com/(lab)',
      urlLabel: 'Website',
      citations: [1],
    })
    assert.equal(
      profile,
      '### Lab \\[A\\] (Research) [1]\n\n\\<script\\>bad\\</script\\> \\[untrusted\\](https://example.com)\n\n- **Focus**: Energy [2]\n\n[Website](https://example.com/%28lab%29)',
    )
    assert.equal(
      render('KeyValue', {
        title: 'Specs',
        items: [
          { label: 'Homepage', value: 'Lab A', url: 'https://example.com/lab', citations: [2] },
          { label: 'Status', value: 'Open' },
        ],
        citations: [1],
      }),
      '### Specs [1]\n\n- **Homepage**: [Lab A](https://example.com/lab) [2]\n- **Status**: Open',
    )
  })

  it('preserves normal Markdown verbatim, converts live specs and silently removes damaged specs', () => {
    const code = '````markdown\n```spec\nordinary example\n```\n````'
    const alive = specToJsonlFence(
      spec(element('Callout', { title: 'Result', body: 'Summary', citations: [1] })),
    )
    const broken = '```spec\n{"op":"add","path":"/root","value":\n```'
    const prefix = `Title\n\n${code}\n\n`
    const suffix = '\n\nNext paragraph\n'
    assert.equal(
      degradeSpecsInMarkdown(`${prefix}${alive}\n${suffix}${broken}\nFin.`),
      `${prefix}> **Result** [1]\n> Summary${suffix}Fin.`,
    )
    assert.equal(
      degradeSpecsInMarkdown(`One\r\n${alive.replaceAll('\n', '\r\n')}\r\nTwo`),
      'One\r\n\r\n> **Result** [1]\n> Summary\n\nTwo',
    )
    assert.equal(degradeSpecsInMarkdown(' \r\n\r\n'), ' \r\n\r\n')
    assert.equal(degradeSpecsInMarkdown('Intro\n````spec\nunfinished'), 'Intro\n')
  })
})
