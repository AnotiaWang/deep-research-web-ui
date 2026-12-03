import { computeDynamicReadBudget } from '~~/lib/core/read-source'
import { createResearchBlackboard, searchPlanKey } from '~~/lib/core/research-blackboard'
import { z } from 'zod'
import type {
  BlackboardSourceCandidate,
  ResearchGraphNode,
  ResearchThread,
} from '~~/shared/types/agent-thread'
import type { ResearchLearning } from '~~/shared/types/research-session'
import { listReportHeadings } from '~~/shared/utils/report-revision'
import {
  estimateMaxSearches,
  findResearchPreset,
  researchInputLimits,
} from '~~/shared/utils/research-input'
import { researchLearningSchema } from '~~/shared/utils/research-learning'
import { searchConstraintsSchema } from '~~/shared/utils/search-plan'
import { normalizeReadableUrl } from '~~/shared/utils/source-url'
import type { ResearchHistoryItem, ResearchHistoryNodeStatus } from '~/types/history'
import { normalizeStoredHistory, parseImportedHistoryItem } from '~/utils/history'
import { THREAD_LIMIT, type ThreadStorage } from '~/utils/thread-storage'

export const LEGACY_HISTORY_KEY = 'deep-research-history'
export const MIGRATED_HISTORY_KEY = 'v2_history_migrated'

function parentNodeId(nodeId: string) {
  const separator = nodeId.lastIndexOf('-')
  return separator < 0 ? undefined : nodeId.slice(0, separator)
}

const legacyNodeStatuses = {
  generating_query: 'interrupted',
  generating_query_reasoning: 'interrupted',
  generated_query: 'interrupted',
  reading_source: 'interrupted',
  searching: 'interrupted',
  search_complete: 'interrupted',
  processing_search_result: 'interrupted',
  processing_search_result_reasoning: 'interrupted',
  node_complete: 'completed',
  no_evidence: 'no_evidence',
  error: 'error',
} satisfies Record<ResearchHistoryNodeStatus, ResearchGraphNode['status']>

function learningKey({ url, title, learning, evidence }: ResearchLearning) {
  return JSON.stringify([
    url,
    title,
    learning,
    evidence?.sourceType,
    evidence?.excerpt,
    evidence?.retrievedAt,
  ])
}

function sourceLearningKey({ url, learning }: ResearchLearning) {
  return JSON.stringify([normalizeReadableUrl(url) ?? url, learning])
}

