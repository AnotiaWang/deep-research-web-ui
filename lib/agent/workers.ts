import {
  processSearchResult,
  searchResultTypeSchema,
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
  normalizeQueryKey,
  normalizeSourceContent,
} from '~~/lib/core/research-blackboard'
import type { WebSearchFunction } from '~~/lib/core/web-search'
import { extractAllCitedIndices } from '~~/shared/genui/index'
import type {
  AgentToolProgressEvent,
  BlackboardScopeConstraints,
  GraphSourceRef,
  WorkerNodeOutcome,
} from '~~/shared/types/agent-thread'
import type { ConfigAi } from '~~/shared/types/config'
import type {
  ExtractionReasoningPassKind,
  ResearchLearning,
  ResearchReadTarget,
} from '~~/shared/types/research-session'
import type { WebSearchResult } from '~~/shared/types/types'
import { abortable, isAbortError, throwIfAborted } from '~~/shared/utils/abort'
import { agentApiLimits } from '~~/shared/utils/agent-api'
import { parseStreamingJson, removeJsonMarkdown, structuredOutputError } from '~~/shared/utils/json'
import {
  applyReportRevision,
  findReportBlocksForPatch,
  listReportHeadings,
  reportRevisionSchema,
  stripReportSourcesSection,
} from '~~/shared/utils/report-revision'
import { deduplicateLearnings } from '~~/shared/utils/research-learning'
import { assessSearchLearnings } from '~~/shared/utils/search-assessment'
import { getSearchFailureReason, type SearchFailureReason } from '~~/shared/utils/search-failure'
import {
  resolveSearchPlan,
  searchPlanSchema,
  type SearchLimitation,
  type SearchPlan,
} from '~~/shared/utils/search-plan'
import { normalizeReadableUrl } from '~~/shared/utils/source-url'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'

