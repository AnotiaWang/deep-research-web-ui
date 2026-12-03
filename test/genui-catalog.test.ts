import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { GenUIComponentName } from '../shared/genui/index.ts'
import {
  GENUI_COMPONENT_NAMES,
  GENUI_LIMITS,
  citationsSchema,
  genuiCatalog,
  parseSpecBlock,
  validateGenUISpec,
} from '../shared/genui/index.ts'

const minimalFixtures = {
  Stack: {},
  Grid: {},
  MetricGrid: {},
  MetricCard: { label: 'Cost', value: '42' },
  DataTable: { columns: [{ key: 'cost', label: 'Cost' }], rows: [{ cells: { cost: 42 } }] },
  ChartBlock: {
    title: 'Cost',
    chartType: 'bar',
    categories: ['A', 'B'],
    series: [{ name: 'Cost', values: [1, 0] }],
  },
  Timeline: {
    items: [
      { date: '2025', title: 'Start' },
      { date: '2026', title: 'Finish' },
    ],
  },
  ProsCons: { pros: [{ text: 'Fast' }], cons: [{ text: 'Costly' }] },
  Callout: { body: 'Verified result.' },
  EntityCard: { name: 'A', summary: 'An organization.' },
  KeyValue: { items: [{ label: 'Cost', value: '42' }] },
} satisfies Record<GenUIComponentName, object>

const completeFixtures = {
  Stack: { direction: 'horizontal', gap: 'lg', title: 'Results' },
  Grid: { columns: 3, gap: 'sm', title: 'Results' },
  MetricGrid: { columns: 4, title: 'Results', subtitle: 'Q1' },
  MetricCard: {
    ...minimalFixtures.MetricCard,
    unit: '/yr',
    delta: '-7',
    trend: 'down',
    tone: 'positive',
    note: 'Based on preliminary data',
  },
  DataTable: {
    title: 'Results',
    caption: 'Estimated',
    columns: [{ key: 'cost', label: 'Cost', align: 'right', sortable: false, format: 'currency' }],
    rows: [{ cells: { cost: 42 }, citations: [1, 1], highlight: true, unknown: 'strip me' }],
    defaultSort: { key: 'cost', direction: 'asc' },
  },
  ChartBlock: {
    ...minimalFixtures.ChartBlock,
    chartType: 'stacked-bar',
    series: [{ name: 'Cost', values: [1, 0], citations: [2] }],
    subtitle: 'Q1',
    unit: 'USD',
    yMin: 0,
    yMax: 50,
    showLegend: false,
  },
  Timeline: {
    title: 'Rollout',
    items: [
      { date: '2025', title: 'Start', detail: 'Pilot', status: 'completed', citations: [1] },
      { date: '2026', title: 'Finish', detail: 'Release', status: 'upcoming', citations: [2] },
    ],
  },
  ProsCons: {
    title: 'Trade-offs',
    prosLabel: 'Strengths',
    consLabel: 'Limitations',
    pros: [{ text: 'Fast', detail: '10 ms', citations: [1] }],
    cons: [{ text: 'Costly', detail: '£42', citations: [2] }],
  },
  Callout: { title: 'Caveat', body: 'Verified result.', tone: 'warning' },
  EntityCard: {
    ...minimalFixtures.EntityCard,
    category: 'Research lab',
    url: 'https://example.com/a',
    urlLabel: 'Website',
    attributes: [{ label: 'Location', value: 'London', citations: [1] }],
    tags: ['Open source'],
  },
  KeyValue: {
    title: 'Characteristics',
    layout: 'two-column',
    items: [
      { label: 'Cost', value: '42', mono: true, url: 'http://example.com/cost', citations: [2] },
    ],
  },
} satisfies Record<GenUIComponentName, object>

const callout = { type: 'Callout', props: { body: 'A finding' } }
const stack = (...children: string[]) => ({ type: 'Stack', props: {}, children })
const components = genuiCatalog.data.components

