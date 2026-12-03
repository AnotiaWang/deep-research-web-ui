import type { InferComponentProps, Spec } from '@json-render/core'
import type { GenUIComponentName, genuiCatalog } from '~~/shared/genui/catalog'
import { renderMixedMarkdown } from '~~/shared/genui/parser'

type Props<Name extends GenUIComponentName> = InferComponentProps<typeof genuiCatalog, Name>
type GenUIElement = {
  [Name in GenUIComponentName]: { type: Name; props: Props<Name>; children?: string[] }
}[GenUIComponentName]

function text(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/[\\`*_[\]<>&~]/g, '\\$&')
    .replace(/^([#+!>-]|\d+[.)])(?=\s)/, (marker) => marker.replace(/[^\d]/g, '\\$&'))
}

function citations(indices?: number[]): string {
  return indices?.length ? ` ${indices.map((index) => `[${index}]`).join('')}` : ''
}

function heading(title: string | undefined, indices?: number[]): string {
  return title ? `### ${title}${citations(indices)}` : citations(indices).trimStart()
}

function blocks(...parts: string[]): string {
  return parts.filter(Boolean).join('\n\n')
}

function link(label: string, url: string): string {
  const destination = url.replace(/[\s()<>\\]/g, (char) =>
    char === '(' ? '%28' : char === ')' ? '%29' : encodeURIComponent(char),
  )
  return `[${text(label)}](${destination})`
}

const tableAlignments = { left: ':---', right: '---:', center: ':---:' } as const
type Alignment = keyof typeof tableAlignments | undefined

function table(headers: string[], rows: string[][], alignments: Alignment[] = []): string {
  const row = (cells: string[]) =>
    `| ${cells.map((cell) => cell.replace(/\|/g, '\\|')).join(' | ')} |`
  const rules = headers.map((_, index) => {
    const align = alignments[index]
    return align ? tableAlignments[align] : '---'
  })
  return [row(headers), row(rules), ...rows.map(row)].join('\n')
}

function metricTable(metrics: Props<'MetricCard'>[]): string {
  const hasChange = metrics.some(({ delta }) => delta)
  const hasNote = metrics.some(({ note }) => note)
  const headings = ['Metric', 'Value']
  if (hasChange) headings.push('Change')
  if (hasNote) headings.push('Note')
  const rows = metrics.map((metric) => {
    const row = [
      text(metric.label),
      text(metric.value + (metric.unit ?? '')) + citations(metric.citations),
    ]
    if (hasChange) row.push(text(metric.delta ?? ''))
    if (hasNote) row.push(text(metric.note ?? ''))
    return row
  })
  return table(headings, rows)
}

export function specToMarkdown(spec: Spec): string {
  // The validator has already matched each element type with its catalog props.
  const elements = spec.elements as Record<string, GenUIElement>

  function render(key: string): string {
    const element = elements[key]
    if (!element || !Object.hasOwn(elements, key)) return ''
    const { type, props, children = [] } = element

    switch (type) {
      case 'Stack':
      case 'Grid':
        return blocks(heading(text(props.title ?? ''), props.citations), ...children.map(render))
      case 'MetricGrid': {
        const metrics = children.map((child) => elements[child])
        const content =
          metrics.length && metrics.every((metric) => metric?.type === 'MetricCard')
            ? metricTable(metrics.map((metric) => metric.props))
            : blocks(...children.map(render))
        return blocks(
          heading(text(props.title ?? ''), props.citations),
          text(props.subtitle ?? ''),
          content,
        )
      }
      case 'MetricCard': {
        const delta = props.delta ? ` (${text(props.delta)})` : ''
        const note = props.note ? ` — ${text(props.note)}` : ''
        return `- **${text(props.label)}**: ${text(props.value + (props.unit ?? ''))}${delta}${note}${citations(props.citations)}`
      }
      case 'DataTable': {
        const headers = props.columns.map(({ label }) => text(label))
        const rows = props.rows.map(({ cells, citations: rowCitations }) =>
          props.columns.map(({ key: column }, index) => {
            const value = Object.hasOwn(cells, column) ? cells[column] : null
            const suffix = index === props.columns.length - 1 ? citations(rowCitations) : ''
            return text(String(value ?? '—')) + suffix
          }),
        )
        return blocks(
          heading(text(props.title ?? ''), props.citations),
          table(
            headers,
            rows,
            props.columns.map(({ align }) => align),
          ),
          props.caption ? `*${text(props.caption)}*` : '',
        )
      }
      case 'ChartBlock': {
        const title = text(props.title) + (props.unit ? ` (${text(props.unit)})` : '')
        const headers = [
          'Category',
          ...props.series.map(({ name, citations: refs }) => text(name) + citations(refs)),
        ]
        const rows = props.categories.map((category, index) => [
          text(category),
          ...props.series.map(({ values }) => String(values[index] ?? '—')),
        ])
        return blocks(
          heading(title, props.citations),
          text(props.subtitle ?? ''),
          table(headers, rows),
        )
      }
      case 'Timeline': {
        const rows = props.items.map(({ date, title, detail, citations: refs }) => {
          const description = detail ? `: ${text(detail)}` : ''
          return `- **${text(date)}** — **${text(title)}**${description}${citations(refs)}`
        })
        return blocks(heading(text(props.title ?? ''), props.citations), rows.join('\n'))
      }
      case 'ProsCons': {
        const list = (label: string, items: Props<'ProsCons'>['pros']) =>
          `**${text(label)}**\n\n` +
          items
            .map(
              ({ text: item, detail, citations: refs }) =>
                `- ${text(item)}${detail ? ` — ${text(detail)}` : ''}${citations(refs)}`,
            )
            .join('\n')
        return blocks(
          heading(text(props.title ?? ''), props.citations),
          list(props.prosLabel ?? 'Pros', props.pros),
          list(props.consLabel ?? 'Cons', props.cons),
        )
      }
      case 'Callout': {
        const refs = citations(props.citations)
        const body = `> ${text(props.body)}`
        return props.title ? `> **${text(props.title)}**${refs}\n${body}` : body + refs
      }
      case 'EntityCard': {
        const title = text(props.name) + (props.category ? ` (${text(props.category)})` : '')
        const attributes = props.attributes.map(
          ({ label, value, citations: refs }) =>
            `- **${text(label)}**: ${text(value)}${citations(refs)}`,
        )
        return blocks(
          heading(title, props.citations),
          text(props.summary),
          attributes.join('\n'),
          props.url ? link(props.urlLabel ?? props.url, props.url) : '',
        )
      }
      case 'KeyValue': {
        const rows = props.items.map(
          ({ label, value, url, citations: refs }) =>
            `- **${text(label)}**: ${url ? link(value, url) : text(value)}${citations(refs)}`,
        )
        return blocks(heading(text(props.title ?? ''), props.citations), rows.join('\n'))
      }
    }
  }

  return render(spec.root)
}

export function degradeSpecsInMarkdown(markdown: string): string {
  return renderMixedMarkdown(markdown, 0)
    .map((segment) => (segment.type === 'markdown' ? segment.markdown : ''))
    .join('')
}
