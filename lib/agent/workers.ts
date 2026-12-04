import {
  processSearchResult,
  searchResultTypeSchema,
  validateDiscoveredLinks,
  type ProcessedSearchResult,
} from '~~/lib/core/extract-learnings'
import {
  createSourceReader,
  sourceReadLimits,
  type ReadSourceFunction,
} from '~~/lib/core/read-source'
import { writeFinalReport, type WriteFinalReportParams } from '~~/lib/core/report'
import {
  collectExtractedSourceHashes,
  hashSourceContent,
  isExcludedSource,
  normalizeSourceContent,
} from '~~/lib/core/research-blackboard'
import type { WebSearchFunction } from '~~/lib/core/web-search'
import { extractAllCitedIndices } from '~~/shared/genui/index'
import type {
  AgentToolProgressEvent,
  BlackboardScopeConstraints,
  GraphSourceRef,
  ThreadRunMeta,
  WorkerNodeOutcome,
} from '~~/shared/types/agent-thread'
import type { ConfigAi } from '~~/shared/types/config'
import type {
  ExtractionReasoningPassKind,
  ResearchLearning,
  ResearchReadTarget,
} from '~~/shared/types/research-session'
import type { WebSearchResult } from '~~/shared/types/types'
import {
  abortable,
  isAbortError,
  isTimeoutError,
  OperationTimeoutError,
  throwIfAborted,
} from '~~/shared/utils/abort'
import { agentApiLimits } from '~~/shared/utils/agent-api'
import { parseStreamingJson, removeJsonMarkdown, structuredOutputError } from '~~/shared/utils/json'
import {
  applyReportRevision,
  findReportBlocksForPatch,
  listReportHeadings,
  ReportRevisionValidationError,
  reportRevisionSchema,
  stripReportSourcesSection,
  validateReportRevision,
} from '~~/shared/utils/report-revision'
import { deduplicateLearnings } from '~~/shared/utils/research-learning'
import {
  assessSearchLearnings,
  mergeSearchAssessments,
  type SearchAssessment,
} from '~~/shared/utils/search-assessment'
import { getSearchFailureReason, type SearchFailureReason } from '~~/shared/utils/search-failure'
import type { LearningAnchorFailure } from '~~/shared/utils/search-learning'
import {
  resolveSearchPlan,
  searchPlanSchema,
  type SearchLimitation,
  type SearchPlan,
} from '~~/shared/utils/search-plan'
import { cleanSearchResults, normalizeReadableUrl } from '~~/shared/utils/source-url'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'

export const DEFAULT_EXTRACTION_PASS_TIMEOUT_MS = 60_000

export interface WorkerDeps {
  aiConfig: ConfigAi
  webSearchFunction?: WebSearchFunction
  readSource?: ReadSourceFunction
  signal?: AbortSignal
  /** Soft per-pass timeout for evidence extraction so one stalled LLM call cannot exhaust the whole tool deadline. */
  extractionPassTimeoutMs?: number
}

interface EvidenceWorkerInput {
  nodeId: string
  parentNodeId: string
  rootQuery: string
  language: string
  scopeConstraints: BlackboardScopeConstraints
  coveredSourceHashes: Record<string, string[]>
  attemptedReadUrls: string[]
  numFollowUpQuestions?: number
}

export interface AutoReadPool {
  remainingReads(): number
  reserve(candidates: readonly string[]): string[]
}

export interface SearchWorkerInput extends EvidenceWorkerInput {
  plan: SearchPlan
  searchLanguage?: string
  remainingReads: number
  autoReadPool?: AutoReadPool
}

export interface ReadSourcesWorkerInput extends EvidenceWorkerInput {
  urls: string[]
  researchGoal: string
}

export interface WriteReportWorkerInput {
  rootQuery: string
  learnings: ResearchLearning[]
  language: string
  title?: string
  focusInstruction?: string
  sections?: string[]
}

