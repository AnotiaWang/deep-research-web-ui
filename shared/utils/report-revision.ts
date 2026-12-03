import { marked } from 'marked'
import { z } from 'zod'
import { degradeSpecsInMarkdown, extractAllCitedIndices } from '~~/shared/genui/index'
import { isMarkdownBlock, markdownLexerOptions } from '~~/shared/utils/markdown-blocks'
import { researchLearningLimits } from '~~/shared/utils/research-learning'

export const reportRevisionSchema = z.object({
  instruction: z.string().trim().min(1).max(2000),
  // Bounded like a learning: it is replayed into the revision prompt and tokenized synchronously.
  targetLearning: z.string().min(1).max(researchLearningLimits.learning).optional(),
  firstNewCitation: z.number().int().positive(),
  blocks: z
    .array(
      z.object({
        id: z.number().int().nonnegative(),
        // Report blocks are whole markdown sections, so they get more room than a learning.
        markdown: z.string().min(1).max(20_000),
      }),
    )
    .min(1)
    .max(40),
})

export type ReportRevision = z.infer<typeof reportRevisionSchema>
export interface ReportBlock {
  id: number
  markdown: string
  start: number
  end: number
}

/** Top-level Markdown blocks keep tables and lists intact during a targeted edit. */
export function findCitedReportBlocks(report: string, citation: number): ReportBlock[] {
  if (!Number.isInteger(citation) || citation < 1) return []
  return locateReportBlocks(report, (token) =>
    extractAllCitedIndices(token.raw, citation).includes(citation),
  )
}

export function listReportHeadings(report: string, depth?: number): string[] {
  return marked
    .lexer(report)
    .flatMap((token) =>
      token.type === 'heading' && (depth === undefined || token.depth === depth)
        ? [token.text]
        : [],
    )
}

