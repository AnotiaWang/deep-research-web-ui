import { splitMarkdownBlocks } from '~~/shared/utils/markdown-blocks'

type Block = ReturnType<typeof splitMarkdownBlocks>[number]
type Match = readonly [before: number, after: number]
type ComparableBlock = { block: Block; key: number; kind: string }

export type ReportDiffBlock =
  | { kind: 'unchanged' | 'added'; after: Block }
  | { kind: 'removed'; before: Block }
  | { kind: 'modified'; before: Block; after: Block }

const MAX_LCS_CELLS = 1_000_000

export function diffReportBlocks(previous: string, current: string): ReportDiffBlock[] {
  const keys = new Map<string, number>()
  function readBlocks(markdown: string): ComparableBlock[] {
    return splitMarkdownBlocks(markdown).map((block) => {
      const { token } = block
      let kind: string = token.type
      if (token.type === 'heading') kind = `heading:${token.depth}`
      if (token.type === 'code') kind = `code:${token.lang?.trim().toLowerCase() ?? ''}`
      const raw = block.markdown.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
      const signature = `${kind}\0${raw}`
      const key = keys.get(signature) ?? keys.size
      keys.set(signature, key)
      return { block, key, kind }
    })
  }

  const before = readBlocks(previous)
  const after = readBlocks(current)
  const { prefix, suffix } = commonEdges(before, after)
  const left = before.slice(prefix, before.length - suffix)
  const right = after.slice(prefix, after.length - suffix)
  const useExact = (left.length + 1) * (right.length + 1) <= MAX_LCS_CELLS
  const anchors =
    !left.length || !right.length
      ? []
      : useExact
        ? lcsMatches(left, right)
        : uniqueMatches(left, right)
  const result: ReportDiffBlock[] = after
    .slice(0, prefix)
    .map(({ block }) => ({ kind: 'unchanged', after: block }))
  let beforeStart = 0
  let afterStart = 0
  for (const [beforeStop, afterStop] of [...anchors, [left.length, right.length] as const]) {
    appendChanges(result, left.slice(beforeStart, beforeStop), right.slice(afterStart, afterStop))
    const unchanged = right[afterStop]
    if (unchanged) result.push({ kind: 'unchanged', after: unchanged.block })
    beforeStart = beforeStop + 1
    afterStart = afterStop + 1
  }
  for (const { block } of after.slice(after.length - suffix))
    result.push({ kind: 'unchanged', after: block })
  return result
}

function commonEdges(before: ComparableBlock[], after: ComparableBlock[]) {
  const limit = Math.min(before.length, after.length)
  let prefix = 0
  while (prefix < limit && before[prefix]!.key === after[prefix]!.key) prefix++
  let suffix = 0
  while (suffix < limit - prefix && before.at(-suffix - 1)!.key === after.at(-suffix - 1)!.key)
    suffix++
  return { prefix, suffix }
}

function appendChanges(
  result: ReportDiffBlock[],
  before: ComparableBlock[],
  after: ComparableBlock[],
) {
  // Unique anchors in large reports can still surround runs of identical repeated blocks.
  const { prefix, suffix } = commonEdges(before, after)
  for (const { block } of after.slice(0, prefix)) result.push({ kind: 'unchanged', after: block })

  const removed = before.slice(prefix, before.length - suffix)
  const added = after.slice(prefix, after.length - suffix)
  // Unequal or incompatible runs have no reliable one-to-one correspondence.
  if (
    removed.length === added.length &&
    removed.every(({ kind }, index) => kind === added[index]!.kind)
  ) {
    removed.forEach((old, index) => {
      const next = added[index]!
      result.push(
        old.key === next.key
          ? { kind: 'unchanged', after: next.block }
          : { kind: 'modified', before: old.block, after: next.block },
      )
    })
  } else {
    for (const { block } of removed) result.push({ kind: 'removed', before: block })
    for (const { block } of added) result.push({ kind: 'added', after: block })
  }
  for (const { block } of after.slice(after.length - suffix))
    result.push({ kind: 'unchanged', after: block })
}

function lcsMatches(before: ComparableBlock[], after: ComparableBlock[]): Match[] {
  const stride = after.length + 1
  const lengths = new Uint32Array((before.length + 1) * stride)
  for (let left = before.length - 1; left >= 0; left--) {
    for (let right = after.length - 1; right >= 0; right--) {
      const cell = left * stride + right
      lengths[cell] =
        before[left]!.key === after[right]!.key
          ? lengths[cell + stride + 1]! + 1
          : Math.max(lengths[cell + stride]!, lengths[cell + 1]!)
    }
  }

  const matches: Match[] = []
  let left = 0
  let right = 0
  while (left < before.length && right < after.length) {
    const cell = left * stride + right
    if (before[left]!.key === after[right]!.key) matches.push([left++, right++])
    else if (lengths[cell + stride]! >= lengths[cell + 1]!) left++
    else right++
  }
  return matches
}

function uniquePositions(blocks: ComparableBlock[]) {
  const positions = new Map<number, number>()
  blocks.forEach(({ key }, index) => positions.set(key, positions.has(key) ? -1 : index))
  return positions
}

function uniqueMatches(before: ComparableBlock[], after: ComparableBlock[]): Match[] {
  const beforePositions = uniquePositions(before)
  const afterPositions = uniquePositions(after)
  const matches: Match[] = []
  let last = -1
  for (const [key, left] of beforePositions) {
    const right = afterPositions.get(key)
    if (left < 0 || right === undefined || right <= last) continue
    matches.push([left, right])
    last = right
  }
  return matches
}
