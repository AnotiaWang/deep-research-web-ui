import { computeDynamicReadBudget, sourceReadLimits } from '~~/lib/core/read-source'
import {
  FOLLOWUP_BUDGET_TOPUP,
  type BlackboardExecutedTask,
  type BlackboardLearning,
  type BlackboardScopeConstraints,
  type BlackboardSnapshot,
  type BlackboardSourceCandidate,
  type BlackboardTaskStatus,
} from '~~/shared/types/agent-thread'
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

export type {
  BlackboardExecutedTask,
  BlackboardLearning,
  BlackboardSourceCandidate,
  BlackboardTaskStatus,
} from '~~/shared/types/agent-thread'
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
export type DiscoveredLink = { url: string; title?: string }
export type ReadTaskCandidate = { urls: string[]; researchGoal: string; parentNodeId?: string }
export type ReadTaskPlanningOptions = {
  maxCount: number
  remainingReads: number
  maxUrlsPerTask?: number
  independentReadBudget?: boolean
}
export type ReadTaskSkip = {
  url: string
  reason:
    | 'invalid_url'
    | 'excluded_domain'
    | 'already_read'
    | 'already_attempted'
    | 'not_discovered'
    | 'duplicate'
    | 'over_budget'
}
export type ReadTaskPlan = { tasks: PlannedReadTask[]; skipped: ReadTaskSkip[] }

export interface ScopeConstraintsPatch extends SearchConstraints {
  clearTimeWindow?: boolean
  includeDomainsMode?: 'merge' | 'replace'
  excludeDomains?: string[]
  excludeDomainsMode?: 'merge' | 'replace'
  scopeNotes?: string[]
  scopeNotesMode?: 'append' | 'replace'
}