export interface WorkerDeps {
  aiConfig: ConfigAi
  webSearchFunction?: WebSearchFunction
  readSource?: ReadSourceFunction
  signal?: AbortSignal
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

export interface SearchWorkerInput extends EvidenceWorkerInput {
  plan: SearchPlan
  searchLanguage?: string
  remainingReads: number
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

async function* runEvidenceWorker(
  input: SearchWorkerInput | ReadSourcesWorkerInput,
  { aiConfig, webSearchFunction, readSource = webSearchFunction?.readSource, signal }: WorkerDeps,
): AsyncGenerator<AgentToolProgressEvent> {
  const { nodeId, parentNodeId, language, scopeConstraints } = input
  const explicitRead = 'urls' in input
  const reader = createSourceReader(readSource, signal, {
    maxReads: Math.min(
      sourceReadLimits.perNode,
      explicitRead ? input.urls.length : input.remainingReads,
    ),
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
  const retrieved = new Set<string>()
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
    outcome.discoveredSources = [...discovered.values()]
    outcome.readUrlsAttempted = reader.getAttemptedUrls()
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
    requests: Omit<ResearchReadTarget, 'status'>[],
    passId?: string,
  ): AsyncGenerator<AgentToolProgressEvent, WebSearchResult[]> {
    if (!requests.length) return []
    const targets = requests.map((request): ResearchReadTarget => ({
      ...request,
      question: request.question.slice(0, agentApiLimits.questionChars),
      status: 'reading',
    }))
    yield { type: 'reading_source', nodeId, passId, urls: targets.map(({ url }) => url), targets }

    // Publish each result on arrival while retaining request order for extraction.
    const pages: (WebSearchResult | undefined)[] = []
    const pending = new Map(
      targets.map((target, index) => [
        index,
        reader.read(target).then((page) => ({ index, page })),
      ]),
    )
    while (pending.size) {
      const { index, page } = await Promise.race(pending.values())
      pending.delete(index)
      throwIfAborted(signal)
      const accepted = page && allowedResult(page) ? page : undefined
      pages[index] = accepted
      const target = targets[index]!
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
    return pages.filter(isSearchResult)
  }

  let searchingWeb = false
  let readAttempted = explicitRead
  let repaired = false
  let passNumber = 0
  try {
    throwIfAborted(signal)
    let plan = explicitRead
      ? undefined
      : resolveSearchPlan(
          {
            intent: scopeConstraints.searchConstraints.intent,
            sourcePreference: scopeConstraints.searchConstraints.sourcePreference,
            ...searchPlanSchema.parse(input.plan),
          },
          scopeConstraints.searchConstraints,
        )
    for (let attempt = 1; attempt <= (explicitRead ? 1 : 2); attempt++) {
      throwIfAborted(signal)
      let limitations: SearchLimitation[] = []
      let fetched: WebSearchResult[]
      if (explicitRead) {
        const urls = [...new Set(input.urls.map(normalizeReadableUrl))]
          .filter((url): url is string => !!url && allowed(url) && !reader.hasReadAttempt(url))
          .slice(0, sourceReadLimits.perNode)
        outcome.readUrls = urls
        fetched = yield* readPages(urls.map((url) => ({ url, question: input.researchGoal })))
      } else {
        if (!webSearchFunction || !plan) throw new Error('Web search is unavailable.')
        outcome.plan = plan
        outcome.query = plan.query
        yield { type: 'searching', nodeId, query: plan.query, searchPlan: plan, attempt }
        throwIfAborted(signal)
        outcome.attemptedSearches.push(plan)
        searchingWeb = true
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
        searchingWeb = false
      }
      throwIfAborted(signal)
      fetched = fetched.filter(allowedResult)
      if (!explicitRead) {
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
        outcome.assessment = {
          ...assessSearchLearnings([], [], [], repaired).assessment,
          reason: 'already_extracted',
          resultsCount: fetched.length,
        }
        break
      }
      if (explicitRead && !results.length) {
        outcome.assessment = assessSearchLearnings([], [], []).assessment
        break
      }

      let passKind: ExtractionReasoningPassKind = attempt === 2 ? 'rewrite' : 'initial'
      let validated: ProcessedSearchResult
      let missingQuestions: string[] = []
      while (true) {
        const passId = String(++passNumber)
        const stream = processSearchResult({
          query: outcome.query,
          searchPlan: plan,
          searchProvider: webSearchFunction?.provider,
          repairExtraction: passKind === 'repair',
          canRead: reader.available && !readAttempted && reader.remainingReads() > 0,
          focusQuery: explicitRead ? input.researchGoal : undefined,
          researchGoal: [
            outcome.researchGoal,
            ...scopeConstraints.scopeNotes,
            ...missingQuestions,
          ].join('\n'),
          results,
          language,
          aiConfig,
          signal,
          numFollowUpQuestions: input.numFollowUpQuestions,
        })
        let raw = ''
        let finishReason: string | undefined
        async function* capture() {
          for await (const part of stream.fullStream) {
            throwIfAborted(signal)
            if (part.type === 'finish') finishReason = part.finishReason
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
            ...(passKind === 'rewrite' && { rewriteQuery: outcome.query }),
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
        throwIfAborted(signal)
        if (finishReason === 'error' || finishReason === 'content-filter')
          throw new Error(structuredOutputError({ finishReason }))
        const extraction = finalExtractionSchema.parse(JSON.parse(removeJsonMarkdown(raw)))
        validated = extraction
        const checked = assessSearchLearnings(
          extraction.learnings,
          results,
          extraction.relevantUrls,
          repaired,
        )
        outcome.assessment = checked.assessment
        outcome.learnings = deduplicateLearnings([...outcome.learnings, ...checked.learnings])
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

        if (
          reader.available &&
          !readAttempted &&
          reader.remainingReads() > 0 &&
          validated.readRequests?.length
        ) {
          readAttempted = true
          const urls = new Set<string>()
          const candidates = validated.readRequests
            .flatMap(({ sourceId, question }) => {
              const source = results[sourceId]
              const url = source && normalizeReadableUrl(source.url)
              if (
                !source ||
                !url ||
                urls.has(url) ||
                reader.hasReadAttempt(url) ||
                results.some(
                  (result) =>
                    result.sourceType === 'page' && normalizeReadableUrl(result.url) === url,
                )
              )
                return []
              urls.add(url)
              return [{ url: source.url, title: source.title, question }]
            })
            .slice(0, Math.min(sourceReadLimits.perNode, reader.remainingReads()))
          if (candidates.length) {
            const pages = yield* readPages(candidates, passId)
            if (pages.length) {
              yield {
                type: 'search_complete',
                nodeId,
                results: recordSources(pages),
                limitations: outcome.limitations,
              }
              const uncovered = pages.filter((page) => !isCovered(page))
              if (uncovered.length) {
                missingQuestions = validated.readRequests.map(({ question }) => question)
                // Earlier findings are already verified and retained; only new pages need extraction.
                results = uncovered
                passKind = 'after_read'
                continue
              }
            }
          }
        }
        if (
          repaired ||
          !['unmatched_quotes', 'unmatched_sources'].includes(checked.assessment.reason)
        )
          break
        repaired = true
        passKind = 'repair'
      }
      const rewrite = validated.rewriteQuery?.trim().slice(0, 500)
      if (
        !plan ||
        attempt === 2 ||
        outcome.learnings.length ||
        !rewrite ||
        normalizeQueryKey(rewrite) === normalizeQueryKey(plan.query)
      )
        break
      plan = { ...plan, query: rewrite }
    }
    throwIfAborted(signal)
    if (outcome.learnings.length) outcome.status = 'verified'
    yield finish()
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      if (outcome.learnings.length) outcome.status = 'verified'
      // Read attempts are billable even when the interrupted worker has no verified findings.
      if (outcome.learnings.length || reader.usedReads()) yield finish()
      throw error
    }
    outcome.status = 'error'
    if (searchingWeb) outcome.searchFailureReason = getSearchFailureReason(error)
    outcome.error = outcome.searchFailureReason
      ? searchFailureMessages[outcome.searchFailureReason]
      : searchingWeb
        ? 'The search provider request failed.'
        : getStreamErrorMessage({ error })
    yield {
      type: 'worker_error',
      nodeId,
      message: outcome.error,
      searchFailureReason: outcome.searchFailureReason,
    }
    yield finish()
  }
}

function isSearchResult(source: WebSearchResult | undefined): source is WebSearchResult {
  return !!source
}

function reportDetails(markdown: string, citationCount: number) {
  const citedIndices = extractAllCitedIndices(markdown, citationCount)
  return { markdown, headings: listReportHeadings(markdown), citationCount, citedIndices }
}

async function* streamReport(
  params: WriteFinalReportParams,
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
    if (part.type === 'finish') finishReason = part.finishReason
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
    const raw = yield* streamReport({ ...input, prompt: input.rootQuery, aiConfig, signal })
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
        ...reportDetails(markdown, input.learnings.length),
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
    const raw = yield* streamReport({
      ...input,
      prompt: input.rootQuery,
      aiConfig,
      signal,
      revision,
    })
    const response = JSON.parse(removeJsonMarkdown(raw))
    const { markdown, changedBlockIds } = applyReportRevision(
      input.currentReport,
      blocks,
      response,
      input.learnings.length,
      { allowUncitedBlocks: true },
    )
    yield {
      type: 'report_complete',
      outcome: {
        kind: 'patch_report',
        ...reportDetails(markdown, input.learnings.length),
        changedBlockIds,
      },
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) throw error
    yield { type: 'worker_error', message: getStreamErrorMessage({ error }) }
  }
}
