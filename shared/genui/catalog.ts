import { defineCatalog } from '@json-render/core'
import { schema } from '@json-render/vue/schema'
import { z } from 'zod'

export const GENUI_LIMITS = {
  maxBlockBytes: 32_768,
  maxNodes: 64,
  maxDepth: 6,
  maxChildrenPerNode: 24,
  maxCitationsPerField: 12,
  maxCitationIndex: 1_000,
  maxSpecBlocksPerDoc: 6,
} as const

const boundedText = (max: number) => z.string().trim().min(1).max(max)
const optionalText = (max: number) => boundedText(max).optional()
const finiteNumber = z.number().refine(Number.isFinite, 'Number must be finite')

export const safeHttpUrlSchema = boundedText(2_048).refine((value) => {
  if (!/^https?:\/\//i.test(value) || /[\\\r\n\t]/.test(value)) return false
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}, 'URL must use http or https protocol')

export const citationsSchema = z
  .array(z.number().int().min(1).max(GENUI_LIMITS.maxCitationIndex))
  .max(GENUI_LIMITS.maxCitationsPerField)
  .transform((indices) => [...new Set(indices)])
  .optional()

const stackPropsSchema = z
  .object({
    direction: z.enum(['vertical', 'horizontal']).default('vertical'),
    gap: z.enum(['sm', 'md', 'lg']).default('md'),
    title: optionalText(140),
    citations: citationsSchema,
  })
  .strip()

const gridPropsSchema = z
  .object({
    columns: z.union([z.literal(2), z.literal(3)]).default(2),
    gap: z.enum(['sm', 'md']).default('md'),
    title: optionalText(140),
    citations: citationsSchema,
  })
  .strip()

const metricGridPropsSchema = z
  .object({
    columns: z.union([z.literal(2), z.literal(3), z.literal(4)]).default(3),
    title: optionalText(140),
    subtitle: optionalText(240),
    citations: citationsSchema,
  })
  .strip()

const metricCardPropsSchema = z
  .object({
    label: boundedText(80),
    value: boundedText(48),
    unit: optionalText(24),
    delta: optionalText(40),
    trend: z.enum(['up', 'down', 'neutral']).optional(),
    tone: z.enum(['neutral', 'positive', 'negative', 'warning']).default('neutral'),
    note: optionalText(160),
    citations: citationsSchema,
  })
  .strip()

// Table cells are the sole open record in props. Keep its keys literal in the Vue renderer.
const reservedCellKeys = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '$state',
  '$item',
  '$index',
  '$bindState',
  '$bindItem',
  '$cond',
  '$computed',
  '$template',
])
const tableCellKey = z
  .string()
  .max(48)
  .refine((key) => !reservedCellKeys.has(key))

