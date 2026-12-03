import type { ResearchLearning } from '~~/shared/types/research-session'
import { estimateMaxSearches } from '~~/shared/utils/research-input'
import { deduplicateLearnings } from '~~/shared/utils/research-learning'
import {
  InvalidSearchDateRangeError,
  resolveSearchPlan,
  type SearchConstraints,
  type SearchPlan,
} from '~~/shared/utils/search-plan'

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
  const pendingNodeIds = new Set<string>()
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

  function remainingSearches(): number {
    return Math.max(0, maxSearches - usedSearches)
  }

  function planTasks(
    candidates: Array<SearchPlan & { parentNodeId?: string }>,
    maxCount: number,
    resolveCandidate = (candidate: SearchPlan, _parentNodeId: string) =>
      resolveSearchPlan(candidate, baseConstraints),
  ): PlannedBlackboardTask[] {
    // Reserve slots for planned tasks until their outcomes count as used searches.
    const limit = Math.floor(Math.min(maxCount, remainingSearches() - pendingNodeIds.size))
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
    planTasks,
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
