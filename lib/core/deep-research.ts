import { createSourceReader, sourceReadLimits, type SourceReader } from '~~/lib/core/read-source'
import { assessSearchLearnings, type SearchAssessment } from '~~/shared/utils/search-assessment'
import { deduplicateLearnings } from '~~/shared/utils/research-learning'
import pLimit, { type LimitFunction } from 'p-limit'
import { z } from 'zod'
import { parseStreamingJson, structuredOutputError } from '~~/shared/utils/json'
import type { ConfigAi } from '~~/shared/types/config'
import type { ResearchLearning } from '~~/shared/types/research-session'
import {
  searchPlanSchema,
  InvalidSearchDateRangeError,
  resolveSearchPlan,
  type SearchConstraints,
  type SearchPlan,
  type SearchLimitation,
} from '~~/shared/utils/search-plan'
import type { WebSearchFunction } from '~~/lib/core/web-search'
import { getSearchFailureReason, type SearchFailureReason } from '~~/shared/utils/search-failure'
import { abortable, isAbortError, throwIfAborted } from '~~/shared/utils/abort'
import { toClientErrorMessage } from '~~/shared/utils/redact'
import {
  generateFallbackSearchPlan,
  generateSearchQueries,
  searchQueriesTypeSchema,
  type PartialSearchQuery,
} from '~~/lib/core/search-queries'
import {
  processSearchResult,
  searchResultTypeSchema,
  type PartialProcessedSearchResult,
  type ProcessedSearchResult,
} from '~~/lib/core/extract-learnings'
import {
  createResearchBlackboard,
  normalizeQueryKey,
  normalizeSearchDomains,
  type BlackboardTaskStatus,
} from '~~/lib/core/research-blackboard'
import {
  createResearchOrchestrator,
  reflectResearchSchema,
  type OrchestratorRoundSummary,
  type PartialReflectResearchResult,
} from '~~/lib/core/reflect-research'

export type { ResearchResult } from '~~/shared/types/research-session'

export type ResearchStep =
  | {
      type: 'generating_query'
      result: PartialSearchQuery
      nodeId: string
      parentNodeId?: string
      researchRound?: number
    }
  | { type: 'generating_query_reasoning'; delta: string; nodeId: string }
  | {
      type: 'generated_query'
      query: string
      result: PartialSearchQuery
      nodeId: string
    }
  | { type: 'reading_source'; nodeId: string }
  | { type: 'searching'; query: string; nodeId: string; searchPlan?: SearchPlan; attempt?: number }
  | {
      type: 'search_complete'
      results: WebSearchResult[]
      nodeId: string
      limitations?: SearchLimitation[]
    }
  | {
      type: 'processing_search_result'
      query: string
      result: PartialProcessedSearchResult
      nodeId: string
    }
  | {
      type: 'processing_search_result_reasoning'
      delta: string
      nodeId: string
    }
  | {
      type: 'node_complete'
      result?: ProcessedSearchResult
      nodeId: string
    }
  | { type: 'no_evidence'; assessment: SearchAssessment; nodeId: string }
  | {
      type: 'error'
      message: string
      nodeId: string
      searchFailureReason?: SearchFailureReason
      retrySearchPlan?: SearchPlan
    }
  | { type: 'complete'; learnings: ProcessedSearchResult['learnings'] }

type ResearchNodeTask = PartialSearchQuery & {
  nodeId: string
  parentNodeId: string
  query: string
}

type ResearchRuntime = {
  query: string
  rootQuery: string
  language: Locale
  searchLanguage?: Locale
  aiConfig: ConfigAi
  webSearchFunction: WebSearchFunction
  reader: SourceReader
  progress: (step: ResearchStep) => void
  signal?: AbortSignal
}

type ResearchNodeOutcome = {
  status: BlackboardTaskStatus
  learnings: ResearchLearning[]
  followUpQuestions: string[]
  error?: string
  plan?: SearchPlan
  attemptedSearches: SearchPlan[]
}