const dataTablePropsSchema = z
  .object({
    title: optionalText(140),
    caption: optionalText(240),
    columns: z
      .array(
        z.object({
          key: boundedText(48).pipe(tableCellKey),
          label: boundedText(64),
          align: z.enum(['left', 'right', 'center']).optional(),
          sortable: z.boolean().default(true),
          format: z.enum(['text', 'number', 'percent', 'currency']).optional(),
        }),
      )
      .min(1)
      .max(8),
    rows: z
      .array(
        z.object({
          cells: z.record(
            tableCellKey,
            z.union([z.string().max(300), finiteNumber, z.boolean(), z.null()]),
          ),
          citations: citationsSchema,
          highlight: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(50),
    defaultSort: z
      .object({ key: boundedText(48), direction: z.enum(['asc', 'desc']).default('desc') })
      .optional(),
    citations: citationsSchema,
  })
  .strip()
  .refine(({ columns }) => new Set(columns.map(({ key }) => key)).size === columns.length, {
    path: ['columns'],
    message: 'Column keys must be unique',
  })
  .transform((props) => {
    if (props.defaultSort && !props.columns.some(({ key }) => key === props.defaultSort?.key)) {
      delete props.defaultSort
    }
    return props
  })

const chartBlockPropsSchema = z
  .object({
    title: boundedText(140),
    subtitle: optionalText(240),
    chartType: z.enum(['bar', 'line', 'stacked-bar']),
    categories: z.array(boundedText(48)).min(2).max(20),
    series: z
      .array(
        z.object({
          name: boundedText(48),
          values: z
            .array(z.union([finiteNumber, z.null()]))
            .min(2)
            .max(20),
          citations: citationsSchema,
        }),
      )
      .min(1)
      .max(6),
    unit: optionalText(24),
    yMin: finiteNumber.optional(),
    yMax: finiteNumber.optional(),
    showLegend: z.boolean().default(true),
    citations: citationsSchema,
  })
  .strip()
  .transform((props, ctx) => {
    const series = props.series.map((entry) => ({
      ...entry,
      values: props.categories.map((_, index) => entry.values[index] ?? null),
    }))
    if (series.some(({ values }) => values.every((value) => value === null))) {
      ctx.addIssue({ code: 'custom', path: ['series'], message: 'Series must contain a number' })
      return z.NEVER
    }
    const hasNegative = props.series.some(({ values }) =>
      values.some((value) => value !== null && value < 0),
    )
    const chartType = props.chartType === 'stacked-bar' && hasNegative ? 'bar' : props.chartType
    return { ...props, series, chartType }
  })

const timelinePropsSchema = z
  .object({
    title: optionalText(140),
    items: z
      .array(
        z.object({
          date: boundedText(48),
          title: boundedText(140),
          detail: optionalText(400),
          status: z.enum(['completed', 'current', 'upcoming', 'milestone']).default('milestone'),
          citations: citationsSchema,
        }),
      )
      .min(2)
      .max(20),
    citations: citationsSchema,
  })
  .strip()

const prosConsItems = z
  .array(
    z.object({ text: boundedText(260), detail: optionalText(320), citations: citationsSchema }),
  )
  .min(1)
  .max(10)

const prosConsPropsSchema = z
  .object({
    title: optionalText(140),
    prosLabel: optionalText(48),
    consLabel: optionalText(48),
    pros: prosConsItems,
    cons: prosConsItems,
    citations: citationsSchema,
  })
  .strip()

const calloutPropsSchema = z
  .object({
    title: optionalText(140),
    body: boundedText(800),
    tone: z.enum(['info', 'verified', 'warning', 'danger']).default('info'),
    citations: citationsSchema,
  })
  .strip()

const entityCardPropsSchema = z
  .object({
    name: boundedText(120),
    category: optionalText(48),
    summary: boundedText(400),
    url: safeHttpUrlSchema.optional(),
    urlLabel: optionalText(64),
    attributes: z
      .array(
        z.object({ label: boundedText(64), value: boundedText(160), citations: citationsSchema }),
      )
      .max(10)
      .default([]),
    tags: z.array(boundedText(32)).max(6).default([]),
    citations: citationsSchema,
  })
  .strip()

const keyValuePropsSchema = z
  .object({
    title: optionalText(140),
    layout: z.enum(['list', 'two-column']).default('list'),
    items: z
      .array(
        z.object({
          label: boundedText(80),
          value: boundedText(300),
          mono: z.boolean().optional(),
          url: safeHttpUrlSchema.optional(),
          citations: citationsSchema,
        }),
      )
      .min(1)
      .max(20),
    citations: citationsSchema,
  })
  .strip()

export const GENUI_COMPONENT_NAMES = [
  'Stack',
  'Grid',
  'MetricGrid',
  'MetricCard',
  'DataTable',
  'ChartBlock',
  'Timeline',
  'ProsCons',
  'Callout',
  'EntityCard',
  'KeyValue',
] as const

export type GenUIComponentName = (typeof GENUI_COMPONENT_NAMES)[number]

export const genuiCatalog = defineCatalog(schema, {
  components: {
    Stack: {
      props: stackPropsSchema,
      slots: ['default'],
      description: 'Vertical or horizontal container for grouping blocks.',
    },
    Grid: {
      props: gridPropsSchema,
      slots: ['default'],
      description: '2- or 3-column responsive layout grid.',
    },
    MetricGrid: {
      props: metricGridPropsSchema,
      slots: ['default'],
      description: 'KPI strip container for MetricCard children.',
    },
    MetricCard: {
      props: metricCardPropsSchema,
      slots: [],
      description: 'Single KPI metric with value, optional delta, and citations.',
    },
    DataTable: {
      props: dataTablePropsSchema,
      slots: [],
      description: 'Sortable comparison table with aligned numeric columns.',
    },
    ChartBlock: {
      props: chartBlockPropsSchema,
      slots: [],
      description: 'SVG bar, line, or stacked-bar chart for quantitative series.',
    },
    Timeline: {
      props: timelinePropsSchema,
      slots: [],
      description: 'Chronological milestones or phased roadmap.',
    },
    ProsCons: {
      props: prosConsPropsSchema,
      slots: [],
      description: 'Balanced two-column pros and cons comparison.',
    },
    Callout: {
      props: calloutPropsSchema,
      slots: [],
      description: 'Highlighted finding, caveat, conflict, or limitation box.',
    },
    EntityCard: {
      props: entityCardPropsSchema,
      slots: [],
      description: 'Structured profile card for a product, model, paper, or organization.',
    },
    KeyValue: {
      props: keyValuePropsSchema,
      slots: [],
      description: 'Compact structured specification or parameter list.',
    },
  },
  actions: {},
})
