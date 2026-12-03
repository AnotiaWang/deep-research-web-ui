import { sourceReadLimits } from '~~/lib/core/read-source'
import type { ResearchLearning } from '~~/shared/types/research-session'
import type { WebSearchResult } from '~~/shared/types/types'
import { estimateMaxSearches } from '~~/shared/utils/research-input'
import { deduplicateLearnings } from '~~/shared/utils/research-learning'
import {
  InvalidSearchDateRangeError,
  resolveSearchPlan,
  type SearchConstraints,
  type SearchPlan,
} from '~~/shared/utils/search-plan'
import { normalizeReadableUrl } from '~~/shared/utils/source-url'

export type BlackboardLearning = ResearchLearning & { sourceNodeId: string }
export type BlackboardTaskStatus = 'verified' | 'no_evidence' | 'error'
export type BlackboardExecutedTask = {
  nodeId: string
  parentNodeId: string
  query: string
  researchGoal: string
  status: BlackboardTaskStatus
  learningCount: number
  followUpQuestions: string[]
  error?: string
}
export type PlannedBlackboardTask = SearchPlan & { nodeId: string; parentNodeId: string }
export type PlannedSearchTask = PlannedBlackboardTask & { action: 'search' }
export type PlannedReadTask = {
  action: 'read'
  urls: string[]
  researchGoal: string
  query: string
  nodeId: string
  parentNodeId: string
}
export type BlackboardSourceCandidate = {
  url: string
  title?: string
  publishedAt?: string
  sourceNodeId: string
  read: boolean
}