describe('GenUI catalog', () => {
  it('accepts minimal and complete props for every component and strips unknown fields', () => {
    assert.deepEqual(genuiCatalog.componentNames, [...GENUI_COMPONENT_NAMES])
    assert.deepEqual(genuiCatalog.data.actions, {})
    for (const type of GENUI_COMPONENT_NAMES) {
      assert.equal(components[type].props.safeParse(minimalFixtures[type]).success, true, type)
      const result = components[type].props.safeParse({
        ...completeFixtures[type],
        citations: [2, 1, 2],
        style: 'unexpected',
      })
      assert.ok(result.success, type)
      assert.deepEqual(result.data.citations, [2, 1], type)
      assert.equal(Object.hasOwn(result.data, 'style'), false, type)
      assert.deepEqual(
        components[type].slots,
        ['Stack', 'Grid', 'MetricGrid'].includes(type) ? ['default'] : [],
      )
    }
    const { rows } = components.DataTable.props.parse(completeFixtures.DataTable)
    assert.deepEqual(rows[0], { cells: { cost: 42 }, citations: [1], highlight: true })
  })

  it('rejects unsafe URL schemes and out-of-range or non-integer citations', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,x',
      'file:///test',
      '/relative',
      '//example.com',
    ]) {
      assert.equal(
        components.EntityCard.props.safeParse({ ...minimalFixtures.EntityCard, url }).success,
        false,
      )
      assert.equal(
        components.KeyValue.props.safeParse({ items: [{ label: 'Link', value: 'Text', url }] })
          .success,
        false,
      )
    }
    assert.deepEqual(citationsSchema.parse([5, 1, 5, 1_000]), [5, 1, 1_000])
    for (const bad of [[0], [-1], [1.5], [1_001], ['1'], Array(13).fill(1)]) {
      assert.equal(citationsSchema.safeParse(bad).success, false)
    }
  })

  it('cleans sort keys and chart series without accepting non-finite values', () => {
    const dataTable = minimalFixtures.DataTable
    const chart = minimalFixtures.ChartBlock
    assert.equal(
      components.DataTable.props.safeParse({
        ...dataTable,
        columns: [...dataTable.columns, { key: ' cost ', label: 'Repeated' }],
      }).success,
      false,
    )
    assert.equal(
      components.DataTable.props.parse({ ...dataTable, defaultSort: { key: 'unknown' } })
        .defaultSort,
      undefined,
    )
    for (const value of [NaN, Infinity, -Infinity]) {
      assert.equal(
        components.DataTable.props.safeParse({ ...dataTable, rows: [{ cells: { cost: value } }] })
          .success,
        false,
      )
      assert.equal(
        components.ChartBlock.props.safeParse({
          ...chart,
          series: [{ name: 'Cost', values: [value, 0] }],
        }).success,
        false,
      )
    }
    const cleaned = components.ChartBlock.props.parse({
      ...chart,
      chartType: 'stacked-bar',
      categories: ['A', 'B', 'C'],
      series: [
        { name: 'Short', values: [-3, 0] },
        { name: 'Long', values: [1, 2, 3, 4] },
      ],
    })
    assert.deepEqual(
      cleaned.series.map(({ values }) => values),
      [
        [-3, 0, null],
        [1, 2, 3],
      ],
    )
    assert.equal(cleaned.chartType, 'bar')
    assert.equal(
      components.ChartBlock.props.safeParse({
        ...chart,
        series: [{ name: 'Empty', values: [null, null] }],
      }).success,
      false,
    )
  })
})

