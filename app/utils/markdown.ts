import DOMPurify from 'dompurify'
import type { Token } from 'marked'
import type { ResearchLearning } from '~~/shared/types/research-session'
import { isMarkdownBlock, markdownParser } from '~~/shared/utils/markdown-blocks'

export { splitMarkdownBlocks } from '~~/shared/utils/markdown-blocks'

type CitationSource = Pick<ResearchLearning, 'url' | 'title'>

export function learningsSignature(learnings: ReadonlyArray<CitationSource>) {
  return JSON.stringify(learnings.map(({ url, title }) => [url, title || url]))
}

type MarkdownBlock = { id: number; markdown: string; token: Token }
type MarkdownBlockState = {
  source: string
  blocks: MarkdownBlock[]
  definitions: string
  resumeOffset: number
  stableCount: number
}

export function splitStreamingMarkdownBlocks(
  source: string,
  previous?: MarkdownBlockState,
): MarkdownBlockState {
  if (source === previous?.source) return previous

  const resume =
    previous?.resumeOffset && source.startsWith(previous.source) && !source.includes('\r')
      ? previous
      : undefined
  const offset = resume?.resumeOffset ?? 0
  const tokens = markdownParser.lexer(source.slice(offset))
  const definitions = Object.entries(tokens.links)
  // Later definitions can change inline tokens in any earlier block.
  if (resume && definitions.length) return splitStreamingMarkdownBlocks(source)

  const blocks = resume ? resume.blocks.slice(0, resume.stableCount) : []
  let stableCount = blocks.length
  let resumeOffset = offset
  let tokenOffset = offset
  let paragraphBeforeBlank = false
  let lastToken: Token | undefined
  for (const token of tokens) {
    // Marked normalizes line endings and can synthesize raw text. Only use offsets that
    // still match the source; a checkpoint always starts at an intact top-level line.
    if (tokenOffset !== -1 && source.startsWith(token.raw, tokenOffset)) {
      const startsLine = tokenOffset > 0 && source[tokenOffset - 1] === '\n'
      const atxHeading = token.type === 'heading' && /^ {0,3}#{1,6}[ \t\n]/.test(token.raw)
      const nextProse = paragraphBeforeBlank && /^\p{L}/u.test(token.raw)
      if (startsLine && (atxHeading || nextProse) && source.indexOf('\n', tokenOffset) !== -1) {
        stableCount = blocks.length
        resumeOffset = tokenOffset
      }
      tokenOffset += token.raw.length
    } else {
      tokenOffset = -1
    }
    paragraphBeforeBlank =
      lastToken?.type === 'paragraph' && token.type === 'space' && /\n[ \t]*\n$/.test(token.raw)
    lastToken = token
    if (isMarkdownBlock(token)) blocks.push({ id: blocks.length, markdown: token.raw, token })
  }

  return {
    source,
    blocks,
    definitions: definitions.length ? JSON.stringify(definitions) : '',
    resumeOffset: definitions.length ? 0 : resumeOffset,
    stableCount,
  }
}

const allowedTags = [
  'a',
  'blockquote',
  'br',
  'code',
  'del',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'ol',
  'p',
  'pre',
  'span',
  'strong',
  'sup',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'ul',
]

const allowedAttributes = [
  'aria-label',
  'class',
  'colspan',
  'data-citation-index',
  'href',
  'rel',
  'rowspan',
  'start',
  'target',
  'title',
]

export function toSafeHttpUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

export function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]!,
  )
}

export function createCitationHtml(label: string, url: string, title: string) {
  const safeUrl = toSafeHttpUrl(url)
  const index = parseCitationIndex(label.match(/^\[(\d+)\]$/)?.[1])
  if (!safeUrl || index === undefined) return escapeHtml(label)

  // Use aria-label rather than title so the browser tooltip does not cover CitationPopover.
  const ariaLabel = title ? `${label} ${title}` : label
  return `<sup class="citation-ref" data-citation-index="${index}"><a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(ariaLabel)}">${escapeHtml(label)}</a></sup>`
}

export function parseCitationIndex(value: string | null | undefined) {
  if (!value || !/^\d+$/.test(value)) return
  const index = Number(value)
  if (Number.isSafeInteger(index) && index > 0) return index
}

