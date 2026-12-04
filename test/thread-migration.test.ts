import assert from 'node:assert/strict'
import { it } from 'node:test'
import { buildCoreMessagesFromThread } from '~~/lib/agent/transport'
import type { ResearchThread } from '~~/shared/types/agent-thread'
import type { ResearchLearning } from '~~/shared/types/research-session'
import type { ResearchHistoryItem } from '~/types/history'
import {
  LEGACY_HISTORY_KEY,
  MIGRATED_HISTORY_KEY,
  migrateHistoryItemToThread,
  migrateV1History,
  normalizeInterruptedThread,
  parseThreadImport,
} from '~/utils/thread-migration'
import { createMemoryThreadStorage } from '~/utils/thread-storage'

const firstDate = '2026-06-01T01:00:00.000Z'
const secondDate = '2026-06-02T01:00:00.000Z'
const pageLearning: ResearchLearning = {
  url: 'https://example.com/page',
  title: 'First source',
  learning: 'Verified observation',
  evidence: { excerpt: 'Text from page', sourceType: 'page', retrievedAt: firstDate },
}
const graphOnlyLearning: ResearchLearning = {
  url: 'https://example.com/excerpt',
  learning: 'Graph-only observation',
  evidence: { excerpt: 'Text from search', sourceType: 'search-result', retrievedAt: firstDate },
}
const legacy: ResearchHistoryItem = {
  id: 'old',
  title: '',
  query: 'Research question',
  breadth: 2,
  depth: 1,
  numQuestions: 1,
  feedback: [{ assistantQuestion: 'Which region?', userAnswer: 'Europe' }],
  learnings: [pageLearning, pageLearning],
  report: '# Findings\n\nSee [2] and [1], plus [3](https://example.com/link).',
  graph: {
    selectedNodeId: '0-7',
    nodes: [
      { id: '0', label: 'Root', status: 'node_complete' },
      {
        id: '0-7',
        label: 'Search',
        status: 'node_complete',
        researchRound: 1,
        researchGoal: 'Verify the question',
        generateQueriesReasoning: 'Plan reasoning',
        generateLearningsReasoningPasses: [
          { id: 'pass', kind: 'initial', content: 'Evidence reasoning' },
        ],
        learnings: [pageLearning, graphOnlyLearning],
        searchResults: [
          { url: pageLearning.url, score: 0.9, publishedAt: firstDate },
          { url: 'https://example.com/unread' },
        ],
      },
    ],
  },
  createdAt: firstDate,
  updatedAt: secondDate,
}

it('retains V1 clarification, citation positions, graph-only evidence, metadata and the original report', () => {
  const thread = migrateHistoryItemToThread(legacy)
  assert.equal(thread.title, legacy.query)
  assert.equal(thread.status, 'completed')
  assert.equal(thread.settings.preset, 'quick')
  assert.equal(thread.graph.selectedNodeId, '0-7')
  assert.deepEqual(thread.graph.edges, [{ id: '0:0-7', source: '0', target: '0-7', kind: 'plan' }])
  assert.deepEqual(
    thread.graph.nodes[1]?.reasoningPasses,
    legacy.graph?.nodes[1]?.generateLearningsReasoningPasses,
  )
  assert.deepEqual(thread.graph.nodes[1]?.learningIndices, [1, 3])
  assert.equal(thread.graph.nodes[1]?.discoveredSources?.[0]?.score, 0.9)
  assert.deepEqual(thread.blackboard.childCounters, { '0': 8 })
  assert.equal(thread.blackboard.budget.usedSearches, 1)
  assert.equal(thread.blackboard.budget.usedReads, 1)
  assert.deepEqual(
    thread.blackboard.learnings.map(({ sourceNodeId, ...learning }) => [sourceNodeId, learning]),
    [
      ['0-7', pageLearning],
      ['0-7', pageLearning],
      ['0-7', graphOnlyLearning],
    ],
  )
  assert.deepEqual(
    thread.blackboard.discoveredSources.map(({ url, read }) => [url, read]),
    [
      [pageLearning.url, true],
      ['https://example.com/unread', false],
      [graphOnlyLearning.url, false],
    ],
  )
  assert.ok(thread.blackboard.discoveredSources.every((source) => !('score' in source)))
  assert.equal(thread.messages[2]?.role, 'user')
  if (thread.messages[2]?.role === 'user') {
    assert.equal(thread.messages[2].content, 'Q: Which region?\nA: Europe')
    assert.equal(thread.messages[2].replyToRequestId, 'old-clarify')
  }
  assert.equal(thread.activeReportId, 'old-r1')
  assert.equal(thread.reports[0]?.markdown, legacy.report)
  assert.deepEqual(thread.reports[0]?.citedIndices, [1, 2])
  assert.equal(thread.reports[0]?.citationCount, 2)
  const exported = JSON.parse(JSON.stringify(thread))
  assert.deepEqual(parseThreadImport(exported), exported)
  assert.equal(parseThreadImport(exported).lastRetry, undefined)
  const withRetry = {
    ...exported,
    lastRetry: { turn: 2, code: 'truncated', durationMs: 945, occurredAt: secondDate },
  }
  assert.deepEqual(parseThreadImport(withRetry).lastRetry, withRetry.lastRetry)
  assert.deepEqual(
    normalizeInterruptedThread({ ...parseThreadImport(withRetry), status: 'running' }).lastRetry,
    withRetry.lastRetry,
  )
  assert.throws(() => parseThreadImport({ ...exported, blackboard: {} }), /Invalid thread export/)
})

