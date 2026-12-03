import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  collectSearchResultsFromHistoryNodes,
  createResearchHistoryGraph,
  projectFlowFromHistoryNodes,
  researchHistoryGraphSchema,
  restoreResearchHistoryGraph,
  serializeResearchHistoryNode,
} from '../app/utils/research-history-graph.ts'
import {
  createResearchHistoryItem,
  normalizeStoredHistory,
  parseImportedHistoryItem,
} from '../app/utils/history.ts'
import type { ExtractionReasoningPass } from '../shared/types/research-session.ts'

const sampleNodes = [
  { id: '0', label: 'Start', status: 'node_complete' as const },
  {
    id: '0-0',
    label: 'What is Vue?',
    researchGoal: 'Understand Vue basics',
    generateLearningsReasoning: 'thinking...',
    searchResults: [
      {
        url: 'https://vuejs.org',
        title: 'Vue',
        content: 'huge page body that should not be persisted',
      },
    ],
    learnings: [{ url: 'https://vuejs.org', title: 'Vue', learning: 'Vue is a framework' }],
    status: 'node_complete' as const,
  },
  {
    id: '0-0-0',
    label: 'Vue reactivity',
    researchGoal: 'Dig into reactivity',
    status: 'error' as const,
    error: 'search failed',
  },
]

describe('research history graph', () => {
  it('serializes nodes without search result content', () => {
    const graph = createResearchHistoryGraph(sampleNodes, '0-0')

    assert.equal(graph.selectedNodeId, '0-0')
    assert.deepEqual(graph.nodes[1]?.searchResults, [{ url: 'https://vuejs.org', title: 'Vue' }])
    assert.equal(
      serializeResearchHistoryNode(sampleNodes[1]!).searchResults?.[0] &&
        'content' in serializeResearchHistoryNode(sampleNodes[1]!).searchResults![0]!,
      false,
    )
  })

  it('projects flow nodes/edges and restores a usable graph snapshot', () => {
    const graph = createResearchHistoryGraph(sampleNodes, '0-0')
    const { flowNodes, flowEdges } = projectFlowFromHistoryNodes(graph.nodes)
    const restored = restoreResearchHistoryGraph(graph)

    assert.deepEqual(
      flowNodes.map((node) => node.id),
      ['0', '0-0', '0-0-0'],
    )
    assert.deepEqual(
      flowEdges.map((edge) => edge.id),
      ['e:0:0-0', 'e:0-0:0-0-0'],
    )
    assert.equal(restored.selectedNodeId, '0-0')
    assert.deepEqual(restored.searchResults['0-0']?.learnings, sampleNodes[1]!.learnings)
    assert.equal(restored.nodes[2]?.error, 'search failed')
    assert.equal(restored.nodes[2]?.searchFailureReason, undefined)
  })

  it('restores the search failure reason in history and flow node data', () => {
    const graph = createResearchHistoryGraph([
      {
        ...sampleNodes[2]!,
        searchFailureReason: 'rate_limit',
      },
    ])
    const restored = restoreResearchHistoryGraph(
      researchHistoryGraphSchema.parse(JSON.parse(JSON.stringify(graph))),
    )
    assert.equal(restored.nodes[0]?.searchFailureReason, 'rate_limit')
    assert.equal(restored.flowNodes[0]?.data.searchFailureReason, 'rate_limit')
  })

  it('round trips extraction reasoning passes and keeps legacy string-only reasoning', () => {
    const passes: ExtractionReasoningPass[] = [
      { id: '1', kind: 'initial', content: 'Inspect the snippet.' },
      { id: '2', kind: 'after_read', content: 'Check the full text.' },
      { id: '3', kind: 'repair', content: 'Verify the quote.' },
      { id: '4', kind: 'rewrite', content: 'Examine the revised results.' },
    ]
    const aggregate = passes.map(({ content }) => content).join('')
    const graph = createResearchHistoryGraph([
      ...sampleNodes,
      {
        id: '0-1',
        label: 'Review Vue documentation',
        generateLearningsReasoning: aggregate,
        generateLearningsReasoningPasses: passes,
        status: 'node_complete',
      },
    ])
    const decoded = researchHistoryGraphSchema.parse(JSON.parse(JSON.stringify(graph)))
    const restored = restoreResearchHistoryGraph(decoded)

    assert.deepEqual(restored.nodes[3]?.generateLearningsReasoningPasses, passes)
    assert.equal(restored.nodes[3]?.generateLearningsReasoning, aggregate)
    assert.notEqual(graph.nodes[3]?.generateLearningsReasoningPasses?.[0], passes[0])
    assert.notEqual(
      restored.nodes[3]?.generateLearningsReasoningPasses?.[0],
      decoded.nodes[3]?.generateLearningsReasoningPasses?.[0],
    )
    assert.equal(restored.nodes[1]?.generateLearningsReasoning, 'thinking...')
    assert.equal(restored.nodes[1]?.generateLearningsReasoningPasses, undefined)
  })

  it('drops invalid selectedNodeId and rebuilds searchResults from learnings', () => {
    const graph = createResearchHistoryGraph(sampleNodes, 'missing-node')
    const restored = restoreResearchHistoryGraph(graph)
    const searchResults = collectSearchResultsFromHistoryNodes(graph.nodes)

    assert.equal(restored.selectedNodeId, undefined)
    assert.deepEqual(Object.keys(searchResults), ['0-0'])
  })

  it('accepts graph in history schema and keeps legacy items without graph', () => {
    const withGraph = createResearchHistoryItem({
      title: 'Vue',
      query: 'Vue',
      breadth: 2,
      depth: 2,
      numQuestions: 3,
      feedback: [],
      learnings: [{ url: 'https://vuejs.org', learning: 'Vue is a framework' }],
      report: '# Report',
      graph: createResearchHistoryGraph(sampleNodes),
    })
    const withoutGraph = createResearchHistoryItem({
      title: 'Legacy',
      query: 'Legacy',
      breadth: 2,
      depth: 2,
      numQuestions: 3,
      feedback: [],
      learnings: [],
      report: '',
    })

    assert.equal(researchHistoryGraphSchema.safeParse(withGraph.graph).success, true)
    assert.deepEqual(normalizeStoredHistory({ items: [withGraph, withoutGraph] }).items, [
      withGraph,
      withoutGraph,
    ])
    assert.deepEqual(parseImportedHistoryItem(withGraph).graph?.nodes[1]?.label, 'What is Vue?')
  })

  it('keeps history items when optional graph payload is malformed', () => {
    const base = createResearchHistoryItem({
      title: 'Broken graph',
      query: 'Broken graph',
      breadth: 2,
      depth: 2,
      numQuestions: 3,
      feedback: [],
      learnings: [],
      report: '',
    })
    const normalized = normalizeStoredHistory({
      items: [{ ...base, graph: { nodes: [] } }],
    })

    assert.equal(normalized.items.length, 1)
    assert.equal(normalized.items[0]?.id, base.id)
    assert.equal(normalized.items[0]?.graph, undefined)
  })
})