export interface PatchReportWorkerInput {
  rootQuery: string
  currentReport: string
  currentCitationCount: number
  learnings: ResearchLearning[]
  language: string
  instruction: string
  targetCitations?: number[]
  targetHeadings?: string[]
  targetLearning?: string
  includeDocumentIntro?: boolean
}

export function runSearchWorker(
  input: SearchWorkerInput,
  deps: WorkerDeps,
): AsyncGenerator<AgentToolProgressEvent> {
  return runEvidenceWorker(input, deps)
}

export function runReadSourcesWorker(
  input: ReadSourcesWorkerInput,
  deps: WorkerDeps,
): AsyncGenerator<AgentToolProgressEvent> {
  return runEvidenceWorker(input, deps)
}

const finalExtractionSchema = searchResultTypeSchema.extend({
  relevantUrls: searchResultTypeSchema.shape.relevantUrls.unwrap(),
})

const searchFailureMessages: Record<SearchFailureReason, string> = {
  timeout: 'The search provider did not respond in time.',
  rate_limit: 'The search provider is rate limiting requests.',
  authentication: 'The search provider denied access. Check the API key and permissions.',
  network: 'Could not reach the search provider. Check the network or proxy, or switch providers.',
}

type TokenUsage = NonNullable<ThreadRunMeta['tokenUsage']>
type ReadRequest = Omit<ResearchReadTarget, 'status'>

function addTokenUsage(total: TokenUsage, usage: TokenUsage) {
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens'] as const) {
    const count = usage[key]
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0)
      total[key] = (total[key] ?? 0) + count
  }
}

function createExtractionPassSignal(parentSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(parentSignal?.reason)
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason)
  } else {
    parentSignal?.addEventListener('abort', forwardAbort, { once: true })
  }
  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort(new OperationTimeoutError('Evidence extraction timed out.'))
        }, timeoutMs)
      : undefined
  return {
    signal: controller.signal,
    timedOut: () => !parentSignal?.aborted && isTimeoutError(controller.signal.reason),
    cleanup() {
      if (timer !== undefined) clearTimeout(timer)
      parentSignal?.removeEventListener('abort', forwardAbort)
    },
  }
}

