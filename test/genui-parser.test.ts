import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { countTokens } from '../lib/ai/providers.ts'
import {
  GENUI_COMPONENT_NAMES,
  GENUI_LIMITS,
  buildGenUIPrompt,
  extractAllCitedIndices,
  extractSpecCitations,
  parseSpecBlock,
  specToJsonlFence,
  splitMixedMarkdownAndSpecs,
  validateGenUISpec,
} from '../shared/genui/index.ts'

const patch = (path: string, value: unknown) => JSON.stringify({ op: 'add', path, value })
const callout = (body: string, citations?: number[]) => ({
  type: 'Callout',
  props: { body, citations },
})
const stack = (...children: string[]) => ({ type: 'Stack', props: {}, children })
const fence = (lines: string, marker = '```', lang = 'spec') =>
  `${marker}${lang}\n${lines}\n${marker}`
const specFence = (id: string, citations?: number[]) =>
  fence([patch('/root', id), patch(`/elements/${id}`, callout(id, citations))].join('\n'))

describe('GenUI mixed Markdown parser', () => {
  it('preserves Markdown, empty lines, GFM tables and nested lists byte-for-byte', () => {
    const before = '# Heading\r\n\r\n| A | B |\r\n| - | - |\r\n| 1 | 2 |\r\n\r\n'
    const after = '\r\n1. List\n   - Nested\n\nFollowing paragraph.\n'
    const segments = splitMixedMarkdownAndSpecs(`${before}${specFence('center')}\n${after}`)
    assert.equal(segments.length, 3)
    assert.deepEqual(segments[0], { type: 'markdown', id: 'md-0', markdown: before })
    assert.deepEqual(segments[2], { type: 'markdown', id: 'md-2', markdown: after })
    assert.ok(segments[1].type === 'spec')
    assert.equal(segments[1].id, 'spec-1')
    assert.equal(segments[1].spec?.root, 'center')
  })

  it('protects ordinary fenced code and independently closes longer case-insensitive spec fences', () => {
    const ordinary =
      [
        '```ts\nconst a = 1\n```',
        '````markdown\n' + specFence('demo') + '\n````',
        '~~~markdown\n' + specFence('demo2') + '\n~~~',
        '  ````markdown\n' + specFence('demo3') + '\n  ````',
        '```spec example\nnot live\n```',
      ].join('\n\n') + '\n'
    const markdown = `${ordinary}${specFence('real', [2]).replace('```spec', '```` SpEc').replace(/```$/, '`````')}`
    const [text, spec] = splitMixedMarkdownAndSpecs(markdown)
    assert.deepEqual(text, { type: 'markdown', id: 'md-0', markdown: ordinary })
    assert.ok(spec.type === 'spec' && spec.closed)
    assert.equal(spec.spec?.root, 'real')
  })

  it('renders a stable placeholder and complete patches progressively, then hides broken output', () => {
    const prefix = 'Intro\n\n'
    const root = patch('/root', 'root')
    const container = patch('/elements/root', stack('a', 'b'))
    const first = patch('/elements/a', callout('First'))
    const second = patch('/elements/b', callout('Second'))
    const input = (...lines: string[]) => `${prefix}\`\`\`spec\n${lines.join('\n')}`
    const segment = (source: string, streaming = true) => {
      const candidate = splitMixedMarkdownAndSpecs(source, { streaming })[1]
      assert.ok(candidate.type === 'spec')
      return candidate
    }
    const pending = segment(input(root))
    assert.deepEqual([pending.closed, pending.pending, pending.spec], [false, true, null])
    const shell = segment(input(root, container))
    assert.deepEqual(shell.spec?.elements.root.children, [])
    const partial = segment(input(root, container, first, second.slice(0, -2)))
    assert.deepEqual(partial.spec?.elements.root.children, ['a'])
    const complete = segment(input(root, container, first, second))
    assert.deepEqual(complete.spec?.elements.root.children, ['a', 'b'])
    assert.ok([shell, partial, complete].every(({ id }) => id === pending.id))

    const broken = segment(input(root, container, first, second.slice(0, -2), '```'))
    assert.deepEqual([broken.closed, broken.pending, broken.spec], [true, false, null])
    assert.equal(segment(input(root), false).pending, false)
    const overflow = segment(input('界'.repeat(GENUI_LIMITS.maxBlockBytes)))
    assert.equal(overflow.spec, null)
    assert.equal(overflow.pending, false)
  })

  it('gives each fence its own draft and converts the seventh and later fences to Markdown', () => {
    const markdown = Array.from({ length: 8 }, (_, index) => specFence(`v${index + 1}`)).join('\n')
    const segments = splitMixedMarkdownAndSpecs(markdown)
    const specs = segments.filter((segment) => segment.type === 'spec')
    assert.deepEqual(
      specs.map((segment) => segment.spec?.root),
      ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'],
    )
    assert.deepEqual(segments.at(-1), { type: 'markdown', id: 'md-6', markdown: '> v7\n\n> v8' })
  })

  it('round-trips full JSON and serializes escaped element IDs in deterministic order', () => {
    const raw = {
      root: 'g',
      elements: { g: stack('z/~', 'a'), 'z/~': callout('Z'), a: callout('A') },
    }
    const { spec } = parseSpecBlock(JSON.stringify(raw, null, 2))
    assert.ok(spec)
    const serialized = specToJsonlFence(spec)
    assert.match(serialized, /\/elements\/z~1~0/)
    assert.ok(serialized.indexOf('/elements/a') < serialized.indexOf('/elements/g'))
    const [segment] = splitMixedMarkdownAndSpecs(serialized)
    assert.ok(segment.type === 'spec')
    assert.deepEqual(segment.spec, spec)
  })

  it('allows safe patch operations and checks both path and from before mutating the draft', () => {
    const { spec } = parseSpecBlock(
      [
        patch('/root', 'container'),
        patch('/elements/container', stack('stable', 'copy')),
        patch('/elements/stable', callout('Initial')),
        patch('/elements/stable/on', { click: 'ignored' }),
        patch('/state/evidence', 'ignored'),
        patch('/elements/__proto__/genuiTest', 'ignored'),
        patch('/elements/constructor/prototype/genuiTest', 'ignored'),
        JSON.stringify({ op: 'move', from: '/elements/stable', path: '/state/lost' }),
        JSON.stringify({
          op: 'move',
          from: '/elements/stable',
          path: '/elements/stable/props/nested',
        }),
        JSON.stringify({ op: 'copy', from: '/elements/__proto__', path: '/elements/stable' }),
        JSON.stringify({ op: 'copy', from: '/elements/stable', path: '/elements/copy' }),
        JSON.stringify({ op: 'replace', path: '/elements/copy/props/body', value: 'Copied' }),
        JSON.stringify({ op: 'test', path: '/root', value: 'ignored' }),
        patch('/elements/temp', callout('Unneeded')),
        JSON.stringify({ op: 'remove', path: '/elements/temp' }),
        JSON.stringify({ op: 'move', from: '/elements/copy', path: '/elements/moved' }),
        JSON.stringify({ op: 'replace', path: '/elements/container/children/1', value: 'moved' }),
      ].join('\n'),
    )
    assert.ok(spec)
    assert.equal(spec.elements.stable.props.body, 'Initial')
    assert.equal(spec.elements.moved.props.body, 'Copied')
    assert.deepEqual(Object.keys(spec.elements).sort(), ['container', 'moved', 'stable'])
    assert.equal(Object.hasOwn(spec.elements.stable, 'on'), false)
    assert.equal(Object.hasOwn(spec, 'state'), false)
    assert.equal(Object.hasOwn(Object.prototype, 'genuiTest'), false)
  })
})