it('preserves optional run diagnostics, node timings and report counts in V2 round-trips', async () => {
  const exported = JSON.stringify(migrateHistoryItemToThread(legacy))
  const oldThread = parseThreadImport(JSON.parse(exported))
  assert.equal(oldThread.runMeta, undefined)
  assert.equal(oldThread.diagnosticEvents, undefined)
  assert.equal(oldThread.graph.nodes[0]?.startedAtMs, undefined)
  assert.equal(oldThread.reports[0]?.citedCount, undefined)

  const thread: ResearchThread = {
    ...oldThread,
    status: 'running',
    runMeta: {
      mode: 'server',
      aiProvider: 'deepseek',
      aiModel: 'deepseek-reasoner',
      apiProtocol: 'chat-completions',
      searchProvider: 'tavily',
      transportFallbackReason: 'native_tools_unsupported',
      tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    },
    diagnosticEvents: [
      { type: 'turn_retry', turn: 1, code: 'truncated', durationMs: 21, occurredAt: secondDate },
      { type: 'transport_fallback', reason: 'native_tools_unsupported' },
    ],
    graph: {
      ...oldThread.graph,
      nodes: oldThread.graph.nodes.map((node) => ({
        ...node,
        status: 'searching',
        startedAtMs: Date.parse(firstDate),
        completedAtMs: Date.parse(firstDate) + 40,
        durationMs: 40,
        timings: { searchMs: 20, readMs: 10, extractMs: 5 },
      })),
    },
    reports: oldThread.reports.map((report) => ({
      ...report,
      citedCount: report.citedIndices.length,
      learningPoolCount: oldThread.blackboard.learnings.length,
    })),
  }
  const imported = parseThreadImport(JSON.parse(JSON.stringify(thread)))
  assert.deepEqual(imported, thread)
  const normalized = normalizeInterruptedThread(imported, secondDate)
  assert.equal(normalized.status, 'interrupted')
  assert.deepEqual(normalized.runMeta, thread.runMeta)
  assert.deepEqual(normalized.diagnosticEvents, thread.diagnosticEvents)
  assert.deepEqual(normalized.reports, thread.reports)
  assert.deepEqual(
    normalized.graph.nodes,
    thread.graph.nodes.map((node) => ({
      ...node,
      status: 'interrupted',
      updatedAt: secondDate,
    })),
  )
  const storage = createMemoryThreadStorage()
  await storage.putThread(normalized)
  assert.deepEqual(await storage.getThread(normalized.id), normalized)
})