export function normalizeQueryKey(query: string): string {
  return query.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function normalizeSearchDomains(domains: string[] = []): string[] {
  return [
    ...new Set(
      domains.map((domain) => domain.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean),
    ),
  ].sort()
}

export function isExcludedSource(url: string, domains: readonly string[]): boolean {
  const id = normalizeReadableUrl(url)
  if (!id) return true
  const host = new URL(id).hostname.toLowerCase().replace(/\.$/, '')
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

export function searchPlanKey(plan: SearchPlan, excludeDomains?: string[]): string {
  return JSON.stringify([
    normalizeQueryKey(plan.query),
    plan.intent ?? 'general',
    plan.timeRange,
    plan.startDate,
    plan.endDate,
    normalizeSearchDomains(plan.includeDomains),
    normalizeSearchDomains(excludeDomains),
  ])
}

export function normalizeSourceContent(content: string): string {
  return content.trim().replace(/\s+/g, ' ')
}

export function hashSourceContent(normalizedContent: string): string {
  let first = 0x811c9dc5
  let second = 0x01000193
  for (let index = 0; index < normalizedContent.length; index++) {
    const code = normalizedContent.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x85ebca6b)
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}:${normalizedContent.length}`
}

export function collectExtractedSourceHashes(
  sources: WebSearchResult[],
  findings: ResearchLearning[],
): Record<string, string[]> {
  const hashes = new Map<string, Set<string>>()
  for (const { url, evidence } of findings) {
    const key = normalizeReadableUrl(url)
    if (!key || !evidence) continue
    for (const source of sources) {
      if (source.url !== url || (source.sourceType ?? 'search-result') !== evidence.sourceType)
        continue
      const content = normalizeSourceContent(source.content)
      if (!content.includes(evidence.excerpt)) continue
      const versions = hashes.get(key) ?? new Set<string>()
      versions.add(hashSourceContent(content))
      hashes.set(key, versions)
      break
    }
  }
  return Object.fromEntries([...hashes].map(([url, versions]) => [url, [...versions]]))
}

interface ResearchBlackboardOptions {
  rootQuery: string
  anchorNodeId?: string
  baseConstraints?: SearchConstraints &
    Partial<Pick<BlackboardScopeConstraints, 'excludeDomains' | 'scopeNotes'>>
  breadth?: number
  maxDepth?: number
  currentDepth?: number
  initialLearnings?: ResearchLearning[]
  maxSearches?: number
  maxReads?: number
}

export function createResearchBlackboard(options: ResearchBlackboardOptions) {
  return buildBlackboard(options)
}

export function hydrateResearchBlackboard(snapshot: BlackboardSnapshot) {
  return buildBlackboard(snapshot, JSON.parse(JSON.stringify(snapshot)) as BlackboardSnapshot)
}

function buildBlackboard(
  {
    rootQuery,
    anchorNodeId = '0',
    baseConstraints,
    breadth = 1,
    maxDepth = 1,
    currentDepth = 1,
    initialLearnings = [],
    maxSearches: searchLimit,
    maxReads: readLimit,
  }: ResearchBlackboardOptions,
  snapshot?: BlackboardSnapshot,
) {
  const maxRounds = Math.max(1, maxDepth - currentDepth + 1)
  const preserveCitations = !!snapshot || readLimit !== undefined
  const restoredBudget = snapshot?.budget ?? snapshot
  let maxSearches =
    restoredBudget?.maxSearches ??
    searchLimit ??
    estimateMaxSearches(breadth, currentDepth > 1 ? maxRounds : maxDepth)
  let maxReads = restoredBudget?.maxReads ?? readLimit ?? computeDynamicReadBudget(maxSearches)
  let round = 1
  let usedSearches = restoredBudget?.usedSearches ?? 0
  let usedReads = restoredBudget?.usedReads ?? 0
  const attemptedReadUrls = new Set(
    snapshot?.attemptedReadUrls.flatMap((url) => normalizeReadableUrl(url) ?? []),
  )
  const { excludeDomains, scopeNotes, ...searchConstraints } = baseConstraints ?? {}
  let scope = snapshot?.scopeConstraints ?? {
    searchConstraints: {
      ...searchConstraints,
      includeDomains: searchConstraints.includeDomains && [...searchConstraints.includeDomains],
    },
    excludeDomains: normalizeSearchDomains(excludeDomains),
    scopeNotes: [...(scopeNotes ?? [])],
    version: 0,
  }
  const validNodeIds = new Set(snapshot?.validNodeIds ?? [anchorNodeId])
  validNodeIds.add(anchorNodeId)
  const childCounters = new Map(Object.entries(snapshot?.childCounters ?? {}))
  const seenSearches = new Set(snapshot?.seenSearches)
  const extractedSources = new Map<string, Set<string>>()
  mergeExtractedSourceHashes(snapshot?.extractedSourceHashes ?? {})
  const pendingNodeIds = new Map<string, string | undefined>()
  const pendingReads = new Map<string, string[]>()
  const discoveredSources = new Map<string, BlackboardSourceCandidate>()
  for (const source of snapshot?.discoveredSources ?? []) registerDiscoveredSource(source)
  let learnings: BlackboardLearning[] =
    snapshot?.learnings ??
    deduplicateLearnings(initialLearnings).map((learning) => ({
      ...learning,
      sourceNodeId: anchorNodeId,
    }))
  const executedTasks = snapshot?.executedTasks ?? []
  const executedNodeIds = new Set(executedTasks.map(({ nodeId }) => nodeId))

  function getScopeConstraints(): BlackboardScopeConstraints {
    return structuredClone(scope)
  }

  function serialize(): BlackboardSnapshot {
    const budget = { maxSearches, usedSearches, maxReads, usedReads }
    return JSON.parse(
      JSON.stringify({
        schemaVersion: 2,
        rootQuery,
        anchorNodeId,
        scopeConstraints: scope,
        baseConstraints: {
          ...scope.searchConstraints,
          excludeDomains: scope.excludeDomains,
          scopeNotes: scope.scopeNotes,
        },
        ...budget,
        budget,
        validNodeIds: [...validNodeIds],
        childCounters: Object.fromEntries(childCounters),
        seenSearches: [...seenSearches],
        extractedSourceHashes: Object.fromEntries(
          [...extractedSources].map(([url, hashes]) => [url, [...hashes]]),
        ),
        discoveredSources: [...discoveredSources.values()],
        attemptedReadUrls: [...attemptedReadUrls],
        learnings,
        executedTasks,
      }),
    ) as BlackboardSnapshot
  }

  function updateScopeConstraints(patch: ScopeConstraintsPatch): BlackboardScopeConstraints {
    const constraints = { ...scope.searchConstraints }
    if (patch.clearTimeWindow) {
      delete constraints.startDate
      delete constraints.endDate
      delete constraints.timeRange
    }
    if (patch.startDate !== undefined || patch.endDate !== undefined) {
      delete constraints.timeRange
      if (patch.startDate !== undefined) constraints.startDate = patch.startDate
      if (patch.endDate !== undefined) constraints.endDate = patch.endDate
    } else if (patch.timeRange !== undefined) {
      delete constraints.startDate
      delete constraints.endDate
      constraints.timeRange = patch.timeRange
    }
    if (
      constraints.startDate &&
      constraints.endDate &&
      constraints.startDate > constraints.endDate
    ) {
      throw new InvalidSearchDateRangeError()
    }
    if (patch.intent !== undefined) constraints.intent = patch.intent
    if (patch.sourcePreference !== undefined) constraints.sourcePreference = patch.sourcePreference
    const domains = (existing: string[] | undefined, added: string[], mode?: 'merge' | 'replace') =>
      normalizeSearchDomains(mode === 'replace' ? added : [...(existing ?? []), ...added])
    if (patch.includeDomains) {
      constraints.includeDomains = domains(
        constraints.includeDomains,
        patch.includeDomains,
        patch.includeDomainsMode,
      )
    }
    scope = {
      searchConstraints: constraints,
      excludeDomains: patch.excludeDomains
        ? domains(scope.excludeDomains, patch.excludeDomains, patch.excludeDomainsMode)
        : scope.excludeDomains,
      scopeNotes: patch.scopeNotes
        ? [
            ...new Set([
              ...(patch.scopeNotesMode === 'replace' ? [] : scope.scopeNotes),
              ...patch.scopeNotes,
            ]),
          ]
        : scope.scopeNotes,
      version: scope.version + 1,
    }
    return getScopeConstraints()
  }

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
    seenSearches.add(searchPlanKey(plan, scope.excludeDomains))
  }

  function mergeExtractedSourceHashes(hashes: Record<string, string[]>): void {
    for (const [url, values] of Object.entries(hashes)) {
      const key = normalizeReadableUrl(url)
      if (!key) continue
      const versions = extractedSources.get(key) ?? new Set<string>()
      for (const hash of values) versions.add(hash)
      extractedSources.set(key, versions)
    }
  }

  function recordExtractedSources(sources: WebSearchResult[], findings: ResearchLearning[]): void {
    mergeExtractedSourceHashes(collectExtractedSourceHashes(sources, findings))
  }

  function isSourceCovered({ url, content }: Pick<WebSearchResult, 'url' | 'content'>): boolean {
    const key = normalizeReadableUrl(url)
    return (
      key !== undefined &&
      !!extractedSources.get(key)?.has(hashSourceContent(normalizeSourceContent(content)))
    )
  }

  function remainingSearches(): number {
    return Math.max(0, maxSearches - usedSearches)
  }

  function taskPlanningLimit(maxCount: number): number {
    // Planned tasks reserve slots until their outcomes count as used searches.
    return Math.floor(Math.min(maxCount, remainingSearches() - pendingNodeIds.size))
  }

  function remainingReads(): number {
    return Math.max(0, maxReads - usedReads)
  }

  function hasReadAttempt(url: string): boolean {
    const id = normalizeReadableUrl(url)
    return id !== undefined && attemptedReadUrls.has(id)
  }

  function recordReadAttempts(
    urls: string[],
    options?: { countRepeatedAttempts?: boolean; minimumAttempts?: number },
  ): void {
    const normalized = new Set(urls.map(normalizeReadableUrl))
    let attempts = 0
    for (const id of normalized) {
      if (!id || (!options?.countRepeatedAttempts && attemptedReadUrls.has(id))) continue
      attemptedReadUrls.add(id)
      attempts++
    }
    usedReads += Math.max(attempts, options?.minimumAttempts ?? 0)
  }

  function releasePendingNode(nodeId: string): void {
    pendingNodeIds.delete(nodeId)
    pendingReads.delete(nodeId)
  }

  function grantFollowUpBudget(
    options?: Partial<Record<keyof typeof FOLLOWUP_BUDGET_TOPUP, number>>,
  ): { maxSearches: number; maxReads: number } {
    const { minRemainingSearches, addSearches, minRemainingReads, addReads } = {
      ...FOLLOWUP_BUDGET_TOPUP,
      ...options,
    }
    if (remainingSearches() < minRemainingSearches)
      maxSearches = Math.max(maxSearches + addSearches, usedSearches + minRemainingSearches)
    if (remainingReads() < minRemainingReads)
      maxReads = Math.max(maxReads + addReads, usedReads + minRemainingReads)
    return { maxSearches, maxReads }
  }

  function planTasks(
    candidates: Array<SearchPlan & { parentNodeId?: string }>,
    maxCount: number,
    resolveCandidate = (candidate: SearchPlan, _parentNodeId: string) =>
      resolveSearchPlan(
        {
          ...(scope.searchConstraints.intent && { intent: scope.searchConstraints.intent }),
          ...(scope.searchConstraints.sourcePreference && {
            sourcePreference: scope.searchConstraints.sourcePreference,
          }),
          ...candidate,
        },
        scope.searchConstraints,
      ),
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
      const key = searchPlanKey(plan, scope.excludeDomains)
      if (seenSearches.has(key) || selected.has(key) || [...pendingNodeIds.values()].includes(key))
        continue
      selected.set(key, { ...plan, parentNodeId })
    }

    return Array.from(selected, ([key, { parentNodeId, ...plan }]) => {
      const node = allocateChildNodeId(parentNodeId)
      pendingNodeIds.set(node.nodeId, key)
      return { ...plan, ...node }
    })
  }

  function registerDiscoveredSource(source: BlackboardSourceCandidate): void {
    const url = normalizeReadableUrl(source.url)
    if (!url) return
    const candidate = discoveredSources.get(url)
    if (candidate) {
      candidate.title ||= source.title
      candidate.publishedAt ||= source.publishedAt
      candidate.read ||= source.read
    } else {
      discoveredSources.set(url, { ...source, url })
    }
  }

  function recordDiscoveredSources(
    nodeId: string,
    results: readonly Pick<WebSearchResult, 'url' | 'title' | 'publishedAt' | 'sourceType'>[],
  ): void {
    for (const { url, title, publishedAt, sourceType } of results)
      registerDiscoveredSource({
        url,
        title,
        publishedAt,
        sourceNodeId: nodeId,
        read: sourceType === 'page',
      })
  }

  function recordDiscoveredLinks(nodeId: string, links: readonly DiscoveredLink[]): void {
    recordDiscoveredSources(
      nodeId,
      links.filter(({ url }) => !isExcludedSource(url, scope.excludeDomains)),
    )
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
    candidates: ReadTaskCandidate[],
    options: ReadTaskPlanningOptions,
  ): PlannedReadTask[] {
    return planReadTasksDetailed(candidates, options).tasks
  }

  function planReadTasksDetailed(
    candidates: ReadTaskCandidate[],
    options: ReadTaskPlanningOptions,
  ): ReadTaskPlan {
    const independent = options.independentReadBudget
    const taskLimit = independent ? options.maxCount : taskPlanningLimit(options.maxCount)
    const perTaskLimit = Math.floor(options.maxUrlsPerTask ?? sourceReadLimits.perNode)
    const reservedUrls = new Set([...pendingReads.values()].flat())
    let readsLeft = Math.floor(
      independent
        ? Math.min(options.remainingReads, remainingReads() - reservedUrls.size)
        : options.remainingReads,
    )
    const tasks: PlannedReadTask[] = []
    const skipped: ReadTaskSkip[] = []
    for (const { urls: requestedUrls, researchGoal, parentNodeId } of candidates) {
      const urlLimit = Math.min(perTaskLimit, readsLeft)
      const urls: string[] = []
      for (const requestedUrl of requestedUrls) {
        const url = normalizeReadableUrl(requestedUrl)
        if (!url) {
          skipped.push({ url: requestedUrl, reason: 'invalid_url' })
          continue
        }
        const source = discoveredSources.get(url)
        let reason: ReadTaskSkip['reason'] | undefined
        if (isExcludedSource(url, scope.excludeDomains)) reason = 'excluded_domain'
        else if (source?.read) reason = 'already_read'
        else if (attemptedReadUrls.has(url)) reason = 'already_attempted'
        else if (!source) reason = 'not_discovered'
        else if (reservedUrls.has(url)) reason = 'duplicate'
        else if (!(tasks.length < taskLimit && urls.length < urlLimit)) reason = 'over_budget'

        if (reason) {
          skipped.push({ url: requestedUrl, reason })
        } else {
          urls.push(url)
          reservedUrls.add(url)
        }
      }
      const firstUrl = urls[0]
      if (!firstUrl) continue

      const label = researchGoal.trim().replace(/\s+/g, ' ') || new URL(firstUrl).hostname
      const characters = Array.from(label)
      const query =
        characters.length > 80 ? `${characters.slice(0, 79).join('').trimEnd()}…` : label
      const node = allocateChildNodeId(
        parentNodeId ?? (independent ? discoveredSources.get(firstUrl)?.sourceNodeId : undefined),
      )
      if (independent) pendingReads.set(node.nodeId, urls)
      else pendingNodeIds.set(node.nodeId, undefined)
      readsLeft -= urls.length
      tasks.push({ action: 'read', urls, researchGoal, query, ...node })
    }
    return { tasks, skipped }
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
    action = 'search',
  }: {
    nodeId: string
    parentNodeId: string
    query: string
    researchGoal: string
    status: BlackboardTaskStatus
    learnings?: ResearchLearning[]
    followUpQuestions?: string[]
    error?: string
    action?: 'search' | 'read'
  }): BlackboardLearning[] {
    if (executedNodeIds.has(nodeId)) return []
    // A worker may encounter an error after verifying evidence in an earlier extraction pass.
    const verifiedLearnings = status === 'no_evidence' ? [] : outcomeLearnings
    const attempt = pendingNodeIds.get(nodeId)
    // Failed or timed-out searches may be retried, while still consuming search budget.
    if (attempt && status !== 'error') seenSearches.add(attempt)
    if (action === 'search' || pendingNodeIds.has(nodeId)) usedSearches++
    releasePendingNode(nodeId)
    executedNodeIds.add(nodeId)
    executedTasks.push({
      nodeId,
      parentNodeId,
      action,
      query,
      researchGoal,
      status,
      learningCount: verifiedLearnings.length,
      followUpQuestions: [...followUpQuestions],
      ...(error !== undefined && { error }),
    })
    if (!verifiedLearnings.length) return []

    const previous = learnings
    // V1 callers can upgrade a snippet's evidence to a page. V2 keeps allocated citations frozen.
    const merged = deduplicateLearnings([...previous, ...verifiedLearnings])
    learnings = preserveCitations
      ? [
          ...previous,
          ...merged
            .slice(deduplicateLearnings(previous).length)
            .map((learning) => ({ ...learning, sourceNodeId: nodeId })),
        ]
      : merged.map((learning, index) => ({
          ...learning,
          sourceNodeId: previous[index]?.sourceNodeId ?? nodeId,
        }))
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

  function getExecutedTasks() {
    return executedTasks.map(({ action, ...task }) =>
      preserveCitations ? { ...task, action } : task,
    )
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
    recordDiscoveredLinks,
    markSourceRead,
    isDiscoveredUrl,
    getUnreadSourceCandidates,
    planTasks,
    planReadTasks,
    planReadTasksDetailed,
    recordTaskOutcome,
    remainingSearches,
    remainingReads,
    hasReadAttempt,
    recordReadAttempts,
    releasePendingNode,
    grantFollowUpBudget,
    mergeExtractedSourceHashes,
    getAllSources: () => [...discoveredSources.values()].map((source) => ({ ...source })),
    getScopeConstraints,
    updateScopeConstraints,
    serialize,
    remainingRounds,
    advanceRound,
    getFinalLearnings,
    getValidParentNodeIds,
    getExecutedTasks,
    getLearnings,
  }
}
