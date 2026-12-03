import { applySpecPatch, parseSpecStreamLine } from '@json-render/core'
import type { Spec } from '@json-render/core'
import { GENUI_LIMITS } from '~~/shared/genui/catalog'
import { specToMarkdown } from '~~/shared/genui/markdown'
import type { GenUIValidationOptions, MixedSegment } from '~~/shared/genui/types'
import { isSafeSpecKey, validateGenUISpec } from '~~/shared/genui/validate'

const encoder = new TextEncoder()

function patchPath(path: unknown): string[] | null {
  if (typeof path !== 'string' || (path !== '/root' && !path.startsWith('/elements/'))) return null
  const keys = path
    .slice(1)
    .split('/')
    .map((key) => key.replace(/~1/g, '/').replace(/~0/g, '~'))
  return keys.every(isSafeSpecKey) ? keys : null
}

function valueAt(value: unknown, path: string[]): unknown {
  for (const key of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined
    if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

export function parseSpecBlock(
  raw: string,
  options?: GenUIValidationOptions,
): { spec: Spec | null; bytes: number; reason?: string } {
  const bytes = encoder.encode(raw).byteLength
  if (bytes > GENUI_LIMITS.maxBlockBytes) return { spec: null, bytes, reason: 'block_too_large' }

  const draft: Spec = { root: '', elements: {} }
  let applied = false
  let malformed = false
  let copiedBytes = 0

  for (const line of raw.split(/\r\n|\n|\r/)) {
    if (!line.trim()) continue
    const patch = parseSpecStreamLine(line)
    if (!patch) {
      malformed = true
      continue
    }
    const path = patchPath(patch.path)
    if (!path) continue

    try {
      switch (patch.op) {
        case 'add':
        case 'replace':
          if (!Object.hasOwn(patch, 'value')) {
            malformed = true
            continue
          }
          applySpecPatch(draft, patch)
          break
        case 'remove':
          applySpecPatch(draft, patch)
          break
        case 'move':
        case 'copy': {
          const from = patchPath(patch.from)
          if (!from) continue
          const value = valueAt(draft, from)
          if (value === undefined) continue
          if (patch.op === 'move') {
            if (from.every((key, index) => key === path[index])) continue
            applySpecPatch(draft, patch)
          } else {
            // The library aliases copied objects. Make a bounded JSON copy to keep the draft acyclic.
            const serialized = JSON.stringify(value)
            copiedBytes += encoder.encode(serialized).byteLength
            if (copiedBytes > GENUI_LIMITS.maxBlockBytes) {
              return { spec: null, bytes, reason: 'block_too_large' }
            }
            applySpecPatch(draft, { op: 'add', path: patch.path, value: structuredClone(value) })
          }
          break
        }
        case 'test':
          continue
        default:
          malformed = true
          continue
      }
      applied = true
    } catch {
      malformed = true
    }
  }

  let parsed: unknown = draft
  if (!applied) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { spec: null, bytes, reason: 'invalid_json' }
    }
  } else if (malformed && !options?.streaming) {
    return { spec: null, bytes, reason: 'invalid_jsonl' }
  }

  const result = validateGenUISpec(parsed, options)
  return result.ok ? { spec: result.spec, bytes } : { spec: null, bytes, reason: result.reason }
}

type SpecSegment = Omit<Extract<MixedSegment, { type: 'spec' }>, 'id'>
type ScannedSegment = SpecSegment | { type: 'markdown'; markdown: string }

interface Fence {
  marker: string
  isSpec: boolean
  bodyStart: number
}

function readSpec(raw: string, closed: boolean, streaming: boolean): SpecSegment {
  const isStreaming = !closed && streaming
  const { spec, bytes, reason } = parseSpecBlock(raw, { streaming: isStreaming })
  if (!spec && !isStreaming && import.meta.dev) {
    console.debug('[genui] dropped invalid spec block:', reason)
  }
  return {
    type: 'spec',
    raw,
    closed,
    spec,
    pending: isStreaming && !spec && reason !== 'block_too_large',
    bytes,
  }
}