async function* runEvidenceWorker(
  input: SearchWorkerInput | ReadSourcesWorkerInput,
  {
    aiConfig,
    webSearchFunction,
    readSource = webSearchFunction?.readSource,
    signal,
    extractionPassTimeoutMs = DEFAULT_EXTRACTION_PASS_TIMEOUT_MS,
  }: WorkerDeps,
): AsyncGenerator<AgentToolProgressEvent> {
  const { nodeId, parentNodeId, language, scopeConstraints } = input
  const explicitRead = 'urls' in input
  const autoReadPool = explicitRead ? undefined : input.autoReadPool
  const readLimit = explicitRead ? input.urls.length : input.remainingReads
  const reader = createSourceReader(readSource, signal, {
    maxReads: autoReadPool
      ? sourceReadLimits.perNode
      : Math.min(sourceReadLimits.perNode, readLimit),
    initialAttemptedUrls: input.attemptedReadUrls,
  })
  const allowed = (url: string) => !isExcludedSource(url, scopeConstraints.excludeDomains)
  const allowedResult = (source: WebSearchResult) =>
    allowed(source.url) && (!source.finalUrl || allowed(source.finalUrl))
  const isCovered = ({ url, content }: WebSearchResult) => {
    const key = normalizeReadableUrl(url)
    return (
      !!key &&
      input.coveredSourceHashes[key]?.includes(hashSourceContent(normalizeSourceContent(content)))
    )
  }
  const discovered = new Map<string, GraphSourceRef>()
  const discoveredLinks = new Map<string, ReturnType<typeof validateDiscoveredLinks>[number]>()
  const retrieved = new Set<string>()
  const assessments: SearchAssessment[] = []
  const timings = { searchMs: 0, readMs: 0, extractMs: 0 }
  const tokenUsage: TokenUsage = {}
  let extractStartedAt: number | undefined
  const outcome: WorkerNodeOutcome = {
    nodeId,
    parentNodeId,
    action: explicitRead ? 'read' : 'search',
    query: explicitRead ? input.researchGoal : input.plan.query,
    researchGoal: (explicitRead ? input.researchGoal : input.plan.researchGoal) || input.rootQuery,
    status: 'no_evidence',
    attemptedSearches: [],
    discoveredSources: [],
    learnings: [],
    followUpQuestions: [],
    limitations: [],
    readUrlsAttempted: [],
    extractedSourceHashes: {},
  }
  const finish = (): AgentToolProgressEvent => {
    if (extractStartedAt !== undefined) timings.extractMs += performance.now() - extractStartedAt
    outcome.discoveredSources = [...discovered.values()]
    if (discoveredLinks.size) outcome.discoveredLinks = [...discoveredLinks.values()]
    outcome.readUrlsAttempted = reader.getAttemptedUrls()
    const [baseline, ...subsequent] = assessments
    if (baseline)
      outcome.assessment = mergeSearchAssessments(baseline, subsequent, outcome.learnings.length)
    if (Object.keys(tokenUsage).length) outcome.tokenUsage = tokenUsage
    outcome.timings = timings
    return { type: 'worker_complete', nodeId, outcome }
  }
  function recordSources(sources: WebSearchResult[]): GraphSourceRef[] {
    for (const { url, title, publishedAt, score, sourceType } of sources) {
      const key = normalizeReadableUrl(url)!
      const previous = discovered.get(key)
      discovered.set(key, {
        url,
        title: title ?? previous?.title,
        publishedAt: publishedAt ?? previous?.publishedAt,
        score: score ?? previous?.score,
        sourceType: previous?.sourceType === 'page' ? 'page' : sourceType,
      })
    }
    return [...discovered.values()]
  }

  async function* readPages(
    requests: ReadRequest[],
    passId?: string,
  ): AsyncGenerator<AgentToolProgressEvent, { page: WebSearchResult; question: string }[]> {
    if (!requests.length) return []
    const startedAt = performance.now()
    const targets = requests.map((request): ResearchReadTarget => ({
      ...request,
      question: request.question.slice(0, agentApiLimits.questionChars),
      status: 'reading',
    }))
    // Start the reserved reads before handing control back to the event consumer.
    // Handle rejections immediately, including while the generator is paused at a yield.
    const pending = new Map(
      targets.map((target, index) => [
        index,
        reader.read(target).then(
          (page) => ({ index, page }),
          (error: unknown) => ({ index, error }),
        ),
      ]),
    )
    const pages: { page: WebSearchResult; question: string }[] = []
    let next = Promise.race(pending.values())
    try {
      yield { type: 'reading_source', nodeId, passId, urls: targets.map(({ url }) => url), targets }
      // Publish each result on arrival while retaining request order for extraction.
      while (pending.size) {
        const result = await next
        if ('error' in result) throw result.error
        const { index, page } = result
        pending.delete(index)
        if (pending.size) next = Promise.race(pending.values())
        throwIfAborted(signal)
        const accepted = page && allowedResult(page) ? page : undefined
        const target = targets[index]!
        if (accepted) pages[index] = { page: accepted, question: target.question }
        yield {
          type: 'read_target_complete',
          nodeId,
          passId,
          target: {
            ...target,
            title: accepted?.title ?? target.title,
            status: accepted ? 'ok' : 'failed',
          },
        }
      }
    } finally {
      timings.readMs += performance.now() - startedAt
    }
    return pages.filter(Boolean)
  }

  let searchingWeb = false
  let readAttempted = explicitRead
  let repaired = false
  let passNumber = 0
  try {
    throwIfAborted(signal)
    const plan = explicitRead
      ? undefined
      : resolveSearchPlan(
          {
            intent: scopeConstraints.searchConstraints.intent,
            sourcePreference: scopeConstraints.searchConstraints.sourcePreference,
            ...searchPlanSchema.parse(input.plan),
          },
          scopeConstraints.searchConstraints,
        )
    let limitations: SearchLimitation[] = []
    let fetched: WebSearchResult[]
    if (explicitRead) {
      const urls = [...new Set(input.urls.map(normalizeReadableUrl))]
        .filter((url): url is string => !!url && allowed(url) && !reader.hasReadAttempt(url))
        .slice(0, sourceReadLimits.perNode)
      outcome.readUrls = urls
      const pages = yield* readPages(urls.map((url) => ({ url, question: input.researchGoal })))
      fetched = pages.map(({ page }) => page)
    } else {
      if (!webSearchFunction || !plan) throw new Error('Web search is unavailable.')
      outcome.plan = plan
      outcome.query = plan.query
      yield { type: 'searching', nodeId, query: plan.query, searchPlan: plan, attempt: 1 }
      throwIfAborted(signal)
      outcome.attemptedSearches.push(plan)
      searchingWeb = true
      const startedAt = performance.now()
      try {
        fetched = await abortable(
          webSearchFunction(plan.query, {
            ...plan,
            maxResults: 5,
            ...(input.searchLanguage && { lang: input.searchLanguage }),
            signal,
            onNotice(value) {
              limitations = value
            },
          }),
          signal,
        )
      } finally {
        timings.searchMs += performance.now() - startedAt
      }
      searchingWeb = false
    }
    throwIfAborted(signal)
    fetched = fetched.filter(allowedResult)
    if (!explicitRead) {
      fetched = cleanSearchResults(fetched, { targetLanguage: input.searchLanguage ?? language })
      for (const { url } of fetched) retrieved.add(normalizeReadableUrl(url)!)
    }
    reader.remember(fetched)
    outcome.limitations = [...new Set([...outcome.limitations, ...limitations])]
    yield {
      type: 'search_complete',
      nodeId,
      results: recordSources(fetched),
      limitations: outcome.limitations,
      ...(!explicitRead && { retrievedCount: retrieved.size }),
    }
    let results = fetched.filter((source) => !isCovered(source))
    if (fetched.length && !results.length) {
      assessments.push({
        ...assessSearchLearnings([], [], []).assessment,
        reason: 'already_extracted',
        resultsCount: fetched.length,
      })
    } else if (explicitRead && !results.length) {
      assessments.push(assessSearchLearnings([], [], []).assessment)
    } else if (!explicitRead && !results.length) {
      assessments.push(assessSearchLearnings([], [], []).assessment)
    } else {
      let passKind: ExtractionReasoningPassKind = 'initial'
      let missingQuestions: string[] = []
      let alreadyExtracted: string[] | undefined
      let repairAnchorFailures: LearningAnchorFailure[] | undefined
      let readRequests: ProcessedSearchResult['readRequests']
      let pageLinks: ReturnType<typeof validateDiscoveredLinks> = []
      while (true) {
        const passId = String(++passNumber)
        extractStartedAt = performance.now()
        const passTimeout = createExtractionPassSignal(signal, extractionPassTimeoutMs)
        let extraction: ReturnType<typeof finalExtractionSchema.parse>
        try {
          const stream = processSearchResult({
            query: outcome.query,
            searchPlan: plan,
            searchProvider: webSearchFunction?.provider,
            repairExtraction: passKind === 'repair',
            repairAnchorFailures,
            alreadyExtracted,
            canRead:
              reader.available &&
              !readAttempted &&
              (autoReadPool?.remainingReads() ?? reader.remainingReads()) > 0,
            focusQuery: explicitRead ? input.researchGoal : undefined,
            researchGoal: [
              outcome.researchGoal,
              ...scopeConstraints.scopeNotes,
              ...missingQuestions,
            ].join('\n'),
            results,
            language,
            aiConfig,
            signal: passTimeout.signal,
            numFollowUpQuestions: input.numFollowUpQuestions,
          })
          let raw = ''
          let finishReason: string | undefined
          async function* capture() {
            for await (const part of stream.fullStream) {
              throwIfAborted(passTimeout.signal)
              if (part.type === 'finish') {
                finishReason = part.finishReason
                addTokenUsage(tokenUsage, part.totalUsage)
              }
              if (part.type === 'text-delta') raw += part.text
              yield part
            }
          }
          yield {
            type: 'extracting',
            nodeId,
            passId,
            learningCount: outcome.learnings.length,
            pass: {
              kind: passKind,
              inputCount: results.length,
            },
          }
          for await (const event of parseStreamingJson(capture(), finalExtractionSchema, (value) =>
            Array.isArray(value.learnings),
          )) {
            if (event.type === 'reasoning') {
              yield { type: 'extracting_reasoning', nodeId, passId, passKind, delta: event.delta }
            } else if (event.type === 'error' || event.type === 'bad-end') {
              throw new Error(event.type === 'error' ? event.message : structuredOutputError(event))
            }
          }
          throwIfAborted(passTimeout.signal)
          if (finishReason === 'error' || finishReason === 'content-filter')
            throw new Error(structuredOutputError({ finishReason }))
          extraction = finalExtractionSchema.parse(JSON.parse(removeJsonMarkdown(raw)))
        } catch (passError) {
          if (passTimeout.timedOut()) {
            if (extractStartedAt !== undefined) {
              timings.extractMs += performance.now() - extractStartedAt
              extractStartedAt = undefined
            }
            if (outcome.learnings.length) break
            outcome.status = 'error'
            outcome.error = 'Evidence extraction timed out.'
            yield { type: 'worker_error', nodeId, message: outcome.error }
            yield finish()
            return
          }
          throw passError
        } finally {
          passTimeout.cleanup()
        }
        const checked = assessSearchLearnings(
          extraction.learnings,
          results,
          extraction.relevantUrls,
          passKind === 'repair',
        )
        assessments.push(checked.assessment)
        outcome.learnings = deduplicateLearnings([...outcome.learnings, ...checked.learnings])
        const proposedLinks = extraction.discoveredLinks?.filter(({ url }) => allowed(url))
        if (proposedLinks?.length) {
          pageLinks = validateDiscoveredLinks(
            [...pageLinks, ...proposedLinks],
            results.filter(({ sourceType }) => sourceType === 'page'),
          )
          for (const link of pageLinks) discoveredLinks.set(normalizeReadableUrl(link.url)!, link)
        }
        outcome.followUpQuestions = extraction.followUpQuestions.slice(
          0,
          input.numFollowUpQuestions ?? 3,
        )
        for (const [url, hashes] of Object.entries(
          collectExtractedSourceHashes(results, checked.learnings),
        )) {
          outcome.extractedSourceHashes[url] = [
            ...new Set([...(outcome.extractedSourceHashes[url] ?? []), ...hashes]),
          ]
        }
        timings.extractMs += performance.now() - extractStartedAt
        extractStartedAt = undefined
        yield {
          type: 'extracting',
          nodeId,
          passId,
          learningCount: outcome.learnings.length,
          pass: {
            kind: passKind,
            findingsCount: checked.assessment.findingsCount,
            verifiedCount: checked.assessment.verifiedCount,
            assessmentReason: checked.assessment.reason,
          },
        }

        if (extraction.readRequests) readRequests = extraction.readRequests
        const repairAnchors = !repaired && checked.anchorFailures.length > 0
        if (!repairAnchors && reader.available && !readAttempted && readRequests?.length) {
          const candidates = new Map<string, ReadRequest>()
          for (const { sourceId, question } of readRequests) {
            const source = results[sourceId]
            const url = source && normalizeReadableUrl(source.url)
            if (!url || candidates.has(url) || reader.hasReadAttempt(url)) continue
            if (
              results.some(
                (result) =>
                  result.sourceType === 'page' && normalizeReadableUrl(result.url) === url,
              )
            )
              continue
            candidates.set(url, { url: source.url, title: source.title, question })
          }
          const urls = [...candidates.keys()]
          const approved =
            autoReadPool && urls.length
              ? autoReadPool.reserve(urls)
              : urls.slice(0, reader.remainingReads())
          const requests = approved.map((url) => candidates.get(url)!)
          if (requests.length) {
            readAttempted = true
            const pages = yield* readPages(requests, passId)
            if (pages.length) {
              yield {
                type: 'search_complete',
                nodeId,
                results: recordSources(pages.map(({ page }) => page)),
                limitations: outcome.limitations,
              }
              const uncovered = pages.filter(({ page }) => !isCovered(page))
              if (uncovered.length) {
                missingQuestions = uncovered.map(({ question }) => question)
                results = uncovered.map(({ page }) => page)
                const readUrls = new Set(results.map(({ url }) => normalizeReadableUrl(url)))
                alreadyExtracted = outcome.learnings
                  .filter(({ url }) => readUrls.has(normalizeReadableUrl(url)))
                  .map(({ learning }) => learning)
                pageLinks = []
                passKind = 'after_read'
                continue
              }
            }
          }
        }
        if (
          !repaired &&
          (repairAnchors ||
            ['unmatched_quotes', 'unmatched_sources'].includes(checked.assessment.reason))
        ) {
          repaired = true
          passKind = 'repair'
          repairAnchorFailures = checked.anchorFailures
          continue
        }
        break
      }
    }
    throwIfAborted(signal)
    if (outcome.learnings.length) outcome.status = 'verified'
    yield finish()
  } catch (error) {
    const timeoutMessage =
      isTimeoutError(signal?.reason) || (!searchingWeb && isTimeoutError(error))
        ? 'The agent tool timed out.'
        : undefined
    if (signal?.aborted || isAbortError(error)) {
      if (outcome.learnings.length) outcome.status = 'verified'
      else if (timeoutMessage) {
        outcome.status = 'error'
        outcome.error = timeoutMessage
      }
      // Preserve discovered sources, timings, verified learnings, and billable reads on timeout or abort.
      if (
        outcome.learnings.length ||
        reader.usedReads() ||
        (timeoutMessage && (discovered.size || timings.searchMs > 0))
      )
        yield finish()
      throw error
    }
    outcome.status = 'error'
    if (searchingWeb) outcome.searchFailureReason = getSearchFailureReason(error)
    outcome.error = outcome.searchFailureReason
      ? searchFailureMessages[outcome.searchFailureReason]
      : searchingWeb
        ? 'The search provider request failed.'
        : (timeoutMessage ?? getStreamErrorMessage({ error }))
    yield {
      type: 'worker_error',
      nodeId,
      message: outcome.error,
      searchFailureReason: outcome.searchFailureReason,
    }
    yield finish()
  }
}

