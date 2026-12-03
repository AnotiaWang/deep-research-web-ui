import type { UIElement } from '@json-render/core'
import { GENUI_LIMITS, genuiCatalog } from '~~/shared/genui/catalog'
import type { GenUIComponentName } from '~~/shared/genui/catalog'
import type { GenUIValidationOptions, GenUIValidationResult } from '~~/shared/genui/types'

const components = genuiCatalog.data.components
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype'])

export function isSafeSpecKey(key: string): boolean {
  return !unsafeKeys.has(key)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function filterCitations(value: unknown, maxCitation: number): void {
  if (Array.isArray(value)) {
    for (const entry of value) filterCitations(entry, maxCitation)
  } else if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'citations' && Array.isArray(entry)) {
        value[key] = entry.filter((index) => index <= maxCitation)
      } else {
        filterCitations(entry, maxCitation)
      }
    }
  }
}

interface SubtreeSize {
  height: number
  renderedNodes: number
}

export function validateGenUISpec(
  raw: unknown,
  options?: GenUIValidationOptions,
): GenUIValidationResult {
  if (!isPlainObject(raw) || !Object.hasOwn(raw, 'root') || !Object.hasOwn(raw, 'elements')) {
    return { ok: false, reason: 'invalid_spec' }
  }
  const { root, elements } = raw
  if (
    typeof root !== 'string' ||
    root.length === 0 ||
    root.length > 64 ||
    !isPlainObject(elements)
  ) {
    return { ok: false, reason: 'invalid_spec' }
  }
  if (Object.keys(elements).length > GENUI_LIMITS.maxNodes) {
    return { ok: false, reason: 'node_limit_exceeded' }
  }
  const rawElements = elements

  const sanitizedElements: Record<string, UIElement> = {}
  const sizes = new Map<string, SubtreeSize>()
  const visiting = new Set<string>()
  let prunedCount = 0
  let rootFailure = 'empty_tree'

  function visit(key: string, depth: number, remainingNodes: number): SubtreeSize | undefined {
    if (
      depth > GENUI_LIMITS.maxDepth ||
      remainingNodes < 1 ||
      visiting.has(key) ||
      !isSafeSpecKey(key) ||
      !Object.hasOwn(rawElements, key)
    ) {
      return
    }

    const existing = sizes.get(key)
    if (existing) {
      // A shared subtree still uses a render slot for every instance of every descendant.
      if (
        depth + existing.height - 1 <= GENUI_LIMITS.maxDepth &&
        existing.renderedNodes <= remainingNodes
      ) {
        return existing
      }
      return
    }

    const element = rawElements[key]
    if (
      !isPlainObject(element) ||
      typeof element.type !== 'string' ||
      !Object.hasOwn(components, element.type)
    ) {
      return
    }
    const type = element.type as GenUIComponentName
    const component = components[type]
    const parsed = component.props.safeParse(element.props)
    if (!parsed.success) {
      if (depth === 1) rootFailure = 'invalid_root_props'
      return
    }
    if (options?.maxCitation !== undefined) filterCitations(parsed.data, options.maxCitation)

    const children: string[] = []
    const size = { height: 1, renderedNodes: 1 }
    if (component.slots.length) {
      visiting.add(key)
      const references: unknown[] = Array.isArray(element.children) ? element.children : []
      const limit = Math.min(references.length, GENUI_LIMITS.maxChildrenPerNode)
      prunedCount += references.length - limit
      for (let index = 0; index < limit; index++) {
        const child = references[index]
        if (typeof child !== 'string') {
          prunedCount++
          continue
        }
        const childSize = visit(child, depth + 1, remainingNodes - size.renderedNodes)
        if (!childSize) {
          prunedCount++
          continue
        }
        children.push(child)
        size.height = Math.max(size.height, childSize.height + 1)
        size.renderedNodes += childSize.renderedNodes
      }
      visiting.delete(key)
      if (!children.length && !options?.streaming) return
    }

    sanitizedElements[key] = { type, props: parsed.data, children }
    sizes.set(key, size)
    return size
  }

  const size = visit(root, 1, GENUI_LIMITS.maxNodes)
  if (!size) return { ok: false, reason: rootFailure }
  return {
    ok: true,
    spec: { root, elements: sanitizedElements },
    nodeCount: sizes.size,
    maxDepth: size.height,
    prunedCount,
  }
}