function* scanMixedMarkdown(markdown: string, streaming = false): Generator<ScannedSegment> {
  let fence: Fence | undefined
  let markdownStart = 0

  for (const match of markdown.matchAll(/([^\r\n]*)(?:\r\n|\n|\r|$)/g)) {
    const [rawLine, line = ''] = match
    if (!rawLine) break
    const start = match.index
    const next = start + rawLine.length
    const [, indent = '', marker = '', info = ''] = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line) ?? []

    if (fence) {
      if ((!fence.isSpec || !indent) && marker.startsWith(fence.marker) && !info.trim()) {
        if (fence.isSpec) {
          yield readSpec(markdown.slice(fence.bodyStart, start), true, streaming)
          markdownStart = next
        }
        fence = undefined
      }
      continue
    }

    if (!marker) continue
    if (marker[0] === '`' && info.includes('`')) continue
    const isSpec = !indent && marker[0] === '`' && /^spec$/i.test(info.trim())
    fence = { marker, isSpec, bodyStart: next }
    if (isSpec && start > markdownStart) {
      yield { type: 'markdown', markdown: markdown.slice(markdownStart, start) }
    }
  }

  if (fence?.isSpec) {
    yield readSpec(markdown.slice(fence.bodyStart), false, streaming)
  } else if (markdownStart < markdown.length) {
    yield { type: 'markdown', markdown: markdown.slice(markdownStart) }
  }
}

/** Keep the original text slices, adding separators only next to generated Markdown. */
export function renderMixedMarkdown(
  markdown: string,
  specLimit: number,
  streaming = false,
): MixedSegment[] {
  const segments: MixedSegment[] = []
  let specCount = 0
  let buffer = ''
  let generatedLast = false

  function append(value: string, generated = false): void {
    if (!value) return
    if (buffer && (generated || generatedLast)) {
      const trailing = buffer.match(/(?:\r\n|\r|\n)[ \t]*(?:(?:\r\n|\r|\n)[ \t]*)?$/)?.[0] ?? ''
      const leading = value.match(/^(?:[ \t]*(?:\r\n|\r|\n)){1,2}/)?.[0] ?? ''
      const breaks = (trailing + leading).match(/\r\n|\r|\n/g)?.length ?? 0
      const eol = (trailing + leading).match(/\r\n|\r|\n/)?.[0] ?? '\n'
      buffer += eol.repeat(Math.max(0, 2 - breaks))
    }
    buffer += value
    generatedLast = generated
  }

  function flush(): void {
    if (buffer) segments.push({ type: 'markdown', id: `md-${segments.length}`, markdown: buffer })
    buffer = ''
    generatedLast = false
  }

  for (const segment of scanMixedMarkdown(markdown, streaming)) {
    if (segment.type === 'markdown') {
      append(segment.markdown)
    } else if (++specCount <= specLimit) {
      flush()
      segments.push({ ...segment, id: `spec-${segments.length}` })
    } else if (segment.spec) {
      append(specToMarkdown(segment.spec), true)
    }
  }
  flush()
  return segments
}

export function splitMixedMarkdownAndSpecs(
  markdown: string,
  options?: { streaming?: boolean },
): MixedSegment[] {
  return renderMixedMarkdown(markdown, GENUI_LIMITS.maxSpecBlocksPerDoc, options?.streaming).filter(
    (segment) => segment.type === 'spec' || segment.markdown.trim().length > 0,
  )
}

export function specToJsonlFence(spec: Spec): string {
  const lines = [JSON.stringify({ op: 'add', path: '/root', value: spec.root })]
  for (const key of Object.keys(spec.elements).sort()) {
    const path = `/elements/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`
    lines.push(JSON.stringify({ op: 'add', path, value: spec.elements[key] }))
  }
  return ['```spec', ...lines, '```'].join('\n')
}

export function extractSpecCitations(spec: Spec): number[] {
  const citations = new Set<number>()
  const visitedProps = new WeakSet<object>()
  const visitedElements = new Set<string>()

  function collect(value: unknown): void {
    if (value === null || typeof value !== 'object' || visitedProps.has(value)) return
    visitedProps.add(value)
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'citations' && Array.isArray(entry)) {
        for (const index of entry) {
          if (Number.isInteger(index) && index >= 1 && index <= GENUI_LIMITS.maxCitationIndex) {
            citations.add(index)
          }
        }
      } else {
        collect(entry)
      }
    }
  }

  function visit(key: string): void {
    const element = spec.elements[key]
    if (!element || visitedElements.has(key) || !Object.hasOwn(spec.elements, key)) return
    visitedElements.add(key)
    collect(element.props)
    for (const child of element.children ?? []) visit(child)
  }

  visit(spec.root)
  return [...citations].sort((a, b) => a - b)
}

export function extractAllCitedIndices(markdown: string, maxCitation: number): number[] {
  const indices = new Set<number>()
  for (const segment of scanMixedMarkdown(markdown)) {
    if (segment.type === 'markdown') {
      for (const match of segment.markdown.matchAll(/\[(\d+)\](?!\()/g)) {
        indices.add(Number(match[1]))
      }
    } else if (segment.spec) {
      for (const index of extractSpecCitations(segment.spec)) indices.add(index)
    }
  }
  return [...indices].filter((index) => index >= 1 && index <= maxCitation).sort((a, b) => a - b)
}