export async function deepResearch({
  query,
  originalQuery,
  breadth,
  maxDepth,
  languageCode: language,
  aiConfig,
  searchLanguageCode: searchLanguage,
  searchConstraints,
  learnings,
  onProgress,
  currentDepth,
  nodeId = '0',
  retryNode,
  sourceUrls,
  sourceReader,
  webSearchFunction,
  pLimitInstance,
  maxSearches,
  signal,
}: {
  query: string
  /** Root user goal preserved when retrying a subtree. */
  originalQuery?: string
  breadth: number
  maxDepth: number
  languageCode: Locale
  aiConfig: ConfigAi
  searchLanguageCode?: Locale
  searchConstraints?: SearchConstraints
  learnings?: ResearchLearning[]
  currentDepth: number
  nodeId?: string
  retryNode?: { id: string; label: string; researchGoal?: string; searchPlan?: PartialSearchQuery }
  onProgress: (step: ResearchStep) => void
  webSearchFunction: WebSearchFunction
  sourceUrls?: string[]
  sourceReader?: SourceReader
  pLimitInstance?: LimitFunction
  /** Optional cap on planned tasks. Recovery attempts stay within their worker. */
  maxSearches?: number
  signal?: AbortSignal
}) {
  throwIfAborted(signal)
  const rootQuery = originalQuery ?? query
  const limit = pLimitInstance ?? pLimit(2)
  const reader =
    sourceReader ??
    createSourceReader(webSearchFunction.readSource, signal, {
      concurrency: Math.min(sourceReadLimits.concurrency, limit.concurrency),
    })
  const progress = (step: ResearchStep) => {
    throwIfAborted(signal)
    onProgress(step)
  }
  const runtime: ResearchRuntime = {
    query,
    rootQuery,
    language,
    searchLanguage,
    aiConfig,
    webSearchFunction,
    reader,
    progress,
    signal,
  }
  const readUrls = reader.available ? sourceUrls?.slice(0, sourceReadLimits.perNode) : undefined
  const retry = retryNode && retryNode.id !== '0' && !readUrls?.length ? retryNode : undefined
  const anchorNodeId = retry?.id ?? nodeId
  const blackboard = createResearchBlackboard({
    rootQuery,
    anchorNodeId,
    baseConstraints: searchConstraints,
    breadth,
    maxDepth,
    currentDepth,
    initialLearnings: learnings,
    maxSearches,
  })
  const executedPlans = new Map<string, SearchPlan>()
  let requestedSearchScope: SearchConstraints | undefined
  const constraintsForParent = (parentId: string) =>
    executedPlans.get(parentId) ?? searchConstraints
  let errorNodeId = anchorNodeId
  const currentResearchRound = () => currentDepth + blackboard.round - 1

  async function runRound(tasks: ResearchNodeTask[]) {
    const executedCount = blackboard.getExecutedTasks().length
    const learningCount = blackboard.getLearnings().length
    const numFollowUpQuestions = Math.max(1, Math.ceil(breadth / Math.pow(2, blackboard.round)))
    const outcomes = await Promise.all(
      tasks.map((task) =>
        limit(() =>
          executeResearchNode(task, runtime, {
            searchConstraints: constraintsForParent(task.parentNodeId),
            requestedSearchScope,
            numFollowUpQuestions,
            sourceUrls: readUrls,
          }),
        ),
      ),
    )
    // Commit in plan order so evidence and citations remain stable across concurrent workers.
    for (const [index, task] of tasks.entries()) {
      const outcome = outcomes[index]!
      const plan = outcome.plan
      if (plan) executedPlans.set(task.nodeId, plan)
      for (const attempt of outcome.attemptedSearches) blackboard.recordAttemptedSearch(attempt)
      blackboard.recordTaskOutcome({
        ...outcome,
        nodeId: task.nodeId,
        parentNodeId: task.parentNodeId,
        query: plan?.query ?? task.query,
        researchGoal: plan?.researchGoal ?? task.researchGoal ?? rootQuery,
      })
    }
    blackboard.advanceRound()
    return {
      roundTasks: blackboard.getExecutedTasks().slice(executedCount),
      newLearnings: blackboard.getLearnings().slice(learningCount),
    }
  }

  try {
    const maxInitialTasks = Math.min(breadth, blackboard.remainingSearches())
    let initialTasks: ResearchNodeTask[] = []
    if (maxInitialTasks > 0) {
      if (readUrls?.length) {
        const task = { query, researchGoal: query, ...blackboard.allocateChildNodeId() }
        progress({
          type: 'generating_query',
          result: task,
          nodeId: task.nodeId,
          parentNodeId: task.parentNodeId,
          researchRound: currentResearchRound(),
        })
        progress({ type: 'node_complete', nodeId: anchorNodeId })
        initialTasks = [task]
      } else if (retry) {
        initialTasks = [
          {
            ...retry.searchPlan,
            nodeId: retry.id,
            parentNodeId: retry.id.slice(0, retry.id.lastIndexOf('-')) || retry.id,
            query: retry.label,
            researchGoal: retry.researchGoal ?? retry.searchPlan?.researchGoal ?? rootQuery,
          },
        ]
      } else {
        const initialPlan = await generateInitialTasks(
          blackboard,
          {
            query,
            originalQuery: rootQuery,
            learnings: learnings?.map((item) => item.learning),
            numQueries: maxInitialTasks,
            language,
            searchLanguage,
            searchConstraints,
            searchProvider: webSearchFunction.provider,
            aiConfig,
            signal,
          },
          progress,
          currentResearchRound(),
        )
        initialTasks = initialPlan.tasks
        requestedSearchScope = initialPlan.requestedSearchScope
      }
    }
    for (const task of initialTasks) blackboard.registerExistingNode(task.nodeId)
    let lastRound = await runRound(initialTasks)

    if (
      initialTasks.length &&
      !sourceUrls?.length &&
      blackboard.remainingRounds() > 0 &&
      blackboard.remainingSearches() > 0
    ) {
      const anchorDefaults = inferAnchorDefaults([...executedPlans.values()])
      const orchestrator = createResearchOrchestrator({
        rootQuery,
        anchorNodeId,
        language,
        searchLanguage,
        searchConstraints: requestedSearchScope
          ? applySearchScopeDefaults(constraintsForParent(anchorNodeId) ?? {}, requestedSearchScope)
          : constraintsForParent(anchorNodeId),
        searchProvider: webSearchFunction.provider,
        aiConfig,
      })
      errorNodeId =
        lastRound.roundTasks.find((task) => task.learningCount > 0)?.nodeId ?? anchorNodeId
      orchestrator.seedInitialTurn({
        query,
        initialLearnings: learnings?.map((item) => item.learning),
        plannedTasks: initialTasks.map((task) => ({
          ...task,
          researchGoal: task.researchGoal ?? rootQuery,
          searchPlan: executedPlans.get(task.nodeId),
        })),
      })

      while (blackboard.remainingRounds() > 0 && blackboard.remainingSearches() > 0) {
        const maxNextTasks = Math.min(breadth, blackboard.remainingSearches())
        errorNodeId =
          lastRound.roundTasks.find((task) => task.learningCount > 0)?.nodeId ?? anchorNodeId
        const result = await reflectOnRound(
          orchestrator,
          {
            ...lastRound,
            round: blackboard.round - 1,
            remainingRounds: blackboard.remainingRounds(),
            remainingSearches: blackboard.remainingSearches(),
            maxNextTasks,
            anchorNodeId,
            validParentNodeIds: blackboard.getValidParentNodeIds(),
            totalLearningsCount: blackboard.getLearnings().length,
          },
          errorNodeId,
          progress,
          signal,
        )
        if (!result || result.decision === 'finish') break
        const tasks = blackboard.planTasks(
          result.nextTasks,
          maxNextTasks,
          (candidate, parentId) => {
            const plan =
              !retry && parentId === anchorNodeId
                ? applySearchScopeDefaults(candidate, anchorDefaults)
                : candidate
            return resolveSearchPlan(plan, constraintsForParent(parentId), requestedSearchScope)
          },
        )
        if (!tasks.length) break
        for (const task of tasks) {
          progress({
            type: 'generating_query',
            result: task,
            nodeId: task.nodeId,
            parentNodeId: task.parentNodeId,
            researchRound: currentResearchRound(),
          })
          progress({
            type: 'generated_query',
            query: task.query,
            result: task,
            nodeId: task.nodeId,
          })
        }
        lastRound = await runRound(tasks)
      }
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    console.error(error)
    progress({
      type: 'error',
      message:
        error instanceof Error ? toClientErrorMessage(error.message) : 'Something went wrong',
      nodeId: errorNodeId,
    })
  }

  throwIfAborted(signal)
  const finalLearnings = blackboard.getFinalLearnings()
  if (anchorNodeId === '0') progress({ type: 'complete', learnings: finalLearnings })
  return { learnings: finalLearnings }
}

function inferAnchorDefaults(plans: SearchPlan[]): SearchConstraints {
  const first = plans[0]
  if (!first) return {}

  // Shared initial filters provide defaults for cross-cutting searches without their own scope.
  const domainKey = (domains?: string[]) => normalizeSearchDomains(domains).join(',')
  const domains = domainKey(first.includeDomains)
  const hasSharedDomains =
    domains && plans.every((plan) => domainKey(plan.includeDomains) === domains)
  const hasSharedWindow =
    (first.timeRange || first.startDate || first.endDate) &&
    plans.every(
      ({ timeRange, startDate, endDate }) =>
        timeRange === first.timeRange && startDate === first.startDate && endDate === first.endDate,
    )
  return {
    ...(hasSharedDomains && { includeDomains: first.includeDomains }),
    ...(hasSharedWindow && {
      timeRange: first.timeRange,
      startDate: first.startDate,
      endDate: first.endDate,
    }),
  }
}

function applySearchScopeDefaults<T extends SearchConstraints>(
  plan: T,
  defaults: SearchConstraints,
): T {
  const { includeDomains, ...timeWindow } = defaults
  return {
    ...plan,
    ...(!plan.includeDomains?.length && includeDomains && { includeDomains }),
    ...(!(plan.timeRange || plan.startDate || plan.endDate) && timeWindow),
  }
}

async function generateInitialTasks(
  blackboard: ReturnType<typeof createResearchBlackboard>,
  options: Parameters<typeof generateSearchQueries>[0] & { numQueries: number },
  progress: ResearchRuntime['progress'],
  researchRound: number,
) {
  const { anchorNodeId } = blackboard
  const addresses = new Map<number, ReturnType<typeof blackboard.allocateChildNodeId>>()
  const stream = generateSearchQueries(options)
  let tasks: ResearchNodeTask[] = []
  let requestedSearchScope: SearchConstraints | undefined
  for await (const chunk of parseStreamingJson(
    stream.fullStream,
    searchQueriesTypeSchema,
    (value) => Array.isArray(value?.queries) && !!value.queries[0]?.query,
  )) {
    throwIfAborted(options.signal)
    if (chunk.type === 'object' && chunk.value.queries) {
      requestedSearchScope = chunk.value.requestedSearchScope
      tasks = []
      for (const [index, candidate] of chunk.value.queries.entries()) {
        if (tasks.length >= options.numQueries) break
        const query = typeof candidate?.query === 'string' ? candidate.query.trim() : ''
        if (!query || query === 'undefined') continue
        let address = addresses.get(index)
        if (!address) {
          address = blackboard.allocateChildNodeId()
          addresses.set(index, address)
        }
        const task = { ...candidate, ...address, query }
        progress({ type: 'generating_query', result: task, ...address, researchRound })
        tasks.push(task)
      }
    } else if (chunk.type === 'reasoning') {
      progress({ type: 'generating_query_reasoning', delta: chunk.delta, nodeId: anchorNodeId })
    } else if (chunk.type === 'error' || chunk.type === 'bad-end') {
      const message = chunk.type === 'error' ? chunk.message : structuredOutputError(chunk)
      progress({ type: 'error', message, nodeId: anchorNodeId })
      return { tasks: [] }
    }
  }
  const validatedScope =
    searchQueriesTypeSchema.shape.requestedSearchScope.parse(requestedSearchScope)
  progress({ type: 'node_complete', nodeId: anchorNodeId })
  for (const task of tasks) {
    progress({ type: 'generated_query', query: task.query, result: task, nodeId: task.nodeId })
  }
  return { tasks, requestedSearchScope: validatedScope }
}

async function reflectOnRound(
  orchestrator: ReturnType<typeof createResearchOrchestrator>,
  summary: OrchestratorRoundSummary,
  nodeId: string,
  progress: ResearchRuntime['progress'],
  signal?: AbortSignal,
) {
  let reflection: PartialReflectResearchResult | undefined
  for await (const chunk of orchestrator.reflectAndPlan(summary, { signal })) {
    if (chunk.type === 'reasoning') {
      progress({ type: 'generating_query_reasoning', delta: chunk.delta, nodeId })
    } else if (chunk.type === 'object') {
      reflection = chunk.value
    } else {
      const message = chunk.type === 'error' ? chunk.message : structuredOutputError(chunk)
      progress({ type: 'error', message, nodeId })
      return
    }
  }
  // Wait for the full stream to confirm the final JSON before scheduling any tasks.
  return reflectResearchSchema.parse(reflection)
}

async function executeResearchNode(
  task: ResearchNodeTask,
  {
    query,
    rootQuery,
    language,
    searchLanguage,
    aiConfig,
    webSearchFunction,
    reader,
    progress,
    signal,
  }: ResearchRuntime,
  {
    searchConstraints,
    requestedSearchScope,
    numFollowUpQuestions,
    sourceUrls = [],
  }: {
    searchConstraints?: SearchConstraints
    requestedSearchScope?: SearchConstraints
    numFollowUpQuestions: number
    sourceUrls?: string[]
  },
): Promise<ResearchNodeOutcome> {
  const { nodeId } = task
  let nodeLearnings: ResearchLearning[] = []
  let searchingWeb = false
  let plan: SearchPlan | undefined
  const attemptedSearches: SearchPlan[] = []
  try {
    throwIfAborted(signal)
    plan = resolveSearchPlan(searchPlanSchema.parse(task), searchConstraints, requestedSearchScope)
    let searchResult: PartialProcessedSearchResult = {}
    let assessment: SearchAssessment | undefined
    let extractionRetried = false
    let readAttempted = false
    let missingQuestions = ''
    const planFallbackSearch = () =>
      generateFallbackSearchPlan({
        query,
        originalQuery: rootQuery,
        language,
        searchLanguage,
        searchConstraints,
        searchProvider: webSearchFunction.provider,
        aiConfig,
        signal,
        onReasoning: (delta) =>
          progress({
            type: 'generating_query_reasoning',
            delta,
            nodeId,
          }),
      })
    for (let attempt = sourceUrls.length ? 0 : 1; attempt <= 2; attempt++) {
      throwIfAborted(signal)
      if (attempt > 0) {
        attemptedSearches.push(plan)
        progress({
          type: 'searching',
          query: plan.query,
          searchPlan: plan,
          attempt,
          nodeId,
        })
      }
      let limitations: SearchLimitation[] = []
      let results: WebSearchResult[]
      if (attempt === 0) {
        progress({ type: 'reading_source', nodeId })
        readAttempted = true
        const pages = await Promise.all(sourceUrls.map((url) => reader.read({ url })))
        results = pages.filter((page): page is WebSearchResult => !!page)
        if (!results.length) {
          plan = await planFallbackSearch()
          continue
        }
      } else {
        searchingWeb = true
        results = await abortable(
          webSearchFunction(plan.query, {
            ...plan,
            maxResults: 5,
            lang: searchLanguage ?? language,
            signal,
            onNotice: (value) => {
              limitations = value
            },
          }),
          signal,
        )
        searchingWeb = false
      }
      throwIfAborted(signal)
      progress({
        type: 'search_complete',
        results: sourceMetadata(results),
        limitations,
        nodeId,
      })
      reader.remember(results)
      while (true) {
        const searchResultGenerator = processSearchResult({
          query: plan.query,
          searchPlan: plan,
          searchProvider: webSearchFunction.provider,
          repairExtraction: extractionRetried,
          canRead: reader.available && !readAttempted,
          researchGoal: [plan.researchGoal, missingQuestions].filter(Boolean).join('\n'),
          results,
          numFollowUpQuestions,
          language,
          aiConfig,
          signal,
        })
        searchResult = {}

        for await (const chunk of parseStreamingJson(
          searchResultGenerator.fullStream,
          searchResultTypeSchema,
          (value) => Array.isArray(value.learnings),
        )) {
          throwIfAborted(signal)
          if (chunk.type === 'object') {
            searchResult = chunk.value
            progress({
              type: 'processing_search_result',
              result: chunk.value,
              query: plan.query,
              nodeId,
            })
          } else if (chunk.type === 'reasoning') {
            progress({
              type: 'processing_search_result_reasoning',
              delta: chunk.delta,
              nodeId,
            })
          } else if (chunk.type === 'error') {
            throw new Error(chunk.message)
          } else if (chunk.type === 'bad-end') {
            throw new Error(structuredOutputError(chunk))
          }
        }

        const validated = searchResultTypeSchema
          .extend({ relevantUrls: z.array(z.string()) })
          .parse(searchResult)
        const checked = assessSearchLearnings(
          validated.learnings,
          results,
          validated.relevantUrls,
          extractionRetried,
        )
        assessment = checked.assessment
        nodeLearnings = deduplicateLearnings([...nodeLearnings, ...checked.learnings])
        searchResult = { ...validated, learnings: nodeLearnings }
        if (reader.available && !readAttempted && validated.readRequests?.length) {
          readAttempted = true
          const candidates = selectReadCandidates(validated.readRequests, results)
          if (candidates.length) {
            progress({ type: 'reading_source', nodeId })
            const pages = await Promise.all(candidates.map((source) => reader.read(source)))
            const read = pages.filter((page): page is WebSearchResult => !!page)
            if (read.length) {
              // Both versions remain available for exact excerpt validation.
              missingQuestions = validated.readRequests
                .map((request) => request.question)
                .join('\n')
              results = [...results, ...read]
              progress({
                type: 'search_complete',
                results: sourceMetadata(results),
                limitations,
                nodeId,
              })
              continue
            }
          }
        }
        const needsRepair =
          !checked.learnings.length &&
          (assessment.reason === 'unmatched_quotes' || assessment.reason === 'unmatched_sources')
        if (!needsRepair || extractionRetried) break
        extractionRetried = true
      }
      if (searchResult.learnings?.length || attempt === 2) break
      if (attempt === 0) {
        plan = await planFallbackSearch()
        continue
      }
      const rewrite = searchResult.rewriteQuery?.trim()
      if (!rewrite || normalizeQueryKey(rewrite) === normalizeQueryKey(plan.query)) break
      // The extractor can change only query text. All filters remain frozen.
      plan = { ...plan, query: rewrite }
    }
    const followUpQuestions = searchResult.followUpQuestions ?? []
    if (!nodeLearnings.length) {
      progress({ type: 'no_evidence', assessment: assessment!, nodeId })
      return { status: 'no_evidence', learnings: [], followUpQuestions, plan, attemptedSearches }
    }
    const result = { learnings: nodeLearnings, followUpQuestions }
    progress({ type: 'node_complete', result, nodeId })
    return { status: 'verified', ...result, plan, attemptedSearches }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    if (nodeLearnings.length) {
      progress({
        type: 'node_complete',
        result: { learnings: nodeLearnings, followUpQuestions: [] },
        nodeId,
      })
    }
    console.error(`Error in node ${nodeId} for query ${task.query}`, error)
    const searchFailureReason = searchingWeb ? getSearchFailureReason(error) : undefined
    // Provider errors may echo credentials. This message is forwarded to the client.
    const message = searchFailureReason
      ? 'The search provider request failed.'
      : toClientErrorMessage(error instanceof Error ? error.message : String(error))
    const retrySearchPlan =
      error instanceof InvalidSearchDateRangeError ? error.retrySearchPlan : undefined
    progress({
      type: 'error',
      message,
      nodeId,
      searchFailureReason,
      ...(retrySearchPlan && { retrySearchPlan }),
    })
    return {
      status: 'error',
      learnings: nodeLearnings,
      followUpQuestions: [],
      error: message,
      plan,
      attemptedSearches,
    }
  }
}

/** Requested search snippets that have not already been read as full pages. */
function selectReadCandidates(
  requests: NonNullable<ProcessedSearchResult['readRequests']>,
  results: WebSearchResult[],
) {
  return [...new Set(requests.map((request) => request.sourceId))]
    .map((id) => results[id])
    .filter(
      (source): source is WebSearchResult =>
        !!source &&
        source.sourceType !== 'page' &&
        !results.some((page) => page.url === source.url && page.sourceType === 'page'),
    )
    .slice(0, sourceReadLimits.perNode)
}

/** The UI/history only need unique source metadata, never full page bodies. */
function sourceMetadata(results: WebSearchResult[]): WebSearchResult[] {
  const sources = new Map<string, WebSearchResult>()
  for (const { content: _content, ...source } of results) {
    sources.set(source.url, { ...sources.get(source.url), ...source, content: '' })
  }
  return [...sources.values()]
}