it('collects all component citation fields as well as surrounding prose, including blocks beyond the render cap', () => {
  const entries = {
    stack: {
      type: 'Stack',
      props: { citations: [1] },
      children: ['grid', 'table', 'chart', 'timeline', 'prosCons', 'callout', 'entity', 'keyValue'],
    },
    grid: { type: 'Grid', props: { citations: [2] }, children: ['metrics'] },
    metrics: { type: 'MetricGrid', props: { citations: [3] }, children: ['metric'] },
    metric: { type: 'MetricCard', props: { label: 'Metric', value: '20', citations: [4] } },
    table: {
      type: 'DataTable',
      props: {
        citations: [5],
        columns: [{ key: 'cost', label: 'Cost' }],
        rows: [{ cells: { cost: 20 }, citations: [6] }],
      },
    },
    chart: {
      type: 'ChartBlock',
      props: {
        title: 'Chart',
        chartType: 'line',
        categories: ['A', 'B'],
        series: [{ name: 's', values: [1, 2], citations: [8] }],
        citations: [7],
      },
    },
    timeline: {
      type: 'Timeline',
      props: {
        items: [
          { date: 'Q1', title: 'Start', citations: [9] },
          { date: 'Q2', title: 'End', citations: [10] },
        ],
        citations: [11],
      },
    },
    prosCons: {
      type: 'ProsCons',
      props: {
        pros: [{ text: 'Good', citations: [12] }],
        cons: [{ text: 'Bad', citations: [13] }],
        citations: [14],
      },
    },
    callout: callout('Summary', [15]),
    entity: {
      type: 'EntityCard',
      props: {
        name: 'A',
        summary: 'Company',
        attributes: [{ label: 'Policy', value: 'Open', citations: [16] }],
        citations: [17],
      },
    },
    keyValue: {
      type: 'KeyValue',
      props: { items: [{ label: 'Line', value: 'Detail', citations: [18] }], citations: [19] },
    },
    orphan: callout('Ignored', [99]),
  }
  const expected = Array.from({ length: 19 }, (_, index) => index + 1)
  const raw = { root: 'stack', elements: entries }
  const validation = validateGenUISpec(raw)
  assert.ok(validation.ok)
  assert.deepEqual(extractSpecCitations(validation.spec), expected)
  const filtered = validateGenUISpec(raw, { maxCitation: 12 })
  assert.ok(filtered.ok)
  assert.deepEqual(extractSpecCitations(filtered.spec), expected.slice(0, 12))

  const document = [
    'Prose [20][1] [0] [30] [21](https://example.com)',
    fence('invalid [22]'),
    specToJsonlFence(validation.spec),
    ...Array.from({ length: 5 }, (_, index) => specFence(`extra${index}`, [25])),
    specFence('overflow', [24]),
  ].join('\n\n')
  assert.deepEqual(extractAllCitedIndices(document, 25), [...expected, 20, 24, 25])
})

it('keeps both evidence-bound prompts within 450 tokens and names the entire catalog', () => {
  const chat = buildGenUIPrompt('chat')
  const report = buildGenUIPrompt('report')
  assert.match(chat, /Max 1 per reply/)
  assert.match(report, /Max 1–3 per report/)
  for (const prompt of [chat, report]) {
    assert.ok(countTokens(prompt) <= 450, `${countTokens(prompt)} tokens`)
    const [example, extra] = splitMixedMarkdownAndSpecs(prompt).filter(
      ({ type }) => type === 'spec',
    )
    assert.ok(example?.closed && example.spec, 'prompt must include a valid JSONL example')
    assert.equal(extra, undefined)
    assert.deepEqual(extractSpecCitations(example.spec), [1])
    assert.ok(GENUI_COMPONENT_NAMES.every((name) => prompt.includes(`${name}{`)))
  }
})