describe('GenUI validation', () => {
  it('validates reachable props, removes invalid subtrees and strips all execution fields', () => {
    const dynamic = {
      on: {},
      watch: {},
      repeat: {},
      visible: true,
      slots: { default: ['orphan'] },
      state: {},
    }
    const result = validateGenUISpec(
      {
        root: 'root',
        state: { value: 12 },
        elements: {
          root: { ...stack('valid', 'bad', 'unknown', 'missing'), ...dynamic },
          valid: {
            ...callout,
            ...dynamic,
            children: ['orphan'],
            props: { body: ' A finding ', on: {}, citations: [5, 1, 5] },
          },
          bad: {
            type: 'EntityCard',
            props: { ...minimalFixtures.EntityCard, url: 'javascript:alert(1)' },
          },
          unknown: { type: 'constructor', props: {} },
          orphan: callout,
        },
      },
      { maxCitation: 2 },
    )
    assert.deepEqual(result, {
      ok: true,
      spec: {
        root: 'root',
        elements: {
          root: { type: 'Stack', props: { direction: 'vertical', gap: 'md' }, children: ['valid'] },
          valid: {
            type: 'Callout',
            props: { body: 'A finding', tone: 'info', citations: [1] },
            children: [],
          },
        },
      },
      nodeCount: 2,
      maxDepth: 2,
      prunedCount: 3,
    })
    const badRoot = validateGenUISpec({ root: 'x', elements: { x: { ...callout, props: {} } } })
    assert.deepEqual(badRoot, { ok: false, reason: 'invalid_root_props' })
  })

  it('prunes cycle and deep edges, retains valid siblings and supports incomplete streaming containers', () => {
    const graph = {
      root: 'a',
      elements: {
        a: stack('b', 'finding'),
        b: stack('c', 'a'),
        c: stack('d'),
        d: stack('e'),
        e: stack('f'),
        f: stack('too-deep', 'finding'),
        'too-deep': callout,
        finding: callout,
      },
    }
    const streaming = validateGenUISpec(graph, { streaming: true })
    assert.ok(streaming.ok)
    assert.equal(streaming.maxDepth, 6)
    assert.deepEqual(streaming.spec.elements.b.children, ['c'])
    assert.deepEqual(streaming.spec.elements.f.children, [])
    assert.deepEqual(streaming.spec.elements.a.children, ['b', 'finding'])
    assert.equal(Object.hasOwn(streaming.spec.elements, 'too-deep'), false)
    const complete = validateGenUISpec(graph)
    assert.ok(complete.ok)
    assert.deepEqual(complete.spec.elements.a.children, ['finding'])
    assert.deepEqual(validateGenUISpec({ root: 'a', elements: { a: stack('a') } }), {
      ok: false,
      reason: 'empty_tree',
    })
  })

  it('enforces document byte and node limits, container child limit, and repeated render bounds', () => {
    const elements = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`a${index}`, callout]),
    )
    assert.ok(validateGenUISpec({ root: 'a0', elements }).ok)
    assert.deepEqual(validateGenUISpec({ root: 'a0', elements: { ...elements, extra: callout } }), {
      ok: false,
      reason: 'node_limit_exceeded',
    })
    const children = Object.keys(elements).slice(0, 30)
    const result = validateGenUISpec({
      root: 'root',
      elements: {
        root: stack(...children),
        ...Object.fromEntries(children.map((key) => [key, callout])),
      },
    })
    assert.ok(result.ok)
    assert.equal(result.spec.elements.root.children?.length, 24)

    const repeated = validateGenUISpec({
      root: 'a',
      elements: { a: stack(...Array(24).fill('b')), b: stack(...Array(24).fill('c')), c: callout },
    })
    assert.ok(repeated.ok)
    const branch = repeated.spec.elements.b.children?.length ?? 0
    assert.ok(1 + (repeated.spec.elements.a.children?.length ?? 0) * (1 + branch) <= 64)

    const prefix = JSON.stringify({ root: 'a', elements: { a: callout } })
    const atLimit = prefix.padEnd(GENUI_LIMITS.maxBlockBytes, ' ')
    assert.ok(parseSpecBlock(atLimit).spec)
    const overLimit = parseSpecBlock(`${atLimit.slice(0, -1)}界`)
    assert.deepEqual(overLimit, { spec: null, bytes: 32_770, reason: 'block_too_large' })
  })
})