it('round trips search plans, recovery state and source metadata without retaining page bodies', () => {
  const searchPlan = {
    query: 'AI product launches',
    researchGoal: 'Discover AI products',
    intent: 'news' as const,
    timeRange: 'week' as const,
    includeDomains: ['example.com'],
  }
  const graph = createResearchHistoryGraph([
    {
      id: '0-0',
      label: searchPlan.query,
      searchPlan,
      searchAttempt: 2,
      searchLimitations: ['language'],
      searchResults: [
        {
          url: 'https://example.com',
          publishedAt: '2026-09-06',
          score: 0.8,
          content: 'Do not persist me',
        },
      ],
    },
  ])
  searchPlan.includeDomains.push('other.com')
  const restored = restoreResearchHistoryGraph(
    researchHistoryGraphSchema.parse(JSON.parse(JSON.stringify(graph))),
  )
  assert.deepEqual(restored.nodes[0]?.searchPlan?.includeDomains, ['example.com'])
  assert.equal(restored.nodes[0]?.searchPlan?.timeRange, 'week')
  assert.equal(restored.nodes[0]?.searchAttempt, 2)
  assert.deepEqual(restored.nodes[0]?.searchLimitations, ['language'])
  assert.deepEqual(restored.nodes[0]?.searchResults?.[0], {
    url: 'https://example.com',
    publishedAt: '2026-09-06',
    score: 0.8,
    content: '',
  })
})

it('preserves evidence diagnostics and the non-error empty-result state in history', () => {
  const assessment = {
    reason: 'unmatched_quotes' as const,
    resultsCount: 5,
    relevantCount: 3,
    findingsCount: 2,
    verifiedCount: 0,
    extractionRetried: true,
  }
  const graph = createResearchHistoryGraph([
    { id: '0', label: 'Start' },
    { id: '0-0', label: 'A query', status: 'no_evidence', searchAssessment: assessment },
  ])
  const restored = restoreResearchHistoryGraph(
    researchHistoryGraphSchema.parse(JSON.parse(JSON.stringify(graph))),
  )
  assert.equal(restored.nodes[1]?.status, 'no_evidence')
  assert.deepEqual(restored.nodes[1]?.searchAssessment, assessment)
  assert.equal(restored.flowNodes[1]?.data.status, 'no_evidence')
  assert.equal(restored.nodes[1]?.error, undefined)
})