export function appendReportSources(
  markdown: string,
  sources: ReadonlyArray<{ url: string; title?: string; citationNumber?: number }>,
  heading = 'Sources',
) {
  if (!sources.length) return markdown

  const lastSection = markdownParser
    .lexer(markdown)
    .findLast((token) => token.type === 'heading' && token.depth <= 2)
  if (
    lastSection?.type === 'heading' &&
    lastSection.text.trim().toLowerCase() === heading.trim().toLowerCase()
  ) {
    return markdown
  }

  const lines = sources.map(({ url, title, citationNumber }, index) => {
    const safeUrl = toSafeHttpUrl(url)
    const label = (title || url).replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>~&]/g, '\\$&')
    // Explicit citation labels keep sparse numbers when rendered as Markdown.
    const ref = `\\[${citationNumber ?? index + 1}\\] ${label}`
    return safeUrl ? `- [${ref}](<${safeUrl.replace(/>/g, '%3E')}>)` : `- ${ref}`
  })
  return `${markdown.trimEnd()}\n\n## ${heading}\n\n${lines.join('\n')}`
}

export function readCitationAnchor(target: Element, learnings: ReadonlyArray<ResearchLearning>) {
  const anchor = target.closest<HTMLAnchorElement>('sup.citation-ref[data-citation-index] > a')
  if (!anchor) return

  const index = parseCitationIndex(anchor.parentElement?.getAttribute('data-citation-index'))
  if (
    index === undefined ||
    parseCitationIndex(anchor.textContent?.match(/^\[(\d+)\]$/)?.[1]) !== index
  )
    return
  const learning = learnings[index - 1]
  if (!learning || toSafeHttpUrl(learning.url) !== anchor.href) return
  return { anchor, index, learning }
}

export function getCitationIndex(event: MouseEvent, learnings: ReadonlyArray<ResearchLearning>) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  if (!(event.target instanceof Element)) return
  const citation = readCitationAnchor(event.target, learnings)
  if (!citation) return
  event.preventDefault()
  return citation.index
}

const defaultRenderer = new markdownParser.Renderer()
let markdownTemplate: HTMLTemplateElement | undefined

export function renderSafeMarkdown(
  markdown: string | Token[],
  learnings: ReadonlyArray<ResearchLearning> = [],
) {
  if (!import.meta.client) return ''

  const renderer = learnings.length ? new markdownParser.Renderer() : defaultRenderer
  if (learnings.length) {
    const renderText = renderer.text
    const renderLink = renderer.link
    let insideLink = false
    renderer.link = function (token) {
      insideLink = true
      try {
        return renderLink.call(this, token)
      } finally {
        insideLink = false
      }
    }
    renderer.text = function (token) {
      const html = renderText.call(this, token)
      if (insideLink || token.type !== 'text' || token.tokens || token.escaped) return html
      return html.replace(/\[(\d+)\]/g, (label, number) => {
        const index = parseCitationIndex(number)
        const learning = index === undefined ? undefined : learnings[index - 1]
        return learning
          ? createCitationHtml(label, learning.url, learning.title || learning.url)
          : label
      })
    }
  }
  const options = { ...markdownParser.defaults, renderer, silent: true, async: false as const }
  // Marked's loose task-list renderer edits inline tokens. Keep cached lexer output reusable.
  const rendered =
    typeof markdown === 'string'
      ? markdownParser.parse(markdown, options)
      : markdownParser.parser(structuredClone(markdown), options)
  const sanitized = DOMPurify.sanitize(rendered, {
    ALLOWED_TAGS: allowedTags,
    ALLOWED_ATTR: allowedAttributes,
    ADD_URI_SAFE_ATTR: ['aria-label'],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
  })

  const template = (markdownTemplate ??= document.createElement('template'))
  template.innerHTML = sanitized
  template.content.querySelectorAll('a').forEach((anchor) => {
    const safeUrl = toSafeHttpUrl(anchor.getAttribute('href') ?? '')
    if (!safeUrl) {
      anchor.replaceWith(...anchor.childNodes)
      return
    }

    anchor.href = safeUrl
    anchor.target = '_blank'
    anchor.rel = 'noopener noreferrer'
  })
  template.content.querySelectorAll('[data-citation-index]').forEach((reference) => {
    const link = reference.querySelector(':scope > a')
    if (!link || !readCitationAnchor(link, learnings)) {
      reference.removeAttribute('data-citation-index')
    }
  })

  return template.innerHTML
}