function reportDetails(markdown: string, learningPoolCount: number, tokenUsage: TokenUsage) {
  const citedIndices = extractAllCitedIndices(markdown, learningPoolCount)
  return {
    markdown,
    headings: listReportHeadings(markdown),
    citationCount: learningPoolCount,
    citedIndices,
    citedCount: citedIndices.length,
    learningPoolCount,
    ...(Object.keys(tokenUsage).length > 0 && { tokenUsage }),
  }
}

async function* streamReport(
  params: WriteFinalReportParams,
  tokenUsage: TokenUsage,
): AsyncGenerator<AgentToolProgressEvent, string> {
  let raw = ''
  let finishReason: string | undefined
  for await (const part of writeFinalReport(params).fullStream) {
    throwIfAborted(params.signal)
    if (part.type === 'error') throw part.error
    if (part.type === 'reasoning-delta') yield { type: 'report_reasoning', delta: part.text }
    if (part.type === 'text-delta') {
      raw += part.text
      if (!params.revision) yield { type: 'report_delta', delta: part.text }
    }
    if (part.type === 'finish') {
      finishReason = part.finishReason
      addTokenUsage(tokenUsage, part.totalUsage)
    }
  }
  throwIfAborted(params.signal)
  if (!raw.trim() || ['length', 'error', 'content-filter'].includes(finishReason ?? '')) {
    throw new Error(structuredOutputError({ finishReason }))
  }
  return raw
}