it('merges V1 sources, keeps existing V2 threads and is idempotent after committing its marker', async () => {
  const storage = { ...createMemoryThreadStorage(), persistent: true }
  await storage.setMeta('history', {
    items: [
      legacy,
      { ...legacy, id: 'newer-local', title: 'older IDB', updatedAt: firstDate },
      { ...legacy, id: 'existing', title: 'old IDB' },
      null,
    ],
  })
  await storage.putThread(
    migrateHistoryItemToThread({ ...legacy, id: 'existing', title: 'keep V2' }),
  )
  const local = JSON.stringify({
    items: [
      { ...legacy, title: 'same timestamp local' },
      { ...legacy, id: 'newer-local', title: 'newer local', graph: { nodes: [null] } },
      { ...legacy, id: 'local-only' },
    ],
  })
  let removals = 0
  const legacyStorage = {
    getItem(key: string) {
      assert.equal(key, LEGACY_HISTORY_KEY)
      return local
    },
    removeItem(key: string) {
      assert.equal(key, LEGACY_HISTORY_KEY)
      removals++
    },
  }
  assert.equal(await migrateV1History(storage, legacyStorage), 3)
  assert.equal(await migrateV1History(storage, legacyStorage), 0)
  assert.equal(removals, 1)
  assert.equal((await storage.getMeta<{ version: number }>(MIGRATED_HISTORY_KEY))?.version, 2)
  assert.equal((await storage.getThread('old'))?.title, legacy.query)
  assert.equal((await storage.getThread('existing'))?.title, 'keep V2')
  assert.equal((await storage.getThread('newer-local'))?.title, 'newer local')
  assert.equal((await storage.getThread('newer-local'))?.graph.nodes.length, 1)
  assert.ok(await storage.readLegacyV1History())
})

it('keeps the legacy localStorage backup if only in-memory storage is available', async () => {
  const storage = createMemoryThreadStorage()
  assert.equal(
    await migrateV1History(storage, {
      getItem: () => JSON.stringify({ items: [legacy] }),
      removeItem: () => assert.fail('The only durable legacy copy must be retained'),
    }),
    1,
  )
  assert.equal((await storage.getThread('old'))?.activeReportId, 'old-r1')
})

it('repairs every dangling tool call as a paired interrupted tool result without touching completed evidence', () => {
  const thread = migrateHistoryItemToThread(legacy)
  thread.status = 'running'
  thread.graph.nodes[0]!.status = 'searching'
  thread.steeringQueue.push({ id: 'steer', content: 'Focus on Europe', createdAt: firstDate })
  thread.messages.push({
    id: 'ongoing',
    role: 'assistant',
    createdAt: secondDate,
    parts: [
      { type: 'reasoning', text: 'Thinking', streaming: true },
      { type: 'tool_call', callId: 'one', input: {}, toolName: 'read_sources', status: 'pending' },
      {
        type: 'tool_call',
        callId: 'two',
        input: { title: 'Draft' },
        toolName: 'write_report',
        status: 'running',
        linkedNodeIds: ['0-7'],
      },
    ],
  })
  const stopped = normalizeInterruptedThread(thread, firstDate)
  assert.equal(stopped.status, 'interrupted')
  assert.equal(stopped.updatedAt, firstDate)
  assert.equal(stopped.graph.nodes[0]?.status, 'interrupted')
  assert.equal(stopped.graph.nodes[1]?.status, 'completed')
  assert.deepEqual(stopped.blackboard, thread.blackboard)
  assert.deepEqual(stopped.steeringQueue, thread.steeringQueue)
  const last = stopped.messages.at(-1)!
  assert.ok(last.role === 'assistant')
  assert.deepEqual(last.parts[0], { type: 'reasoning', text: 'Thinking', streaming: false })
  assert.equal(last.parts[2]?.type === 'tool_call' && last.parts[2].linkedNodeIds?.[0], '0-7')
  const projected = buildCoreMessagesFromThread({
    messages: stopped.messages,
    mode: 'tools',
    dynamicContext: '',
  })
  const results = projected
    .findLast((message) => message.role === 'tool')
    ?.content.filter(({ type }) => type === 'tool-result')
  assert.deepEqual(
    results?.map(({ toolCallId }) => toolCallId),
    ['one', 'two'],
  )
  assert.ok(
    results?.every(
      ({ output }) =>
        output.type === 'json' &&
        typeof output.value === 'string' &&
        JSON.parse(output.value).interrupted,
    ),
  )
  assert.equal(normalizeInterruptedThread(stopped), stopped)
  assert.equal(thread.status, 'running')
})