export function findReportBlocksForPatch(
  report: string,
  targets: { citationNumbers?: readonly number[]; headingQueries?: readonly string[] },
): ReportBlock[] {
  const citations = new Set(targets.citationNumbers)
  const normalizeHeading = (value: string) =>
    value
      .trim()
      .replace(/^#+\s*/, '')
      .toLowerCase()
  const headings = (targets.headingQueries ?? []).map(normalizeHeading).filter(Boolean)
  let activeDepth: number | undefined
  return locateReportBlocks(report, (token) => {
    if (token.type === 'heading') {
      if (activeDepth !== undefined && token.depth <= activeDepth) activeDepth = undefined
      if (
        activeDepth === undefined &&
        headings.some((heading) => normalizeHeading(token.text).includes(heading))
      ) {
        activeDepth = token.depth
      }
      return false
    }
    return (
      activeDepth !== undefined ||
      (citations.size > 0 &&
        extractAllCitedIndices(token.raw, Infinity).some((index) => citations.has(index)))
    )
  }).slice(0, 40)
}

export function stripReportSourcesSection(report: string): string {
  const sources = locateReportBlocks(
    report,
    (token) =>
      token.type === 'heading' &&
      /^(?:sources|references|参考资料|参考来源|参考文献)$/i.test(token.text.trim()),
  ).at(-1)
  if (!sources) return report
  const heading = marked.lexer(sources.markdown)[0]
  if (heading?.type !== 'heading') return report
  const nextSection = marked
    .lexer(report.slice(sources.end))
    .some((token) => token.type === 'heading' && token.depth <= heading.depth)
  return nextSection ? report : report.slice(0, sources.start).trimEnd()
}

function locateReportBlocks(
  report: string,
  matches: (token: ReturnType<typeof marked.lexer>[number]) => boolean,
): ReportBlock[] {
  // Marked normalizes CRLF. Map its offsets back to the original imported text.
  const offsets: number[] = []
  let normalized = ''
  for (let index = 0; index < report.length; index++) {
    offsets.push(index)
    if (report[index] === '\r' && report[index + 1] === '\n') index++
    normalized += report[index] === '\r' ? '\n' : report[index]
  }
  offsets.push(report.length)
  let cursor = 0
  const blocks: ReportBlock[] = []
  for (const token of marked.lexer(normalized, markdownLexerOptions)) {
    const normalizedStart = normalized.indexOf(token.raw, cursor)
    if (normalizedStart < 0) throw new Error('Unable to locate report block.')
    cursor = normalizedStart + token.raw.length
    const isSpec =
      token.type === 'code' && /^`{3,}/.test(token.raw) && /^spec$/i.test(token.lang?.trim() ?? '')
    if (
      !isMarkdownBlock(token) ||
      token.type === 'html' ||
      (token.type === 'code' && !isSpec) ||
      !matches(token)
    )
      continue
    const start = offsets[normalizedStart]!
    const end = offsets[cursor]!
    blocks.push({ id: start, markdown: report.slice(start, end), start, end })
  }
  return blocks
}

const patchesSchema = z.object({
  patches: z
    .array(
      z.object({
        id: z.number().int().nonnegative(),
        markdown: z.string().trim().min(1),
      }),
    )
    .min(1)
    .max(40),
})

/** Validate the whole response before changing anything; untouched bytes stay intact. */
export function applyReportRevision(
  report: string,
  blocks: ReportBlock[],
  response: unknown,
  citationCount: number,
  options?: { allowUncitedBlocks?: boolean },
) {
  const { patches } = patchesSchema.parse(response)
  const patchMap = new Map(patches.map((patch) => [patch.id, patch.markdown]))
  if (patchMap.size !== patches.length || patchMap.size !== blocks.length) {
    throw new Error('The revision must include each selected block exactly once.')
  }
  const zeroCitation = /\[0+\](?!\()/
  const hasZeroCitation = (markdown: string) =>
    zeroCitation.test(markdown) && zeroCitation.test(degradeSpecsInMarkdown(markdown))
  for (const block of blocks) {
    const replacement = patchMap.get(block.id)
    if (!replacement || report.slice(block.start, block.end) !== block.markdown) {
      throw new Error('The revision does not match the original report.')
    }
    const citations = extractAllCitedIndices(replacement, Infinity)
    if (
      (!citations.length &&
        (!options?.allowUncitedBlocks ||
          extractAllCitedIndices(block.markdown, Infinity).length ||
          hasZeroCitation(block.markdown))) ||
      citations.some((index) => index > citationCount) ||
      hasZeroCitation(replacement)
    ) {
      throw new Error('The revised block contains missing or invalid citations.')
    }
  }
  let markdown = ''
  let cursor = 0
  const changedRanges: Array<{ start: number; end: number }> = []
  const normalize = (text: string) => text.replace(/\r\n?/g, '\n')
  let normalizedLength = 0
  for (const block of [...blocks].sort((a, b) => a.start - b.start)) {
    const unchanged = report.slice(cursor, block.start)
    markdown += unchanged
    normalizedLength += normalize(unchanged).length
    const trailing = block.markdown.match(/[\r\n]*$/)?.[0] ?? ''
    let replacement = patchMap.get(block.id)!.trimEnd()
    if (block.markdown.includes('\r\n')) replacement = replacement.replace(/\r?\n/g, '\r\n')
    const normalized = normalize(replacement)
    if (normalize(block.markdown.trim()) !== normalized) {
      changedRanges.push({ start: normalizedLength, end: normalizedLength + normalized.length })
    }
    markdown += replacement + trailing
    normalizedLength += normalized.length + normalize(trailing).length
    cursor = block.end
  }
  markdown += report.slice(cursor)

  // A patch can expand to several blocks, or join an adjacent block. Match the
  // edited spans against the final document's top-level tokens, not old offsets.
  const normalized = normalize(markdown)
  let offset = 0
  let id = 0
  const changedBlockIds: number[] = []
  for (const token of marked.lexer(normalized, markdownLexerOptions)) {
    const start = normalized.indexOf(token.raw, offset)
    if (start < 0) throw new Error('Unable to locate revised report block.')
    offset = start + token.raw.length
    if (!isMarkdownBlock(token)) continue
    if (changedRanges.some((range) => range.start < offset && range.end > start))
      changedBlockIds.push(id)
    id++
  }
  return { markdown, changedBlockIds }
}

export function appendReportSources(
  report: string,
  sources: Array<{ url: string; title?: string }>,
  firstIndex: number,
) {
  const escaped = (value: string) => value.replace(/[\\[\]]/g, '\\$&').replace(/[\r\n]+/g, ' ')
  const entries = sources.map((item, index) => {
    const label = escaped(item.title || item.url)
    try {
      const url = new URL(item.url)
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return `${firstIndex + index}. [${label}](<${url.href.replace(/>/g, '%3E')}>)`
      }
    } catch {
      /* Imported legacy sources may have an invalid URL. */
    }
    return `${firstIndex + index}. ${label}`
  })
  return entries.length ? `${report.trimEnd()}\n${entries.join('\n')}` : report
}
