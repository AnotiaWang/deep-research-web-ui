import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, it } from 'node:test'
import type { LanguageModelV1StreamPart } from 'ai'
import { MockLanguageModelV1, convertArrayToReadableStream } from 'ai/test'
import { resolveResearchRetryDepth } from '../app/utils/research-retry.ts'
import { deepResearch, type ResearchStep } from '../lib/core/deep-research.ts'
import type { WebSearchFunction } from '../lib/core/web-search.ts'
import type { SearchPlan } from '../shared/utils/search-plan.ts'

const globals = globalThis as typeof globalThis & { getLanguageModel?: () => MockLanguageModelV1 }
const originalModel = globals.getLanguageModel
afterEach(() => {
  globals.getLanguageModel = originalModel
})

const goal = 'Verify the rail project schedule'
const schedule = 'Opening schedule'
const costs = 'Funding allocation'
const combined = 'Combined project update'
const details = 'Construction timeline'
const task = (query: string) => ({ query, researchGoal: goal })
const nextTask = (query: string, parentNodeId: string) => ({ ...task(query), parentNodeId })
const planning = (...queries: string[]) => ({ queries: queries.map(task) })
const continuation = (...nextTasks: Array<SearchPlan & { parentNodeId: string }>) => ({
  decision: 'continue',
  gaps: ['Check project records'],
  nextTasks,
})
const evidenceFor = (query: string) => ({
  url: `https://example.com/${encodeURIComponent(query)}`,
  content: `Project records confirm the figures for ${query}.`,
})
const findingFor = (query: string) => `Verified finding for ${query}`
function extraction(query: string) {
  const { url, content } = evidenceFor(query)
  return {
    learnings: [{ url, learning: findingFor(query), quote: content }],
    relevantUrls: [url],
    followUpQuestions: [`What is still missing from ${query}?`],
  }
}

function streamOutput(value: unknown, finishReason: 'stop' | 'length' = 'stop') {
  const parts: LanguageModelV1StreamPart[] = [
    { type: 'text-delta', textDelta: JSON.stringify(value) },
    { type: 'finish', finishReason, usage: { promptTokens: 1, completionTokens: 1 } },
  ]
  return parts
}

function mockModel(responses: Array<(prompt: string) => LanguageModelV1StreamPart[]>) {
  const calls: string[][] = []
  globals.getLanguageModel = () =>
    new MockLanguageModelV1({
      doStream: async ({ prompt }) => {
        const messages = prompt.map(({ content }) =>
          typeof content === 'string'
            ? content
            : content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
        )
        calls.push(messages)
        const response = responses.shift()
        assert.ok(response, 'Unexpected model call')
        return {
          rawCall: { rawPrompt: '', rawSettings: {} },
          stream: convertArrayToReadableStream(response(messages.at(-1)!)),
        }
      },
    })
  return calls
}

const respond = (value: unknown) => () => streamOutput(value)
const extractCurrentSearch = (prompt: string) => {
  const query = prompt.match(/<query>(.*?)<\/query>/)?.[1]
  assert.ok(query)
  return streamOutput(extraction(query))
}

async function run(options: Partial<Parameters<typeof deepResearch>[0]> = {}) {
  const steps: ResearchStep[] = []
  const searches: string[] = []
  const result = await deepResearch({
    query: goal,
    breadth: 2,
    maxDepth: 4,
    currentDepth: 1,
    languageCode: 'en',
    aiConfig: { provider: 'openai-compatible', model: 'mock' },
    webSearchFunction: async (query) => {
      searches.push(query)
      return [evidenceFor(query)]
    },
    onProgress: (step) => steps.push(step),
    ...options,
  })
  return { steps, result, searches }
}

function emittedNodes(steps: ResearchStep[]) {
  return steps
    .filter((step) => step.type === 'generating_query')
    .map(({ result, nodeId, parentNodeId }) => [result.query, nodeId, parentNodeId])
}