export async function* runWriteReportWorker(
  input: WriteReportWorkerInput,
  { aiConfig, signal }: WorkerDeps,
): AsyncGenerator<AgentToolProgressEvent> {
  try {
    throwIfAborted(signal)
    if (!input.learnings.length) throw new Error('NO_VERIFIED_EVIDENCE')
    const tokenUsage: TokenUsage = {}
    const raw = yield* streamReport(
      { ...input, prompt: input.rootQuery, aiConfig, signal },
      tokenUsage,
    )
    const markdown = stripReportSourcesSection(raw.trim())
    if (!markdown) throw new Error('The report has no body.')
    yield {
      type: 'report_complete',
      outcome: {
        kind: 'write_report',
        title: (
          listReportHeadings(markdown, 1)[0] ??
          input.title ??
          (listReportHeadings(markdown)[0] || input.rootQuery)
        ).slice(0, 200),
        ...reportDetails(markdown, input.learnings.length, tokenUsage),
      },
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    yield { type: 'worker_error', message: getStreamErrorMessage({ error }) }
  }
}

export async function* runPatchReportWorker(
  input: PatchReportWorkerInput,
  { aiConfig, signal }: WorkerDeps,
): AsyncGenerator<AgentToolProgressEvent> {
  try {
    throwIfAborted(signal)
    if (!input.learnings.length) throw new Error('NO_VERIFIED_EVIDENCE')
    const blocks = findReportBlocksForPatch(input.currentReport, {
      citationNumbers: input.targetCitations,
      headingQueries: input.targetHeadings,
      includeDocumentIntro: input.includeDocumentIntro,
    })
    if (!blocks.length) {
      throw new Error(
        `No matching report blocks. Available headings: ${listReportHeadings(input.currentReport).join(', ') || '(none)'}`,
      )
    }
    const revision = reportRevisionSchema.parse({
      instruction: input.instruction,
      targetLearning: input.targetLearning,
      firstNewCitation: Math.min(input.currentCitationCount + 1, input.learnings.length),
      blocks,
    })
    const params = { ...input, prompt: input.rootQuery, aiConfig, signal, revision }
    const options = { allowUncitedBlocks: true }
    const tokenUsage: TokenUsage = {}
    const raw = yield* streamReport(params, tokenUsage)
    const { validEdits, failedBlocks } = validateReportRevision(
      input.currentReport,
      blocks,
      JSON.parse(removeJsonMarkdown(raw)),
      input.learnings.length,
      options,
    )
    const edits = [...validEdits]
    if (failedBlocks.length) {
      const failedIds = new Set(failedBlocks.map(({ blockId }) => blockId))
      const repaired = yield* streamReport(
        { ...params, repairFailedBlocks: failedBlocks },
        tokenUsage,
      )
      const validation = validateReportRevision(
        input.currentReport,
        blocks.filter(({ id }) => failedIds.has(id)),
        JSON.parse(removeJsonMarkdown(repaired)),
        input.learnings.length,
        options,
      )
      if (validation.failedBlocks.length)
        throw new ReportRevisionValidationError(validation.failedBlocks)
      edits.push(...validation.validEdits)
    }
    const { markdown, changedBlockIds } = applyReportRevision(
      input.currentReport,
      blocks,
      { patches: edits },
      input.learnings.length,
      options,
    )
    yield {
      type: 'report_complete',
      outcome: {
        kind: 'patch_report',
        ...reportDetails(markdown, input.learnings.length, tokenUsage),
        changedBlockIds,
      },
    }
  } catch (error) {
    if (error instanceof ReportRevisionValidationError || signal?.aborted || isAbortError(error))
      throw error
    yield { type: 'worker_error', message: getStreamErrorMessage({ error }) }
  }
}