export function normalizeQueryKey(query: string): string {
  return query.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function normalizeSearchDomains(domains: string[] = []): string[] {
  return [...new Set(domains.map((domain) => domain.toLowerCase()))].sort()
}

function searchPlanKey(plan: SearchPlan): string {
  return JSON.stringify([
    normalizeQueryKey(plan.query),
    plan.intent ?? 'general',
    plan.timeRange,
    plan.startDate,
    plan.endDate,
    normalizeSearchDomains(plan.includeDomains),
  ])
}

export function createResearchBlackboard({
  rootQuery,
  anchorNodeId = '0',
  baseConstraints,
  breadth,
  maxDepth,
  currentDepth = 1,
  initialLearnings = [],
  maxSearches: searchLimit,
}: {
  rootQuery: string
  anchorNodeId?: string
  baseConstraints?: SearchConstraints
  breadth: number
  maxDepth: number
  currentDepth?: number
  initialLearnings?: ResearchLearning[]
  maxSearches?: number
}) {
  const maxRounds = Math.max(1, maxDepth - currentDepth + 1)
  const maxSearches =
    searchLimit ?? estimateMaxSearches(breadth, currentDepth > 1 ? maxRounds : maxDepth)
  let round = 1
  let usedSearches = 0
  const validNodeIds = new Set([anchorNodeId])
  const childCounters = new Map<string, number>()
  const seenSearches = new Set<string>()
  const extractedSources = new Map<string, Set<string>>()
  const pendingNodeIds = new Set<string>()
  const discoveredSources = new Map<string, BlackboardSourceCandidate>()
  let learnings: BlackboardLearning[] = deduplicateLearnings(initialLearnings).map((learning) => ({
    ...learning,
    sourceNodeId: anchorNodeId,
  }))
  const executedTasks: BlackboardExecutedTask[] = []

  function isValidParentNodeId(candidate?: string): boolean {
    return (
      candidate !== undefined &&
      validNodeIds.has(candidate) &&
      (candidate === anchorNodeId || candidate.startsWith(`${anchorNodeId}-`))
    )
  }

  function allocateChildNodeId(parentNodeId = anchorNodeId): {
    nodeId: string
    parentNodeId: string
  } {
    const resolvedParent = isValidParentNodeId(parentNodeId) ? parentNodeId : anchorNodeId
    let nextIndex = childCounters.get(resolvedParent) ?? 0
    while (validNodeIds.has(`${resolvedParent}-${nextIndex}`)) nextIndex++
    const nodeId = `${resolvedParent}-${nextIndex}`
    childCounters.set(resolvedParent, nextIndex + 1)
    validNodeIds.add(nodeId)
    return { nodeId, parentNodeId: resolvedParent }
  }

  function registerExistingNode(nodeId: string): void {
    validNodeIds.add(nodeId)
  }

  function recordAttemptedSearch(plan: SearchPlan): void {
    seenSearches.add(searchPlanKey(plan))
  }

  function recordExtractedSources(sources: WebSearchResult[], findings: ResearchLearning[]): void {
    for (const { url, evidence } of findings) {
      const key = normalizeReadableUrl(url)
      if (!key || !evidence) continue
      // Match the verified excerpt back to the version that yielded it. A snippet and a full
      // page can share a URL, and later searches can surface new content at that same URL.
      for (const source of sources) {
        if (source.url !== url || (source.sourceType ?? 'search-result') !== evidence.sourceType) {
          continue
        }
        const content = source.content.trim().replace(/\s+/g, ' ')
        if (!content.includes(evidence.excerpt)) continue
        const versions = extractedSources.get(key) ?? new Set<string>()
        versions.add(content)
        extractedSources.set(key, versions)
        break
      }
    }
  }

  function isSourceCovered({ url, content }: Pick<WebSearchResult, 'url' | 'content'>): boolean {
    const key = normalizeReadableUrl(url)
    return (
      key !== undefined && !!extractedSources.get(key)?.has(content.trim().replace(/\s+/g, ' '))
    )
  }

  function remainingSearches(): number {
    return Math.max(0, maxSearches - usedSearches)
  }

  function taskPlanningLimit(maxCount: number): number {
    // Planned tasks reserve slots until their outcomes count as used searches.
    return Math.floor(Math.min(maxCount, remainingSearches() - pendingNodeIds.size))
  }

  function planTasks(
    candidates: Array<SearchPlan & { parentNodeId?: string }>,
    maxCount: number,
    resolveCandidate = (candidate: SearchPlan, _parentNodeId: string) =>
      resolveSearchPlan(candidate, baseConstraints),
  ): PlannedBlackboardTask[] {
    const limit = taskPlanningLimit(maxCount)
    const selected = new Map<string, SearchPlan & { parentNodeId?: string }>()
    for (const { parentNodeId: requestedParent, ...candidate } of candidates) {
      if (selected.size >= limit) break
      if (!normalizeQueryKey(candidate.query)) continue
      const parentNodeId =
        requestedParent && isValidParentNodeId(requestedParent) ? requestedParent : anchorNodeId
      let plan: SearchPlan
      try {
        plan = resolveCandidate(candidate, parentNodeId)
      } catch (error) {
        if (error instanceof InvalidSearchDateRangeError) continue
        throw error
      }
      const key = searchPlanKey(plan)
      if (seenSearches.has(key) || selected.has(key)) continue
      selected.set(key, { ...plan, parentNodeId })
    }

    return Array.from(selected, ([key, { parentNodeId, ...plan }]) => {
      const node = allocateChildNodeId(parentNodeId)
      seenSearches.add(key)
      pendingNodeIds.add(node.nodeId)
      return { ...plan, ...node }
    })
  }

  function recordDiscoveredSources(
    nodeId: string,
    results: Pick<WebSearchResult, 'url' | 'title' | 'publishedAt' | 'sourceType'>[],
  ): void {
    for (const result of results) {
      const url = normalizeReadableUrl(result.url)
      if (!url) continue
      const candidate = discoveredSources.get(url)
      const read = result.sourceType === 'page'
      if (candidate) {
        candidate.title ||= result.title
        candidate.publishedAt ||= result.publishedAt
        candidate.read ||= read
      } else {
        discoveredSources.set(url, {
          url,
          title: result.title,
          publishedAt: result.publishedAt,
          sourceNodeId: nodeId,
          read,
        })
      }
    }
  }

  function markSourceRead(url: string): void {
    const id = normalizeReadableUrl(url)
    const candidate = id && discoveredSources.get(id)
    if (candidate) candidate.read = true
  }

  function isDiscoveredUrl(url: string): boolean {
    const id = normalizeReadableUrl(url)
    return id !== undefined && discoveredSources.has(id)
  }

  function getUnreadSourceCandidates(
    limit = Infinity,
    includeUrl: (url: string) => boolean = () => true,
  ): ReadonlyArray<BlackboardSourceCandidate> {
    const candidates: BlackboardSourceCandidate[] = []
    const maxCount = Math.floor(limit)
    for (const candidate of discoveredSources.values()) {
      if (candidates.length >= maxCount) break
      if (!candidate.read && includeUrl(candidate.url)) candidates.push({ ...candidate })
    }
    return candidates
  }

  function planReadTasks(
    candidates: Array<{ urls: string[]; researchGoal: string; parentNodeId?: string }>,
    options: { maxCount: number; remainingReads: number; maxUrlsPerTask?: number },
  ): PlannedReadTask[] {
    const taskLimit = taskPlanningLimit(options.maxCount)
    const perTaskLimit = Math.floor(options.maxUrlsPerTask ?? sourceReadLimits.perNode)
    let readsLeft = Math.floor(options.remainingReads)
    if (!(taskLimit > 0 && perTaskLimit > 0 && readsLeft > 0)) return []

    const reservedUrls = new Set<string>()
    const tasks: PlannedReadTask[] = []
    for (const { urls: requestedUrls, researchGoal, parentNodeId } of candidates) {
      if (tasks.length >= taskLimit || readsLeft === 0) break
      const urlLimit = Math.min(perTaskLimit, readsLeft)
      const urls: string[] = []
      for (const requestedUrl of requestedUrls) {
        if (urls.length >= urlLimit) break
        const url = normalizeReadableUrl(requestedUrl)
        if (!url || reservedUrls.has(url) || discoveredSources.get(url)?.read !== false) continue
        urls.push(url)
        reservedUrls.add(url)
      }
      const firstUrl = urls[0]
      if (!firstUrl) continue

      const label = researchGoal.trim().replace(/\s+/g, ' ') || new URL(firstUrl).hostname
      const characters = Array.from(label)
      const query =
        characters.length > 80 ? `${characters.slice(0, 79).join('').trimEnd()}…` : label
      const node = allocateChildNodeId(parentNodeId)
      pendingNodeIds.add(node.nodeId)
      readsLeft -= urls.length
      tasks.push({ action: 'read', urls, researchGoal, query, ...node })
    }
    return tasks
  }

  function recordTaskOutcome({
    nodeId,
    parentNodeId,
    query,
    researchGoal,
    status,
    learnings: outcomeLearnings = [],
    followUpQuestions = [],
    error,
  }: {
    nodeId: string
    parentNodeId: string
    query: string
    researchGoal: string
    status: BlackboardTaskStatus
    learnings?: ResearchLearning[]
    followUpQuestions?: string[]
    error?: string
  }): BlackboardLearning[] {
    // A worker may encounter an error after verifying evidence in an earlier extraction pass.
    const verifiedLearnings = status === 'no_evidence' ? [] : outcomeLearnings
    pendingNodeIds.delete(nodeId)
    usedSearches++
    executedTasks.push({
      nodeId,
      parentNodeId,
      query,
      researchGoal,
      status,
      learningCount: verifiedLearnings.length,
      followUpQuestions: [...followUpQuestions],
      ...(error !== undefined && { error }),
    })
    if (!verifiedLearnings.length) return []

    const previous = learnings
    // Deduplication keeps the order of first occurrence, even when later findings add evidence.
    learnings = deduplicateLearnings([...previous, ...verifiedLearnings]).map(
      (learning, index) => ({
        ...learning,
        sourceNodeId: previous[index]?.sourceNodeId ?? nodeId,
      }),
    )
    return learnings.slice(previous.length)
  }

  function remainingRounds(): number {
    return Math.max(0, maxRounds - round + 1)
  }

  function advanceRound(): number {
    return ++round
  }

  function getFinalLearnings(): ResearchLearning[] {
    return learnings.map(({ sourceNodeId, ...learning }) => learning)
  }

  function getValidParentNodeIds(): string[] {
    return [...validNodeIds].filter(isValidParentNodeId)
  }

  function getExecutedTasks(): ReadonlyArray<BlackboardExecutedTask> {
    return executedTasks
  }

  function getLearnings(): ReadonlyArray<BlackboardLearning> {
    return learnings
  }

  return {
    rootQuery,
    anchorNodeId,
    maxRounds,
    get round() {
      return round
    },
    get budget() {
      return { maxSearches, usedSearches }
    },
    isValidParentNodeId,
    allocateChildNodeId,
    registerExistingNode,
    recordAttemptedSearch,
    recordExtractedSources,
    isSourceCovered,
    recordDiscoveredSources,
    markSourceRead,
    isDiscoveredUrl,
    getUnreadSourceCandidates,
    planTasks,
    planReadTasks,
    recordTaskOutcome,
    remainingSearches,
    remainingRounds,
    advanceRound,
    getFinalLearnings,
    getValidParentNodeIds,
    getExecutedTasks,
    getLearnings,
  }
}