describe('research agent loop', () => {
  it('shares evidence across parallel branches and filters seen and same-round queries', async () => {
    const calls = mockModel([
      respond(planning(schedule, costs)),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(
        continuation(
          nextTask(' OPENING   schedule ', '0-1'),
          nextTask(combined, '0-1'),
          nextTask('combined PROJECT update', '0-0'),
          nextTask(details, '0-0'),
        ),
      ),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(continuation(nextTask('COMBINED project update', '0'), nextTask(costs, '0-1'))),
    ])
    const searches: string[] = []
    let inFlight = 0
    let peakConcurrency = 0
    const { steps, result } = await run({
      webSearchFunction: async (query) => {
        searches.push(query)
        peakConcurrency = Math.max(peakConcurrency, ++inFlight)
        await setImmediate()
        inFlight--
        return [evidenceFor(query)]
      },
    })
    assert.equal(peakConcurrency, 2)
    assert.deepEqual(searches, [schedule, costs, combined, details])
    assert.deepEqual(emittedNodes(steps), [
      [schedule, '0-0', '0'],
      [costs, '0-1', '0'],
      [combined, '0-1-0', '0-1'],
      [details, '0-0-0', '0-0'],
    ])
    assert.deepEqual(
      steps
        .filter((step) => step.type === 'generated_query')
        .map(({ query, nodeId }) => [query, nodeId]),
      emittedNodes(steps).map(([query, nodeId]) => [query, nodeId]),
    )
    assert.equal(calls.length, 7)
    const firstReflection = calls[3]!.at(-1)!
    assert.ok(firstReflection.includes(findingFor(schedule)))
    assert.ok(firstReflection.includes(findingFor(costs)))
    assert.match(firstReflection, /"round":1,"remainingRounds":3/)
    assert.match(firstReflection, /"validParentNodeIds":\["0","0-0","0-1"\]/)
    assert.deepEqual(calls[6]!.slice(0, calls[3]!.length), calls[3])
    const secondReflection = calls[6]!.at(-1)!
    assert.ok(secondReflection.includes(findingFor(combined)))
    assert.ok(secondReflection.includes(findingFor(details)))
    assert.match(secondReflection, /"totalLearningsCount":4/)
    assert.deepEqual(
      result.learnings.map(({ learning }) => learning),
      searches.map(findingFor),
    )
    assert.deepEqual(
      steps.filter(({ type }) => type === 'complete'),
      [{ type: 'complete', learnings: result.learnings }],
    )
    assert.equal(steps.at(-1)?.type, 'complete')
  })

  it('stops on finish even if the response includes more tasks', async () => {
    const calls = mockModel([
      respond(planning(schedule)),
      extractCurrentSearch,
      () => [
        { type: 'reasoning', textDelta: 'The schedule is verified.' },
        ...streamOutput({ ...continuation(nextTask(details, '0-0')), decision: 'finish' }),
      ],
    ])
    const { steps, searches, result } = await run()
    assert.equal(calls.length, 3)
    assert.deepEqual(searches, [schedule])
    assert.equal(result.learnings.length, 1)
    assert.deepEqual(
      steps.filter((step) => step.type === 'generating_query_reasoning'),
      [{ type: 'generating_query_reasoning', delta: 'The schedule is verified.', nodeId: '0-0' }],
    )
  })

  it('caps the next batch at the search budget and stops with rounds remaining', async () => {
    const calls = mockModel([
      respond(planning(schedule, costs)),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(continuation(nextTask(combined, 'unknown-node'), nextTask(details, '0-0'))),
      extractCurrentSearch,
    ])
    const { steps, searches, result } = await run({ maxSearches: 3 })
    assert.equal(calls.length, 5)
    assert.match(calls[3]!.at(-1)!, /"remainingRounds":3,"remainingSearches":1,"maxNextTasks":1/)
    assert.deepEqual(searches, [schedule, costs, combined])
    assert.deepEqual(emittedNodes(steps).at(-1), [combined, '0-2', '0'])
    assert.equal(result.learnings.length, 3)
  })

  it('retains date and domain restrictions shared by the initial plans when reanchoring', async () => {
    const scope = {
      startDate: '2026-03-01',
      endDate: '2026-03-31',
      includeDomains: ['docs.example.com', 'example.com'],
    }
    const calls = mockModel([
      respond({
        queries: [
          { ...task(schedule), ...scope },
          { ...task(costs), ...scope, includeDomains: [...scope.includeDomains].reverse() },
        ],
      }),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(continuation(nextTask(combined, 'unknown-node'))),
      extractCurrentSearch,
    ])
    const { steps } = await run({ maxDepth: 2 })
    assert.deepEqual(emittedNodes(steps).at(-1), [combined, '0-2', '0'])
    const lastSearch = steps.filter((step) => step.type === 'searching').at(-1)?.searchPlan
    assert.deepEqual(lastSearch, { ...task(combined), ...scope, timeRange: undefined })
    assert.match(calls[4]!.at(-1)!, /"includeDomains":\["docs.example.com","example.com"\]/)
  })

  it('preserves root-level comparison filters when initial searches happened to share a scope', async () => {
    const initialScope = { timeRange: 'week' as const, includeDomains: ['rail.example'] }
    mockModel([
      respond({
        queries: [
          { ...task(schedule), ...initialScope },
          { ...task(costs), ...initialScope },
        ],
      }),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(
        continuation(
          { ...nextTask(schedule, '0'), timeRange: 'month' as const },
          { ...nextTask(costs, 'unknown-node'), includeDomains: ['records.example'] },
        ),
      ),
      extractCurrentSearch,
      extractCurrentSearch,
    ])
    const { steps, searches } = await run({ maxDepth: 2 })
    assert.deepEqual(searches, [schedule, costs, schedule, costs])
    const plans = steps.filter((step) => step.type === 'searching').map((step) => step.searchPlan)
    assert.equal(plans[2]?.timeRange, 'month')
    assert.deepEqual(plans[2]?.includeDomains, initialScope.includeDomains)
    assert.equal(plans[3]?.timeRange, initialScope.timeRange)
    assert.deepEqual(plans[3]?.includeDomains, ['records.example'])
  })

  it('enforces request-level scope on the root even when a follow-up supplies its own filters', async () => {
    const scope = { timeRange: 'week' as const, includeDomains: ['rail.example'] }
    mockModel([
      respond({
        ...planning(schedule),
        requestedSearchScope: {
          startDate: '2026-03-01',
          includeDomains: ['other.example'],
        },
      }),
      extractCurrentSearch,
      respond(
        continuation({
          ...nextTask(combined, '0'),
          timeRange: 'month' as const,
          includeDomains: ['records.example'],
        }),
      ),
      extractCurrentSearch,
    ])
    const { steps } = await run({ maxDepth: 2, searchConstraints: scope })
    const lastSearch = steps.filter((step) => step.type === 'searching').at(-1)?.searchPlan
    assert.deepEqual(lastSearch, {
      ...task(combined),
      ...scope,
      startDate: undefined,
      endDate: undefined,
    })
  })

  it('carries restrictions from the user prompt into every round', async () => {
    const requestedSearchScope = {
      startDate: '2026-03-01',
      endDate: '2026-03-31',
      includeDomains: ['rail.example'],
    }
    const calls = mockModel([
      respond({ ...planning(schedule), requestedSearchScope }),
      extractCurrentSearch,
      respond(
        continuation({
          ...nextTask(combined, '0'),
          timeRange: 'year',
          includeDomains: ['records.example'],
        }),
      ),
      extractCurrentSearch,
    ])
    const { steps, searches } = await run({
      query: 'Find the opening schedule using only rail.example articles published in March 2026',
      maxDepth: 2,
    })
    assert.deepEqual(searches, [schedule, combined])
    for (const step of steps.filter((step) => step.type === 'searching')) {
      assert.deepEqual(step.searchPlan?.includeDomains, requestedSearchScope.includeDomains)
      assert.equal(step.searchPlan?.startDate, requestedSearchScope.startDate)
      assert.equal(step.searchPlan?.endDate, requestedSearchScope.endDate)
      assert.equal(step.searchPlan?.timeRange, undefined)
    }
    assert.match(calls[0]!.at(-1)!, /exclude per-task comparison filters/)
  })

  it('keeps comparison windows narrower than the requested research window', async () => {
    const march = { startDate: '2026-03-01', endDate: '2026-03-31' }
    const april = { startDate: '2026-04-01', endDate: '2026-04-30' }
    const june = { startDate: '2026-06-01', endDate: '2026-07-15' }
    mockModel([
      respond({
        requestedSearchScope: {
          startDate: '2026-01-01',
          endDate: '2026-06-30',
          includeDomains: ['rail.example', 'records.example', 'east.archive.example'],
        },
        queries: [
          { ...task(schedule), ...march, includeDomains: ['docs.rail.example', 'other.example'] },
          {
            ...task(schedule),
            ...april,
            includeDomains: ['archive.example', 'records.example', 'east.archive.example'],
          },
        ],
      }),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(continuation({ ...nextTask(schedule, '0'), ...june })),
      extractCurrentSearch,
    ])
    const { steps, searches } = await run({
      query: 'Use only first-half 2026 sources to compare March, April, and June',
      maxDepth: 2,
    })
    assert.deepEqual(searches, [schedule, schedule, schedule])
    assert.deepEqual(
      steps
        .filter((step) => step.type === 'searching')
        .map(({ searchPlan }) => [
          searchPlan?.startDate,
          searchPlan?.endDate,
          searchPlan?.includeDomains,
        ]),
      [
        [march.startDate, march.endDate, ['docs.rail.example']],
        [april.startDate, april.endDate, ['east.archive.example', 'records.example']],
        [june.startDate, '2026-06-30', ['rail.example', 'records.example', 'east.archive.example']],
      ],
    )
  })

  it('resolves the chosen parent before validating dates so the entire valid batch can run', async () => {
    mockModel([
      respond({ queries: [{ ...task(schedule), timeRange: 'week' }, task(costs)] }),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(
        continuation(
          { ...nextTask(combined, '0-0'), startDate: '2026-03-31', endDate: '2026-03-01' },
          nextTask(details, '0-1'),
        ),
      ),
      extractCurrentSearch,
      extractCurrentSearch,
    ])
    const { steps, searches } = await run({ maxDepth: 2 })
    assert.deepEqual(searches, [schedule, costs, combined, details])
    const plans = steps.filter((step) => step.type === 'searching').map((step) => step.searchPlan)
    assert.equal(plans[2]?.timeRange, 'week')
    assert.equal(plans[2]?.startDate, undefined)
    assert.equal(plans[2]?.endDate, undefined)
    assert.equal(plans[3]?.timeRange, undefined)
    assert.ok(steps.every((step) => step.type !== 'error'))
  })

  it('runs valid root follow-ups after skipping a task with reversed dates', async () => {
    mockModel([
      respond({ queries: [{ ...task(schedule), timeRange: 'week' }] }),
      extractCurrentSearch,
      respond(
        continuation(
          { ...nextTask(combined, '0'), startDate: '2026-03-31', endDate: '2026-03-01' },
          nextTask(details, '0'),
        ),
      ),
      extractCurrentSearch,
    ])
    const { steps, searches, result } = await run({ maxDepth: 2 })
    assert.deepEqual(searches, [schedule, details])
    assert.deepEqual(emittedNodes(steps).at(-1), [details, '0-1', '0'])
    assert.equal(result.learnings.length, 2)
  })

  it('keeps a scoped retry plan when an initial task is outside the requested dates', async () => {
    const requestedSearchScope = {
      startDate: '2026-03-01',
      endDate: '2026-03-31',
      includeDomains: ['rail.example'],
    }
    mockModel([
      respond({
        requestedSearchScope,
        queries: [{ ...task(schedule), startDate: '2026-04-01', endDate: '2026-04-30' }],
      }),
    ])
    const original = await run({ maxDepth: 1 })
    assert.deepEqual(original.searches, [])
    const error = original.steps.find((step) => step.type === 'error')
    assert.equal(error?.nodeId, '0-0')
    assert.ok(error?.retrySearchPlan)

    const calls = mockModel([extractCurrentSearch])
    const retry = await run({
      maxDepth: 1,
      retryNode: { id: error.nodeId, label: schedule, searchPlan: error.retrySearchPlan },
    })
    assert.deepEqual(retry.searches, [schedule])
    assert.equal(calls.length, 1)
    const search = retry.steps.find((step) => step.type === 'searching')
    assert.deepEqual(search?.searchPlan, {
      ...task(schedule),
      ...requestedSearchScope,
      timeRange: undefined,
    })
  })

  it('executes identical keywords when effective branch filters differ', async () => {
    mockModel([
      respond({ queries: [{ ...task(schedule), timeRange: 'week' }, task(costs)] }),
      extractCurrentSearch,
      extractCurrentSearch,
      respond(
        continuation(nextTask(schedule.toUpperCase(), '0-0'), nextTask(schedule, '0-1'), {
          ...nextTask(schedule, '0-1'),
          includeDomains: ['docs.example.com'],
        }),
      ),
      extractCurrentSearch,
      extractCurrentSearch,
    ])
    const { steps, searches } = await run({ maxDepth: 2 })
    assert.deepEqual(searches, [schedule, costs, schedule, schedule])
    const plans = steps.filter((step) => step.type === 'searching').map((step) => step.searchPlan)
    assert.deepEqual(plans.slice(2), [
      task(schedule),
      { ...task(schedule), includeDomains: ['docs.example.com'] },
    ])
  })

  it('executes the saved node and anchors further rounds within its retry subtree', async () => {
    const anchor = '0-1-0'
    const calls = mockModel([
      extractCurrentSearch,
      respond(continuation(nextTask(schedule, anchor), nextTask(combined, '0-1'))),
      extractCurrentSearch,
      respond(continuation(nextTask(details, `${anchor}-0`))),
      extractCurrentSearch,
    ])
    const { steps, searches, result } = await run({
      retryNode: { id: anchor, label: schedule, searchPlan: { includeDomains: ['example.com'] } },
      currentDepth: 2,
      learnings: [{ url: 'https://example.com/retry', learning: 'Previous verified finding' }],
    })
    assert.deepEqual(searches, [schedule, combined, details])
    assert.deepEqual(emittedNodes(steps), [
      [combined, `${anchor}-0`, anchor],
      [details, `${anchor}-0-0`, `${anchor}-0`],
    ])
    assert.deepEqual(
      steps.filter((step) => step.type === 'generating_query').map((step) => step.researchRound),
      [3, 4],
    )
    assert.equal(steps[0]?.type, 'searching')
    assert.equal(steps[0]?.nodeId, anchor)
    assert.ok(steps.every((step) => step.type !== 'complete' && step.type !== 'error'))
    assert.equal(calls.length, 5)
    assert.match(calls[1]![2]!, /"anchorNodeId":"0-1-0","plannedTasks":/)
    assert.match(calls[1]!.at(-1)!, /"validParentNodeIds":\["0-1-0"\]/)
    assert.match(calls[4]!.at(-1)!, /"includeDomains":\["example.com"\]/)
    assert.equal(result.learnings[0]?.learning, 'Previous verified finding')
    assert.equal(result.learnings.length, 4)
  })

  it('retries a root-attached final-round node without calling the reflector', async () => {
    mockModel([
      respond(planning(schedule)),
      extractCurrentSearch,
      respond(continuation(nextTask(combined, '0'))),
      extractCurrentSearch,
    ])
    const original = await run({ maxDepth: 2 })
    const node = original.steps.find(
      (step) => step.type === 'generating_query' && step.result.query === combined,
    )
    assert.ok(node?.type === 'generating_query')
    assert.equal(node.parentNodeId, '0')
    assert.equal(node.researchRound, 2)

    const calls = mockModel([extractCurrentSearch])
    const retryNode = { id: node.nodeId, label: combined, researchRound: node.researchRound }
    const retry = await run({
      maxDepth: 2,
      retryNode,
      currentDepth: resolveResearchRetryDepth(retryNode),
    })
    assert.deepEqual(retry.searches, [combined])
    assert.equal(calls.length, 1)
    assert.ok(retry.steps.every((step) => step.type !== 'error'))
  })

  it('can recover evidence from a new child when the retried node has no evidence', async () => {
    const anchor = '0-1'
    const calls = mockModel([
      respond({ learnings: [], relevantUrls: [], followUpQuestions: [] }),
      respond(continuation(nextTask(combined, anchor))),
      extractCurrentSearch,
    ])
    const { steps, searches, result } = await run({
      maxDepth: 2,
      retryNode: { id: anchor, label: schedule },
    })
    assert.deepEqual(searches, [schedule, combined])
    assert.match(calls[1]!.at(-1)!, /"status":"no_evidence"/)
    assert.ok(steps.some((step) => step.type === 'no_evidence' && step.nodeId === anchor))
    assert.deepEqual(emittedNodes(steps), [[combined, `${anchor}-0`, anchor]])
    assert.equal(result.learnings[0]?.learning, findingFor(combined))
  })

  it('keeps verified evidence and emits an error when a plausible reflected plan is truncated', async (t) => {
    t.mock.method(console, 'warn', () => {})
    const calls = mockModel([
      respond(planning(schedule)),
      extractCurrentSearch,
      () => streamOutput(continuation(nextTask(details, '0-0')), 'length'),
    ])
    const { steps, searches, result } = await run()
    assert.equal(calls.length, 3)
    assert.deepEqual(searches, [schedule])
    assert.equal(emittedNodes(steps).length, 1)
    const [error, complete] = steps.slice(-2)
    assert.ok(error?.type === 'error')
    assert.equal(error.nodeId, '0-0')
    assert.match(error.message, /truncated/)
    assert.deepEqual(complete, { type: 'complete', learnings: result.learnings })
    assert.equal(result.learnings[0]?.learning, findingFor(schedule))
  })

  it('keeps existing evidence and starts no searches after the initial plan is truncated', async (t) => {
    t.mock.method(console, 'warn', () => {})
    const requestedSearchScope = { includeDomains: ['rail.example'], startDate: '2026-03-01' }
    const calls = mockModel([
      () => streamOutput({ ...planning(schedule), requestedSearchScope }, 'length'),
      extractCurrentSearch,
    ])
    const learnings = [{ url: 'https://rail.example/plan', learning: 'Verified evidence' }]
    const { steps, searches, result } = await run({ learnings, maxDepth: 1 })
    assert.equal(calls.length, 1)
    assert.deepEqual(searches, [])
    assert.ok(steps.every((step) => step.type !== 'generated_query'))
    const error = steps.find((step) => step.type === 'error')
    assert.equal(error?.nodeId, '0')
    assert.match(error?.message ?? '', /truncated/)
    assert.deepEqual(result.learnings, learnings)
    assert.deepEqual(steps.at(-1), { type: 'complete', learnings })
  })

  it('keeps verified evidence when the reflection provider fails after returning a plan', async (t) => {
    t.mock.method(console, 'error', () => {})
    const upstreamError = Object.assign(new Error('Incorrect API key provided: sk-test-key'), {
      url: 'https://gateway.example/chat/completions',
      statusCode: 401,
    })
    const calls = mockModel([
      respond(planning(schedule)),
      extractCurrentSearch,
      () => [
        { type: 'text-delta', textDelta: JSON.stringify(continuation(nextTask(details, '0-0'))) },
        { type: 'error', error: upstreamError },
      ],
    ])
    const { steps, searches, result } = await run()
    assert.equal(calls.length, 3)
    assert.deepEqual(searches, [schedule])
    assert.deepEqual(steps.slice(-2), [
      { type: 'error', nodeId: '0-0', message: 'The AI provider rejected the request (HTTP 401).' },
      { type: 'complete', learnings: result.learnings },
    ])
    assert.equal(result.learnings[0]?.learning, findingFor(schedule))
  })

  it('skips reflection in Quick mode even with remaining follow-up questions', async () => {
    const calls = mockModel([respond(planning(schedule)), extractCurrentSearch])
    const { steps, searches, result } = await run({ maxDepth: 1 })
    assert.equal(calls.length, 2)
    assert.deepEqual(searches, [schedule])
    assert.ok(
      steps.some((step) => step.type === 'node_complete' && step.result?.followUpQuestions.length),
    )
    assert.deepEqual(steps.at(-1), { type: 'complete', learnings: result.learnings })
  })

  for (const mode of ['read', 'read failed', 'no reader'] as const) {
    it(`runs source refinement as a single round with ${mode}`, async () => {
      const source = evidenceFor(goal)
      const calls = mockModel(
        mode === 'read'
          ? [extractCurrentSearch]
          : [respond(planning(schedule)), extractCurrentSearch],
      )
      const operations: string[] = []
      const search: WebSearchFunction = async (query) => {
        operations.push(`search ${query}`)
        return [evidenceFor(query)]
      }
      if (mode !== 'no reader') {
        search.readSource = async () => {
          operations.push('read')
          return mode === 'read' ? source : undefined
        }
      }
      const { steps, result } = await run({
        sourceUrls: [source.url],
        webSearchFunction: search,
      })
      assert.equal(calls.length, mode === 'read' ? 1 : 2)
      assert.deepEqual(
        operations,
        {
          read: ['read'],
          'read failed': ['read', `search ${schedule}`],
          'no reader': [`search ${schedule}`],
        }[mode],
      )
      assert.ok(
        steps.some(
          (step) => step.type === 'node_complete' && step.result?.followUpQuestions.length,
        ),
      )
      assert.equal(result.learnings.length, 1)
      assert.equal(
        result.learnings[0]?.evidence?.sourceType,
        mode === 'read' ? 'page' : 'search-result',
      )
      assert.equal(steps.at(-1)?.type, 'complete')
    })
  }

  it('honors the original prompt scope when source refinement falls back to search', async () => {
    const scope = {
      includeDomains: ['rail.example'],
      startDate: '2026-03-01',
      endDate: '2026-03-31',
    }
    const calls = mockModel([
      respond({ ...planning(schedule), requestedSearchScope: scope }),
      extractCurrentSearch,
    ])
    const webSearchFunction: WebSearchFunction = async (_, options) => {
      assert.deepEqual(options?.includeDomains, scope.includeDomains)
      assert.equal(options?.startDate, scope.startDate)
      assert.equal(options?.endDate, scope.endDate)
      return [evidenceFor(schedule)]
    }
    webSearchFunction.readSource = async () => undefined
    const { steps, result } = await run({
      query: 'Check the dates in the report',
      originalQuery: 'Use only March 2026 articles on rail.example',
      sourceUrls: [evidenceFor(schedule).url],
      webSearchFunction,
    })
    assert.equal(result.learnings.length, 1)
    assert.equal(calls.length, 2)
    assert.ok(steps.every((step) => step.type !== 'error'))
  })
})