export function migrateHistoryItemToThread(item: ResearchHistoryItem): ResearchThread {
  const { id, query, createdAt, updatedAt, feedback, report } = item
  const title = item.title || query.trim().slice(0, 80)
  const maxSearches = estimateMaxSearches(
    Math.min(item.breadth, researchInputLimits.breadth.max),
    Math.min(item.depth, researchInputLimits.depth.max),
  )
  const maxReads = computeDynamicReadBudget(maxSearches)
  const settings = { preset: findResearchPreset(item) ?? 'custom', maxSearches, maxReads } as const
  const blackboard = createResearchBlackboard({
    rootQuery: query,
    maxSearches,
    maxReads,
  }).serialize()
  const legacyNodes = item.graph?.nodes ?? []
  const nodeIds = new Set(['0', ...legacyNodes.map((node) => node.id)])
  const sourceNodeByLearning = new Map<string, string>()
  const sourceNodeByFinding = new Map<string, string>()
  for (const node of legacyNodes) {
    for (const learning of node.learnings ?? []) {
      const key = learningKey(learning)
      if (!sourceNodeByLearning.has(key)) sourceNodeByLearning.set(key, node.id)
      const finding = sourceLearningKey(learning)
      if (!sourceNodeByFinding.has(finding)) sourceNodeByFinding.set(finding, node.id)
    }
  }

  // The report refers to the original top-level array by position, including duplicates.
  const firstIndexByLearning = new Map<string, number>()
  blackboard.learnings = item.learnings.map((learning, index) => {
    const key = learningKey(learning)
    if (!firstIndexByLearning.has(key)) firstIndexByLearning.set(key, index + 1)
    return {
      ...learning,
      sourceNodeId:
        sourceNodeByLearning.get(key) ??
        sourceNodeByFinding.get(sourceLearningKey(learning)) ??
        '0',
    }
  })
  const citationCount = blackboard.learnings.length
  const sources = new Map<string, BlackboardSourceCandidate>()
  function recordSource(
    source: Pick<BlackboardSourceCandidate, 'url' | 'title' | 'publishedAt'>,
    sourceNodeId: string,
    read = false,
  ) {
    const url = normalizeReadableUrl(source.url) ?? source.url
    const title = source.title?.trim() || undefined
    const publishedAt = source.publishedAt?.trim() || undefined
    const existing = sources.get(url)
    if (existing) {
      existing.title ||= title
      existing.publishedAt ||= publishedAt
      existing.read ||= read
    } else sources.set(url, { url, title, publishedAt, sourceNodeId, read })
  }

  const nodes = legacyNodes.map((node): ResearchGraphNode => {
    const parentId = parentNodeId(node.id)
    const learningIndices = (node.learnings ?? []).map((learning) => {
      const key = learningKey(learning)
      let index = firstIndexByLearning.get(key)
      if (index === undefined) {
        index = blackboard.learnings.push({ ...learning, sourceNodeId: node.id })
        firstIndexByLearning.set(key, index)
      }
      return index
    })
    const discoveredSources = node.searchResults?.map((source) => ({ ...source }))
    discoveredSources?.forEach((source) => recordSource(source, node.id))
    const reasoningPasses =
      node.generateLearningsReasoningPasses ??
      (node.generateLearningsReasoning
        ? [
            {
              id: `${node.id}-legacy-extraction`,
              kind: 'initial' as const,
              content: node.generateLearningsReasoning,
            },
          ]
        : undefined)
    // Retain legacy-only graph metadata in JSON exports, and project it into the V2 fields.
    const converted = {
      ...node,
      legacyStatus: node.status,
      parentId,
      kind: node.id === '0' ? 'root' : 'search',
      status: node.status ? legacyNodeStatuses[node.status] : 'completed',
      discoveredSources,
      reasoningPasses,
      learningIndices,
      verifiedCount: learningIndices.filter((index) => blackboard.learnings[index - 1]?.evidence)
        .length,
      createdAt,
      updatedAt,
    } satisfies ResearchGraphNode & { legacyStatus?: ResearchHistoryNodeStatus }
    return converted
  })
  if (!nodes.some(({ id }) => id === '0'))
    nodes.unshift({
      id: '0',
      kind: 'root',
      label: title || query,
      status: 'completed',
      learningIndices: blackboard.learnings.flatMap(({ sourceNodeId }, index) =>
        sourceNodeId === '0' ? [index + 1] : [],
      ),
      verifiedCount: blackboard.learnings.filter(
        ({ sourceNodeId, evidence }) => sourceNodeId === '0' && evidence,
      ).length,
      createdAt,
      updatedAt,
    })

  const childCounters = new Map<string, number>()
  for (const node of nodes) {
    if (!node.parentId) continue
    const suffix = Number(node.id.slice(node.parentId.length + 1))
    if (Number.isSafeInteger(suffix) && suffix >= 0) {
      childCounters.set(node.parentId, Math.max(childCounters.get(node.parentId) ?? 0, suffix + 1))
    }
  }
  for (const { url, title: sourceTitle, sourceNodeId, evidence } of blackboard.learnings)
    recordSource({ url, title: sourceTitle }, sourceNodeId, evidence?.sourceType === 'page')
  blackboard.validNodeIds = [...nodeIds]
  blackboard.childCounters = Object.fromEntries(childCounters)
  blackboard.discoveredSources = [...sources.values()]
  blackboard.attemptedReadUrls = blackboard.discoveredSources
    .filter(({ read, url }) => read && normalizeReadableUrl(url))
    .map(({ url }) => url)
  blackboard.usedSearches = blackboard.budget.usedSearches = legacyNodes.filter(
    ({ id }) => id !== '0',
  ).length
  blackboard.usedReads = blackboard.budget.usedReads = blackboard.attemptedReadUrls.length
  blackboard.executedTasks = nodes
    .filter(({ kind }) => kind !== 'root')
    .map((node) => ({
      nodeId: node.id,
      parentNodeId: node.parentId ?? '0',
      action: 'search',
      query: node.searchPlan?.query ?? node.label,
      researchGoal: node.researchGoal ?? node.label,
      status:
        node.status === 'completed'
          ? 'verified'
          : node.status === 'no_evidence'
            ? 'no_evidence'
            : 'error',
      learningCount: node.learningIndices.length,
      followUpQuestions: [],
      error: node.error,
    }))
  blackboard.seenSearches = [
    ...new Set(
      nodes.flatMap(({ searchPlan, status }) =>
        searchPlan && (status === 'completed' || status === 'no_evidence')
          ? [searchPlanKey(searchPlan)]
          : [],
      ),
    ),
  ]

  const thread: ResearchThread & {
    legacySettings: Pick<ResearchHistoryItem, 'breadth' | 'depth' | 'numQuestions'>
  } = {
    schemaVersion: 2,
    id,
    title,
    createdAt,
    updatedAt,
    status: report.trim() || blackboard.learnings.length ? 'completed' : 'idle',
    settings,
    legacySettings: { breadth: item.breadth, depth: item.depth, numQuestions: item.numQuestions },
    messages: [{ id: `${id}-m-init`, role: 'user', kind: 'initial', content: query, createdAt }],
    steeringQueue: [],
    graph: {
      nodes,
      selectedNodeId: item.graph?.selectedNodeId,
      edges: nodes.flatMap(({ id, parentId }) =>
        parentId ? [{ id: `${parentId}:${id}`, source: parentId, target: id, kind: 'plan' }] : [],
      ),
    },
    blackboard,
    reports: [],
  }
  if (feedback.length) {
    const requestId = `${id}-clarify`
    thread.messages.push(
      {
        id: `${id}-m-questions`,
        role: 'assistant',
        createdAt,
        parts: [
          {
            type: 'clarification',
            requestId,
            answered: true,
            questions: feedback.map(({ assistantQuestion }, index) => ({
              id: `q-${index}`,
              kind: 'text',
              question: assistantQuestion,
            })),
          },
        ],
      },
      {
        id: `${id}-m-clarify`,
        role: 'user',
        kind: 'clarification',
        content: feedback
          .map(({ assistantQuestion, userAnswer }) => `Q: ${assistantQuestion}\nA: ${userAnswer}`)
          .join('\n\n'),
        replyToRequestId: requestId,
        createdAt,
      },
    )
  }
  if (report.trim()) {
    const activeReportId = `${id}-r1`
    const citedIndices = [
      ...new Set(
        [...report.matchAll(/\[(\d+)\](?!\()/g)]
          .map((match) => Number(match[1]))
          .filter((index) => index > 0 && index <= citationCount),
      ),
    ].sort((a, b) => a - b)
    thread.reports.push({
      id: activeReportId,
      version: 1,
      title: title || query,
      markdown: report,
      headings: listReportHeadings(report),
      citationCount,
      citedIndices,
      createdAt: updatedAt,
    })
    thread.activeReportId = activeReportId
    thread.messages.push({
      id: `${id}-m-report`,
      role: 'assistant',
      parts: [{ type: 'text', markdown: `Report v1: ${title || query}` }],
      createdAt: updatedAt,
    })
  }
  return thread
}

function newerFirst(a: ResearchHistoryItem, b: ResearchHistoryItem) {
  const difference = Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  return Number.isNaN(difference) ? b.updatedAt.localeCompare(a.updatedAt) : difference
}

export async function migrateV1History(
  storage: ThreadStorage,
  legacyStorage?: Pick<Storage, 'getItem' | 'removeItem'>,
): Promise<number> {
  if ((await storage.getMeta<{ version: number }>(MIGRATED_HISTORY_KEY))?.version === 2) return 0
  let idbReadSucceeded = false
  const idb = await storage.readLegacyV1History().then(
    (value) => {
      idbReadSucceeded = true
      return value
    },
    () => undefined,
  )
  let localReadSucceeded = false
  let local: unknown
  try {
    const raw = (legacyStorage ?? globalThis.localStorage)?.getItem(LEGACY_HISTORY_KEY)
    if (raw) local = JSON.parse(raw)
    localReadSucceeded = true
  } catch {
    // Unavailable localStorage must not stop recovery of the IndexedDB source.
  }
  const combined = new Map<string, ResearchHistoryItem>()
  for (const item of [
    ...normalizeStoredHistory(idb).items,
    ...normalizeStoredHistory(local).items,
  ]) {
    const previous = combined.get(item.id)
    if (!previous || newerFirst(item, previous) < 0) combined.set(item.id, item)
  }
  let count = 0
  for (const item of [...combined.values()].sort(newerFirst).slice(0, THREAD_LIMIT)) {
    const thread = migrateHistoryItemToThread(item)
    if (storage.putThreadIfAbsent) {
      if (await storage.putThreadIfAbsent(thread)) count++
    } else if (!(await storage.getThread(item.id))) {
      await storage.putThread(thread)
      count++
    }
  }
  if (idbReadSucceeded && localReadSucceeded) {
    await storage.setMeta(MIGRATED_HISTORY_KEY, {
      version: 2,
      migratedAt: new Date().toISOString(),
      count,
    })
    if (storage.persistent) {
      try {
        ;(legacyStorage ?? globalThis.localStorage)?.removeItem(LEGACY_HISTORY_KEY)
      } catch {
        // The committed migration is durable even when the legacy source cannot be cleared.
      }
    }
  }
  return count
}

const text = z.string()
const id = text.min(1)
const count = z.number().int().nonnegative()
const strings = z.array(text)
const record = z.record(text, z.unknown())
const budget = z.looseObject({
  maxSearches: count,
  usedSearches: count,
  maxReads: count,
  usedReads: count,
})
const version = z.enum(['tools', 'json'])
const status = z.enum([
  'queued',
  'searching',
  'reading',
  'extracting',
  'completed',
  'no_evidence',
  'error',
  'interrupted',
])
const plan = {
  goal: text.optional(),
  steps: z.array(
    z.looseObject({
      id,
      title: text,
      status: z.enum(['pending', 'in_progress', 'completed', 'skipped']),
    }),
  ),
}
const source = { url: id, title: text.optional(), publishedAt: text.optional() }

// File import accepts the JSON model, including preserved legacy fields, without applying
// the smaller request limits that are specific to paid server operations.
const threadImportSchema = z.looseObject({
  schemaVersion: z.literal(2),
  id,
  title: text,
  createdAt: text,
  updatedAt: text,
  status: z.enum(['idle', 'running', 'awaiting_user', 'interrupted', 'completed', 'error']),
  resolvedTransportMode: version.optional(),
  lastRetry: z
    .object({
      turn: count.min(1),
      code: z.enum(['validation', 'truncated', 'empty_turn']),
      durationMs: count,
      occurredAt: id,
    })
    .optional(),
  currentPlan: z.looseObject({ ...plan, updatedAt: text }).optional(),
  settings: z.looseObject({
    preset: z.enum(['auto', 'quick', 'standard', 'deep', 'custom']),
    maxSearches: count,
    maxReads: count,
    searchLanguage: text.optional(),
    orchestratorMode: z.enum(['auto', 'tools', 'json']).optional(),
  }),
  messages: z.array(
    z.discriminatedUnion('role', [
      z.looseObject({
        id,
        createdAt: text,
        role: z.literal('user'),
        content: text,
        kind: z.enum(['initial', 'steering', 'followup', 'clarification']),
      }),
      z.looseObject({
        id,
        createdAt: text,
        role: z.literal('assistant'),
        parts: z.array(
          z.discriminatedUnion('type', [
            z.looseObject({ type: z.literal('text'), markdown: text }),
            z.looseObject({ type: z.literal('reasoning'), text }),
            z.looseObject({ type: z.literal('plan'), ...plan }),
            z.looseObject({
              type: z.literal('clarification'),
              requestId: id,
              questions: z.array(
                z.looseObject({
                  id,
                  question: text,
                  kind: z.enum(['single', 'multi', 'text']),
                  options: strings.optional(),
                }),
              ),
            }),
            z.looseObject({
              type: z.literal('tool_call'),
              callId: id,
              toolName: z.enum([
                'update_plan',
                'ask_user',
                'research_search',
                'read_sources',
                'write_report',
                'patch_report',
              ]),
              input: record,
              status: z.enum(['pending', 'running', 'completed', 'error', 'interrupted']),
              startedAtMs: count.optional(),
              durationMs: count.optional(),
              linkedNodeIds: strings.optional(),
              outputSummary: z.looseObject({ message: text, toolResultPayload: record }).optional(),
            }),
          ]),
        ),
      }),
    ]),
  ),
  steeringQueue: z.array(z.looseObject({ id, content: text, createdAt: text })),
  blackboard: budget.extend({
    schemaVersion: z.literal(2),
    rootQuery: text,
    anchorNodeId: id,
    scopeConstraints: z.looseObject({
      searchConstraints: searchConstraintsSchema,
      excludeDomains: strings,
      scopeNotes: strings,
      version: count,
    }),
    baseConstraints: record,
    budget,
    validNodeIds: strings,
    childCounters: z.record(text, count),
    seenSearches: strings,
    extractedSourceHashes: z.record(text, strings),
    attemptedReadUrls: strings,
    discoveredSources: z.array(z.looseObject({ ...source, sourceNodeId: id, read: z.boolean() })),
    learnings: z.array(researchLearningSchema.extend({ sourceNodeId: id })),
    executedTasks: z.array(
      z.looseObject({
        nodeId: id,
        parentNodeId: id,
        query: text,
        researchGoal: text,
        action: z.enum(['read', 'search']),
        status: z.enum(['verified', 'no_evidence', 'error']),
        learningCount: count,
        followUpQuestions: strings,
      }),
    ),
  }),
  graph: z.looseObject({
    nodes: z.array(
      z.looseObject({
        id,
        parentId: id.optional(),
        label: text,
        status,
        createdAt: text,
        updatedAt: text,
        kind: z.enum(['root', 'search', 'read', 'followup']),
        learningIndices: z.array(count),
        verifiedCount: count,
        discoveredSources: z
          .array(
            z.looseObject({ ...source, sourceType: z.enum(['page', 'search-result']).optional() }),
          )
          .optional(),
        readUrls: strings.optional(),
      }),
    ),
    edges: z.array(
      z.looseObject({ id, source: id, target: id, kind: z.enum(['plan', 'read', 'followup']) }),
    ),
  }),
  reports: z.array(
    z.looseObject({
      id,
      version: count,
      title: text,
      markdown: text,
      headings: strings,
      citationCount: count,
      citedIndices: z.array(count),
      createdAt: text,
    }),
  ),
  activeReportId: id.optional(),
})

export function parseThreadImport(value: unknown): ResearchThread {
  if (value && typeof value === 'object' && 'schemaVersion' in value) {
    const parsed = threadImportSchema.safeParse(value)
    if (!parsed.success)
      throw new Error(
        `Invalid thread export at ${parsed.error.issues[0]?.path.join('.') || 'root'}.`,
      )
    // Keep the original JSON rather than stripping fields added by future readers.
    return value as ResearchThread
  }
  const persisted = normalizeStoredHistory({ items: [value] }).items[0]
  return migrateHistoryItemToThread(persisted ?? parseImportedHistoryItem(value))
}

const interruptedMessage =
  'Execution was interrupted before completion. Earlier verified blackboard findings are preserved; decide whether to retry or proceed.'

/** The core projects a tool-result message from each tool_call's persisted outputSummary. */
export function prepareResumeContext(thread: ResearchThread): ResearchThread {
  return {
    ...thread,
    messages: thread.messages.map((message) => {
      if (message.role !== 'assistant') return message
      return {
        ...message,
        parts: message.parts.map((part) => {
          if (part.type === 'reasoning' && part.streaming) return { ...part, streaming: false }
          if (part.type !== 'tool_call') return part
          if (
            part.status === 'pending' ||
            part.status === 'running' ||
            (part.status === 'interrupted' && !part.outputSummary)
          ) {
            return {
              ...part,
              status: 'interrupted',
              outputSummary: {
                status: 'interrupted',
                message: interruptedMessage,
                toolResultPayload: {
                  interrupted: true,
                  status: 'interrupted',
                  message: interruptedMessage,
                },
              },
            }
          }
          return part
        }),
      }
    }),
  }
}

export function normalizeInterruptedThread(
  thread: ResearchThread,
  nowIso = new Date().toISOString(),
): ResearchThread {
  if (thread.status !== 'running') return thread
  return {
    ...prepareResumeContext(thread),
    updatedAt: nowIso,
    status: 'interrupted',
    graph: {
      ...thread.graph,
      nodes: thread.graph.nodes.map((node) =>
        ['queued', 'searching', 'reading', 'extracting'].includes(node.status)
          ? { ...node, status: 'interrupted', updatedAt: nowIso }
          : node,
      ),
    },
  }
}
