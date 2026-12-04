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
  targets: {
    citationNumbers?: readonly number[]
    headingQueries?: readonly string[]
    includeDocumentIntro?: boolean
  },
): ReportBlock[] {
  const citations = new Set(targets.citationNumbers)
  const normalizeHeading = (value: string) =>
    value
      .trim()
      .replace(/^#+\s*/, '')
      .toLowerCase()
  const headings = (targets.headingQueries ?? []).map(normalizeHeading).filter(Boolean)
  let activeDepth: number | undefined
  let firstH1 = true
  let awaitingIntro = !!targets.includeDocumentIntro && !listReportHeadings(report, 1).length
  const priority = new Set<number>()
  const blocks = locateReportBlocks(report, (token, start) => {
    if (token.type === 'heading') {
      const heading = normalizeHeading(token.text)
      const matched = headings.some((query) =>
        token.depth === 1 ? heading === query : heading.includes(query),
      )
      if (token.depth === 1) {
        activeDepth = undefined
        awaitingIntro = matched || (firstH1 && !!targets.includeDocumentIntro)
        firstH1 = false
        if (awaitingIntro) priority.add(start)
        return awaitingIntro
      }
      awaitingIntro = false
      if (activeDepth !== undefined && token.depth <= activeDepth) activeDepth = undefined
      if (matched) {
        activeDepth ??= token.depth
        priority.add(start)
      }
      return matched
    }
    if (awaitingIntro && token.type === 'paragraph') {
      awaitingIntro = false
      priority.add(start)
      return true
    }
    return (
      activeDepth !== undefined ||
      (citations.size > 0 &&
        extractAllCitedIndices(token.raw, Infinity).some((index) => citations.has(index)))
    )
  })
  const preferred = blocks.filter((block) => priority.has(block.id)).slice(0, 40)
  const remaining = blocks
    .filter((block) => !priority.has(block.id))
    .slice(0, 40 - preferred.length)
  return [...preferred, ...remaining].sort((a, b) => a.start - b.start)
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
  matches: (token: ReturnType<typeof marked.lexer>[number], start: number) => boolean,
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
    const start = offsets[normalizedStart]!
    if (
      !isMarkdownBlock(token) ||
      token.type === 'html' ||
      (token.type === 'code' && !isSpec) ||
      !matches(token, start)
    )
      continue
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

export type ReportRevisionEdit = ReportRevision['blocks'][number]
export type ReportRevisionOptions = { allowUncitedBlocks?: boolean }

export type ReportRevisionIssue = {
  reason: 'missing_citation' | 'out_of_range_citation' | 'citation_range' | 'invalid_heading'
  invalidCitationNumbers: string[]
  excerpt: string
}

export type FailedReportRevisionBlock = {
  blockId: number
  rejectedMarkdown: string
  issues: ReportRevisionIssue[]
}

export type ReportRevisionValidation = {
  validEdits: ReportRevisionEdit[]
  failedBlocks: FailedReportRevisionBlock[]
}

export class ReportRevisionValidationError extends Error {
  readonly failedBlocks: readonly FailedReportRevisionBlock[]

  constructor(failedBlocks: readonly FailedReportRevisionBlock[]) {
    const summary = failedBlocks.some(({ issues }) =>
      issues.some(({ reason }) => reason !== 'invalid_heading'),
    )
      ? 'The revision contains missing or invalid citations.'
      : 'The revision contains an invalid heading.'
    const details = failedBlocks.map(({ blockId, issues }) => {
      const reasons = issues.map(({ reason, invalidCitationNumbers, excerpt }) => {
        const numbers = invalidCitationNumbers
          .slice(0, 5)
          .map((number) => (number.length > 20 ? `${number.slice(0, 20)}…` : number))
        if (invalidCitationNumbers.length > numbers.length) numbers.push('…')
        return `${reason}${numbers.length ? ` (${numbers.join(', ')})` : ''}: ${JSON.stringify(excerpt)}`
      })
      return `Block ${blockId}: ${reasons.join('; ')}`
    })
    super(`${summary} ${details.join(' | ')}`)
    this.name = 'ReportRevisionValidationError'
    this.failedBlocks = failedBlocks
  }
}

const citationTag = /\[(\d+)\](?!\()/g
const citationRange =
  /(?<!\\)\[(?:(\d+)\][ \t]*[-–—][ \t]*\[(\d+)|(\d+)[ \t]*[-–—][ \t]*(\d+))\](?!\()/g

function revisionExcerpt(markdown: string, index = 0): string {
  return markdown
    .slice(Math.max(0, index - 24), index + 96)
    .replace(/\s+/g, ' ')
    .trim()
}

function citationIssues(
  markdown: string,
  citationCount: number,
  needsCitation: boolean,
): ReportRevisionIssue[] {
  // Inspect visible Markdown rather than treating JSONL paths or fields as citation text.
  const visible = degradeSpecsInMarkdown(markdown)
  const ranges = [...visible.matchAll(citationRange)]
  const citations = extractAllCitedIndices(markdown, Infinity)
  const invalidNumbers = new Set<string>()
  let firstInvalidIndex: number | undefined
  for (const match of visible.matchAll(citationTag)) {
    const number = match[1]!
    const index = Number(number)
    if (index >= 1 && index <= citationCount) continue
    invalidNumbers.add(number)
    firstInvalidIndex ??= match.index
  }
  for (const range of ranges) {
    for (const number of [range[1] ?? range[3]!, range[2] ?? range[4]!]) {
      const index = Number(number)
      if (index < 1 || index > citationCount) {
        invalidNumbers.add(number)
        firstInvalidIndex = Math.min(firstInvalidIndex ?? range.index, range.index)
      }
    }
  }
  const visibleInvalidIndices = new Set([...invalidNumbers].map(Number))
  for (const index of citations) {
    if (index > citationCount && !visibleInvalidIndices.has(index))
      invalidNumbers.add(String(index))
  }

  const issues: ReportRevisionIssue[] = []
  if (ranges.length) {
    issues.push({
      reason: 'citation_range',
      invalidCitationNumbers: [],
      excerpt: revisionExcerpt(visible, ranges[0]!.index),
    })
  }
  if (invalidNumbers.size) {
    issues.push({
      reason: 'out_of_range_citation',
      invalidCitationNumbers: [...invalidNumbers],
      excerpt: revisionExcerpt(visible || markdown, firstInvalidIndex),
    })
  }
  if (!issues.length && needsCitation && !citations.length) {
    issues.push({
      reason: 'missing_citation',
      invalidCitationNumbers: [],
      excerpt: revisionExcerpt(visible || markdown),
    })
  }
  return issues
}

/** Response shape and source mismatches are fatal; content issues can be repaired by block ID. */
export function validateReportRevision(
  report: string,
  blocks: readonly ReportBlock[],
  response: unknown,
  citationCount: number,
  options?: ReportRevisionOptions,
): ReportRevisionValidation {
  const { patches } = patchesSchema.parse(response)
  const patchMap = new Map(patches.map((patch) => [patch.id, patch.markdown]))
  const blockIds = new Set(blocks.map(({ id }) => id))
  if (
    patchMap.size !== patches.length ||
    blockIds.size !== blocks.length ||
    patchMap.size !== blockIds.size ||
    patches.some(({ id }) => !blockIds.has(id))
  ) {
    throw new Error('The revision must include each selected block exactly once.')
  }

  const validEdits: ReportRevisionEdit[] = []
  const failedBlocks: FailedReportRevisionBlock[] = []
  let previousEnd = 0
  for (const block of [...blocks].sort((a, b) => a.start - b.start)) {
    if (
      !Number.isInteger(block.start) ||
      !Number.isInteger(block.end) ||
      block.start < previousEnd ||
      block.end <= block.start ||
      block.end > report.length ||
      report.slice(block.start, block.end) !== block.markdown
    ) {
      throw new Error('The revision does not match the original report.')
    }
    previousEnd = block.end
    const replacement = patchMap.get(block.id)!
    const [original] = marked.lexer(block.markdown, markdownLexerOptions)
    const isHeading = original?.type === 'heading'
    const needsCitation =
      !isHeading &&
      (!options?.allowUncitedBlocks ||
        extractAllCitedIndices(block.markdown, Infinity).length > 0 ||
        /\[0+\](?!\()/.test(degradeSpecsInMarkdown(block.markdown)))
    const issues = citationIssues(replacement, citationCount, needsCitation)
    if (isHeading) {
      const [heading, extra] = marked.lexer(replacement, markdownLexerOptions)
      if (heading?.type !== 'heading' || heading.depth !== original.depth || extra) {
        issues.push({
          reason: 'invalid_heading',
          invalidCitationNumbers: [],
          excerpt: revisionExcerpt(replacement),
        })
      }
    }
    if (issues.length)
      failedBlocks.push({ blockId: block.id, rejectedMarkdown: replacement, issues })
    else validEdits.push({ id: block.id, markdown: replacement })
  }
  return { validEdits, failedBlocks }
}

/** Validate the whole response before changing anything; untouched bytes stay intact. */
export function applyReportRevision(
  report: string,
  blocks: readonly ReportBlock[],
  response: unknown,
  citationCount: number,
  options?: ReportRevisionOptions,
): { markdown: string; changedBlockIds: number[] } {
  const { validEdits, failedBlocks } = validateReportRevision(
    report,
    blocks,
    response,
    citationCount,
    options,
  )
  if (failedBlocks.length) throw new ReportRevisionValidationError(failedBlocks)
  const patchMap = new Map(validEdits.map(({ id, markdown }) => [id, markdown]))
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
    const unchangedBlock = normalize(block.markdown.trim()) === normalized
    if (!unchangedBlock) {
      changedRanges.push({ start: normalizedLength, end: normalizedLength + normalized.length })
    }
    const revisedBlock = unchangedBlock ? block.markdown : replacement + trailing
    markdown += revisedBlock
    normalizedLength += normalize(revisedBlock).length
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
