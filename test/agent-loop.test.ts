import assert from 'node:assert/strict'
import { it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createAgentLoop, type AgentLoopOptions } from '~~/lib/agent/loop'
import {
  buildCoreMessagesFromThread,
  type AgentToolRequest,
  type AgentTransport,
  type AgentTurnRequest,
} from '~~/lib/agent/transport'
import { createResearchBlackboard } from '~~/lib/core/research-blackboard'
import type {
  AgentToolCall,
  AgentToolProgressEvent,
  AgentTurnEvent,
  PlanStep,
  ReasoningProviderMetadata,
  ResearchThread,
} from '~~/shared/types/agent-thread'
import { agentApiLimits } from '~~/shared/utils/agent-api'
import { ReportRevisionValidationError } from '~~/shared/utils/report-revision'

const url = 'https://example.com/evidence'
const createdAt = '2026-01-01T00:00:00Z'
const firstLearning = { url, learning: 'First verified finding' }
const planSteps: PlanStep[] = [
  { id: 'checked', title: 'Review existing evidence', status: 'completed' },
  { id: 'verify', title: 'Verify findings', status: 'in_progress', note: 'Check primary sources' },
  { id: 'summarize', title: 'Summarize findings', status: 'pending' },
  { id: 'compare', title: 'Compare conflicting evidence', status: 'skipped' },
]

function freezeSnapshot(value: object) {
  Object.freeze(value)
  for (const child of Object.values(value))
    if (child && typeof child === 'object' && !Object.isFrozen(child)) freezeSnapshot(child)
}

function makeThread(maxSearches = 2, maxReads = 2): ResearchThread {
  const blackboard = createResearchBlackboard({
    rootQuery: 'Find the evidence',
    maxSearches,
    maxReads,
  })
  return {
    id: 'thread',
    schemaVersion: 2,
    title: 'Find the evidence',
    createdAt,
    updatedAt: createdAt,
    status: 'idle',
    settings: { preset: 'custom', maxSearches, maxReads },
    messages: [],
    steeringQueue: [],
    reports: [],
    blackboard: blackboard.serialize(),
    graph: {
      nodes: [
        {
          id: '0',
          kind: 'root',
          label: 'Find the evidence',
          status: 'completed',
          learningIndices: [],
          verifiedCount: 0,
          createdAt,
          updatedAt: createdAt,
        },
      ],
      edges: [],
    },
  }
}

const call = (
  callId: string,
  toolName: AgentToolCall['toolName'],
  args: Record<string, unknown>,
): AgentToolCall => ({ callId, toolName, args })
const search = (callId: string, ...queries: string[]) =>
  call(callId, 'research_search', {
    tasks: queries.map((query) => ({ query, researchGoal: `Verify ${query}` })),
  })
const complete = (
  toolCalls: AgentToolCall[],
  text = '',
  resolvedMode: 'tools' | 'json' = 'tools',
): AgentTurnEvent => ({
  type: 'turn-complete',
  result: {
    finishReason: toolCalls.length ? 'tool-calls' : 'stop',
    text,
    reasoning: '',
    toolCalls,
    resolvedMode,
  },
})

function workerOutcome(
  req: Extract<AgentToolRequest, { toolName: 'research_search' | 'read_sources' }>,
): AgentToolProgressEvent {
  const input = req.input
  const query = 'plan' in input ? input.plan.query : input.researchGoal
  return {
    type: 'worker_complete',
    nodeId: input.nodeId,
    outcome: {
      nodeId: input.nodeId,
      parentNodeId: input.parentNodeId,
      action: 'plan' in input ? 'search' : 'read',
      status: 'verified',
      query,
      researchGoal: query,
      attemptedSearches: 'plan' in input ? [input.plan] : [],
      discoveredSources: [{ url, sourceType: 'urls' in input ? 'page' : 'search-result' }],
      learnings: [{ ...firstLearning, learning: query }],
      followUpQuestions: [],
      limitations: [],
      readUrlsAttempted: 'urls' in input ? input.urls : [],
      extractedSourceHashes: {},
    },
  }
}

function setup(
  initial: ResearchThread,
  turns: (AgentTurnEvent[] | ((req: AgentTurnRequest) => AsyncGenerator<AgentTurnEvent>))[],
  runTool: AgentTransport['runTool'] = async function* () {
    assert.fail('Unexpected tool')
  },
  maxTurnsPerRun?: number,
  onCheckpoint?: (snapshot: ResearchThread) => void,
  options: Partial<AgentLoopOptions> = {},
) {
  const requests: AgentTurnRequest[] = []
  const checkpoints: ResearchThread[] = []
  const states: ResearchThread[] = []
  const transport: AgentTransport = {
    async *runTurn(req) {
      requests.push(req)
      const events = turns.shift()
      assert.ok(events, 'Unexpected lead turn')
      if (typeof events === 'function') yield* events(req)
      else yield* events
    },
    runTool,
  }
  const controller = createAgentLoop(
    initial,
    transport,
    {
      fallbackLocale: 'en',
      canReadSources: true,
      maxTurnsPerRun,
      ...options,
    },
    {
      onStateChange(snapshot) {
        states.push(snapshot)
      },
      onCheckpoint(snapshot) {
        checkpoints.push(snapshot)
        onCheckpoint?.(snapshot)
      },
    },
  )
  return { controller, requests, checkpoints, states }
}

it('publishes a timed-out node and freezes its tool duration before parallel work finishes', async (t) => {
  let clock = 1000
  t.mock.method(Date, 'now', () => clock)
  const short = Promise.withResolvers<void>()
  const long = Promise.withResolvers<void>()
  const { controller, states } = setup(
    makeThread(),
    [
      [complete([search('short', 'short query'), search('long', 'long query')])],
      [complete([], 'Research complete.')],
    ],
    async function* (request) {
      assert.equal(request.toolName, 'research_search')
      const done = workerOutcome(request)
      assert.equal(done.type, 'worker_complete')
      if (request.input.plan.query === 'long query') {
        await long.promise
        yield done
      } else {
        await short.promise
        const error = 'The search provider did not respond in time.'
        yield {
          type: 'worker_error',
          nodeId: done.nodeId,
          message: error,
          searchFailureReason: 'timeout',
        }
        yield {
          ...done,
          outcome: {
            ...done.outcome,
            status: 'error',
            error,
            searchFailureReason: 'timeout',
            learnings: [],
          },
        }
      }
    },
  )
  const run = controller.sendMessage('Start')
  await setImmediate()
  clock += 25_000
  short.resolve()
  await setImmediate()
  const mid = states.at(-1)!
  assert.equal(mid.graph.nodes.find(({ toolCallId }) => toolCallId === 'short')?.status, 'error')
  const message = mid.messages.find(({ role }) => role === 'assistant')
  assert.equal(message?.role, 'assistant')
  const shortPart = message.parts.find(
    (part) => part.type === 'tool_call' && part.callId === 'short',
  )
  assert.equal(shortPart?.type, 'tool_call')
  assert.equal(shortPart.startedAtMs, 1000)
  assert.equal(shortPart.durationMs, 25_000)
  assert.equal(
    mid.graph.nodes.find(({ toolCallId }) => toolCallId === 'short')?.completedAtMs,
    26_000,
  )
  clock += 5_000
  long.resolve()
  await run
  const finalMessage = controller.getThread().messages.find(({ role }) => role === 'assistant')
  assert.equal(finalMessage?.role, 'assistant')
  assert.deepEqual(
    controller
      .getThread()
      .graph.nodes.slice(1)
      .map(({ startedAtMs, completedAtMs, durationMs }) => [
        startedAtMs,
        completedAtMs,
        durationMs,
      ]),
    [
      [1000, 26_000, 25_000],
      [1000, 31_000, 30_000],
    ],
  )
  assert.deepEqual(
    finalMessage.parts.flatMap((part) =>
      part.type === 'tool_call' ? [[part.status, part.durationMs]] : [],
    ),
    [
      ['error', 25_000],
      ['completed', 30_000],
    ],
  )
})

function getPlanParts(thread: ResearchThread) {
  return thread.messages.flatMap((message) =>
    message.role === 'assistant' ? message.parts.filter((part) => part.type === 'plan') : [],
  )
}

it('commits metadata-only reasoning before sending the next tool turn', async () => {
  const metadata: ReasoningProviderMetadata = {
    type: 'responses',
    source: 'b'.repeat(64),
    items: [
      { itemId: 'rs_one', encryptedContent: 'opaque', summary: '', beforeToolCallId: 'plan' },
    ],
  }
  const first: AgentTurnEvent = {
    type: 'turn-complete',
    result: {
      text: '',
      reasoning: '',
      reasoningProviderMetadata: metadata,
      resolvedMode: 'tools',
      toolCalls: [call('plan', 'update_plan', { steps: planSteps })],
    },
  }
  const { controller, requests } = setup(makeThread(), [[first], [complete([], 'Done.')]])
  await controller.sendMessage('Start')
  const parts = (threadMessages: ResearchThread['messages'] | AgentTurnRequest['messages']) =>
    threadMessages.flatMap((message) =>
      message.role === 'assistant' ? message.parts.filter((part) => part.type === 'reasoning') : [],
    )
  const expected = [{ type: 'reasoning', text: '', streaming: false, providerMetadata: metadata }]
  assert.deepEqual(parts(controller.getThread().messages), expected)
  assert.ok(requests[1])
  assert.deepEqual(parts(requests[1].messages), expected)
})

it('finalizes the current plan on natural completion without rewriting any historical plan', async () => {
  const initial = makeThread()
  initial.messages.push({
    id: 'historical-plan',
    role: 'assistant',
    createdAt,
    parts: [{ type: 'plan', steps: planSteps, scopeVersion: 1 }],
  })
  const { controller, checkpoints } = setup(initial, [
    [
      complete([
        call('plan-a', 'update_plan', { goal: 'First plan', steps: planSteps }),
        call('plan-b', 'update_plan', { goal: 'Latest plan', steps: planSteps }),
      ]),
    ],
    [complete([], 'Research complete.')],
  ])
  await controller.sendMessage('Start')

  const done = controller.getThread()
  assert.equal(done.status, 'completed')
  const expected: PlanStep[] = [
    planSteps[0]!,
    { ...planSteps[1]!, status: 'completed' },
    { ...planSteps[2]!, status: 'completed' },
    planSteps[3]!,
  ]
  assert.deepEqual(done.currentPlan?.steps, expected)
  const parts = getPlanParts(done)
  assert.deepEqual(
    parts.map(({ steps }) => steps),
    [planSteps, planSteps, planSteps],
  )
  assert.equal(parts.at(-1)?.goal, 'Latest plan')
  assert.equal(done.currentPlan?.goal, 'Latest plan')
  assert.match(done.currentPlan?.updatedAt ?? '', /^\d{4}-\d{2}-\d{2}T/)
  assert.deepEqual(checkpoints.at(-1), done)
})

it('ends a text reply with only successful terminal plan updates in the same turn', async () => {
  const steps = [planSteps[0]!, planSteps[3]!]
  const { controller, requests, checkpoints } = setup(makeThread(), [
    [complete([call('plan', 'update_plan', { steps })], 'Research complete.')],
  ])
  await controller.sendMessage('Start')

  assert.equal(requests.length, 1)
  const done = controller.getThread()
  assert.equal(done.status, 'completed')
  assert.deepEqual(done.currentPlan?.steps, steps)
  assert.deepEqual(getPlanParts(done).at(-1)?.steps, steps)
  assert.deepEqual(checkpoints.at(-1), done)
})

it('continues after an open plan, a reply without text, or an invalid plan update', async () => {
  for (const [steps, reply] of [
    [planSteps, 'Work is in progress.'],
    [[planSteps[0]!], ' \n '],
    [[{ ...planSteps[0]!, status: 'invalid' }], 'Check the plan.'],
  ] as const) {
    const initial = makeThread()
    initial.currentPlan = { steps: [planSteps[0]!], updatedAt: createdAt }
    const { controller, requests } = setup(initial, [
      [complete([call('plan', 'update_plan', { steps })], reply)],
      [complete([], 'Complete.')],
    ])
    await controller.sendMessage('Start')
    assert.equal(requests.length, 2)
    assert.equal(controller.getThread().status, 'completed')
  }
})

it('keeps the current plan and its last snapshot unchanged on a lead error', async () => {
  const plan = call('plan', 'update_plan', { steps: planSteps })
  const { controller, checkpoints } = setup(makeThread(), [
    [complete([plan])],
    [{ type: 'error', code: 'unknown', message: 'Lead failed', retryable: false }],
  ])
  await controller.sendMessage('Start')

  const failed = controller.getThread()
  assert.equal(failed.status, 'error')
  assert.deepEqual(failed.currentPlan?.steps, planSteps)
  assert.deepEqual(getPlanParts(failed).at(-1)?.steps, planSteps)
  const beforeError = checkpoints.find(
    ({ status, currentPlan }) => status === 'running' && currentPlan,
  )
  assert.deepEqual(failed.currentPlan, beforeError?.currentPlan)
})

it('keeps open plan steps when stopped even when an existing report leaves the thread completed', async () => {
  const initial = makeThread()
  initial.reports.push({
    id: 'report',
    version: 1,
    title: 'Existing report',
    markdown: '# Existing report',
    headings: ['Existing report'],
    citationCount: 0,
    citedIndices: [],
    createdAt,
  })
  initial.activeReportId = 'report'
  const { promise: waiting, resolve: announceWaiting } = Promise.withResolvers<void>()
  const { controller } = setup(initial, [
    [complete([call('plan', 'update_plan', { steps: planSteps })])],
    async function* ({ signal }) {
      await new Promise<void>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
        announceWaiting()
      })
    },
  ])
  const run = controller.sendMessage('Start')
  await waiting
  const beforeStop = controller.getThread()
  controller.stop()
  await run

  const stopped = controller.getThread()
  assert.equal(stopped.status, 'completed')
  assert.deepEqual(stopped.currentPlan?.steps, planSteps)
  assert.deepEqual(stopped.currentPlan, beforeStop.currentPlan)
  assert.deepEqual(getPlanParts(stopped), getPlanParts(beforeStop))
})

it('executes plan changes before concurrent searches, commits in model order, and writes after direct reads', async () => {
  const plan = call('plan', 'update_plan', {
    steps: [{ id: 'a', title: 'Verify', status: 'in_progress' }],
    scopeUpdate: { excludeDomains: ['excluded.com'] },
  })
  const read = call('read', 'read_sources', { urls: [url], researchGoal: 'Read details' })
  const write = call('write', 'write_report', { title: 'Results' })
  const finished: string[] = []
  const { promise: secondDone, resolve: finishSecond } = Promise.withResolvers<void>()
  const { controller, requests, checkpoints } = setup(
    makeThread(),
    [
      [complete([search('search', 'first', 'second'), plan], 'Starting the research.')],
      [complete([read, write])],
      [complete([], 'The report is ready.')],
    ],
    async function* (req) {
      if (req.toolName === 'write_report') {
        assert.equal(req.input.title, 'Results')
        assert.deepEqual(
          req.input.learnings.map(({ learning }) => learning),
          ['first', 'second', 'Read details'],
        )
        yield {
          type: 'report_complete',
          outcome: {
            kind: 'write_report',
            title: 'Results',
            markdown: '# Results\n\n[1] [2] [3]',
            headings: ['Results'],
            citationCount: 3,
            citedIndices: [1, 2, 3],
          },
        }
        return
      }
      if (req.toolName === 'research_search') {
        assert.deepEqual(req.input.scopeConstraints.excludeDomains, ['excluded.com'])
        if (req.input.plan.query === 'first') await secondDone
        finished.push(req.input.plan.query)
        if (req.input.plan.query === 'second') finishSecond()
      }
      assert.ok(req.toolName === 'research_search' || req.toolName === 'read_sources')
      yield workerOutcome(req)
    },
  )
  await controller.sendMessage('Start')
  const thread = controller.getThread()
  assert.equal(thread.status, 'completed')
  assert.deepEqual(finished, ['second', 'first'])
  assert.equal(requests[1]?.availability.canSearch, false)
  assert.equal(requests[1]?.availability.canRead, true)
  assert.deepEqual(
    thread.graph.nodes.slice(1).map(({ learningIndices }) => learningIndices),
    [[1], [2], [3]],
  )
  assert.equal(thread.graph.nodes.at(-1)?.parentId, thread.graph.nodes[1]?.id)
  assert.deepEqual(thread.blackboard.budget, {
    maxSearches: 2,
    usedSearches: 2,
    maxReads: 2,
    usedReads: 1,
  })
  assert.equal(thread.reports[0]?.version, 1)
  assert.equal(thread.activeReportId, thread.reports[0]?.id)
  const reportCall = requests[2]?.messages
    .flatMap((message) => (message.role === 'assistant' ? message.parts : []))
    .find((part) => part.type === 'tool_call' && part.toolName === 'write_report')
  assert.ok(reportCall?.type === 'tool_call')
  assert.match(
    String(reportCall.outputSummary?.toolResultPayload.message),
    /finalizes the plan automatically; no update_plan call is needed/,
  )
  const firstEvidence = checkpoints.find(({ blackboard }) => blackboard.learnings.length)
  assert.deepEqual(
    firstEvidence?.graph.nodes.slice(1).map(({ learningIndices }) => learningIndices),
    [[1], [2]],
  )
})

it('reserves direct reads and lets parallel workers claim distinct URLs from the same pool', async () => {
  const autoUrl = 'https://example.com/shared'
  const initial = makeThread(4, 3)
  initial.blackboard.discoveredSources.push({ url, sourceNodeId: '0', read: false })
  const otherUrl = 'https://example.com/other'
  const allocations: Array<[string, string[]]> = []
  const active = new Set<string>()
  const allStarted = Promise.withResolvers<void>()
  const secondReserved = Promise.withResolvers<void>()
  const { controller, requests } = setup(
    initial,
    [
      [
        complete([
          search('search', 'first', 'second', 'third'),
          call('read', 'read_sources', { urls: [url], researchGoal: 'Read the source' }),
        ]),
      ],
      [complete([search('final-search', 'fourth')])],
      [complete([], 'Done.')],
    ],
    async function* (req) {
      assert.ok(req.toolName === 'research_search' || req.toolName === 'read_sources')
      const event = workerOutcome(req)
      if (req.toolName === 'research_search') {
        const { plan, autoReadPool } = req.input
        assert.ok(autoReadPool)
        if (plan.query !== 'fourth') {
          active.add(plan.query)
          if (active.size === 2) allStarted.resolve()
          await allStarted.promise
        }
        assert.ok(event.type === 'worker_complete')
        const candidates =
          plan.query === 'first' ? [] : [url, `${autoUrl}?utm_source=test`, autoUrl, otherUrl]
        if (plan.query === 'third') await secondReserved.promise
        const granted = autoReadPool.reserve(candidates)
        if (plan.query === 'second') secondReserved.resolve()
        allocations.push([plan.query, granted])
        event.outcome.readUrlsAttempted = granted
      }
      yield event
    },
  )
  await controller.sendMessage('Start')

  assert.deepEqual(allocations, [
    ['first', []],
    ['second', [autoUrl, otherUrl]],
    ['third', []],
    ['fourth', []],
  ])
  assert.equal(requests[1]?.blackboard.budget.usedReads, 3)
  const done = controller.getThread()
  assert.equal(done.status, 'completed')
  assert.equal(done.blackboard.budget.usedReads, 3)
  assert.deepEqual(new Set(done.blackboard.attemptedReadUrls), new Set([url, autoUrl, otherUrl]))
})

it('charges only reserved reads when a worker disconnects before its outcome', async () => {
  const grants: string[][] = []
  const { controller } = setup(
    makeThread(2, 1),
    [
      [complete([search('first', 'first')])],
      [complete([search('second', 'second')])],
      [complete([], 'Done.')],
    ],
    async function* (req) {
      assert.equal(req.toolName, 'research_search')
      grants.push(req.input.autoReadPool!.reserve([url]))
      if (req.input.plan.query === 'first') throw new Error('Disconnected')
      yield workerOutcome(req)
    },
  )
  await controller.sendMessage('Start')
  assert.deepEqual(grants, [[url], []])
  assert.equal(controller.getThread().blackboard.budget.usedReads, 1)
  assert.equal(controller.getThread().status, 'completed')
})

it('retains a worker timeout and charges its read even if the outcome reports no evidence', async () => {
  const timeoutMessage = 'The agent tool timed out.'
  const timings = { searchMs: 2, readMs: 8, extractMs: 12 }
  const { controller } = setup(
    makeThread(2, 2),
    [[complete([search('evidence', 'deadline', 'sibling')])], [complete([], 'Done.')]],
    async function* (request) {
      assert.equal(request.toolName, 'research_search')
      const complete = workerOutcome(request)
      assert.equal(complete.type, 'worker_complete')
      if (request.input.plan.query === 'sibling') {
        yield complete
        return
      }
      const granted = request.input.autoReadPool!.reserve([url])
      assert.deepEqual(granted, [url])
      yield {
        ...complete,
        outcome: {
          ...complete.outcome,
          status: 'no_evidence',
          discoveredSources: [{ url, sourceType: 'page' }],
          learnings: [],
          readUrlsAttempted: granted,
          timings,
        },
      }
      throw new DOMException(timeoutMessage, 'TimeoutError')
    },
  )
  await controller.sendMessage('Start')

  const thread = controller.getThread()
  const [, timedOut, sibling] = thread.graph.nodes
  assert.equal(thread.status, 'completed')
  assert.equal(timedOut?.status, 'error')
  assert.equal(timedOut?.error, timeoutMessage)
  assert.equal(timedOut?.verifiedCount, 0)
  assert.deepEqual(timedOut?.timings, timings)
  assert.equal(sibling?.status, 'completed')
  assert.equal(sibling?.error, undefined)
  assert.equal(thread.blackboard.budget.usedReads, 1)
  assert.deepEqual(thread.blackboard.attemptedReadUrls, [url])
  assert.equal(thread.blackboard.executedTasks[0]?.status, 'error')
  assert.equal(thread.blackboard.executedTasks[0]?.error, timeoutMessage)
})

it('uses three worker slots by default and honors a smaller explicit limit', async () => {
  for (const [toolConcurrency, expected] of [
    [undefined, 3],
    [2, 2],
  ] as const) {
    const gate = Promise.withResolvers<void>()
    const started: string[] = []
    const { controller } = setup(
      makeThread(4, 0),
      [[complete([search('s', 'first', 'second', 'third', 'fourth')])], [complete([], 'Done.')]],
      async function* (req) {
        assert.equal(req.toolName, 'research_search')
        started.push(req.input.plan.query)
        await gate.promise
        yield workerOutcome(req)
      },
      undefined,
      undefined,
      { toolConcurrency },
    )
    const run = controller.sendMessage('Start')
    await setImmediate()
    const active = started.length
    gate.resolve()
    await run
    assert.equal(active, expected)
    assert.equal(started.length, 4)
  }
})

it('splits single-tool HTTP read quotas and preserves a timed-out read without an outcome', async () => {
  const initial = makeThread(3, 3)
  initial.blackboard.discoveredSources.push({ url, sourceNodeId: '0', read: false })
  const autoUrl = 'https://example.com/auto-read'
  const quotas: number[] = []
  const timeoutMessage = 'The agent tool timed out.'
  const { controller } = setup(
    initial,
    [
      [
        complete([
          search('s', 'first', 'second', 'third'),
          call('read', 'read_sources', { urls: [url], researchGoal: 'Read the explicit source' }),
        ]),
      ],
      [complete([], 'Done.')],
    ],
    async function* (request) {
      assert.ok(request.toolName === 'research_search' || request.toolName === 'read_sources')
      if (request.toolName === 'research_search') {
        const { input } = request
        quotas.push(input.remainingReads)
        assert.equal(input.autoReadPool, undefined)
        assert.deepEqual(input.attemptedReadUrls, [url])
        if (input.plan.query === 'first') {
          yield { type: 'reading_source', nodeId: input.nodeId, urls: [autoUrl] }
          throw new DOMException(timeoutMessage, 'TimeoutError')
        }
      }
      yield workerOutcome(request)
    },
    undefined,
    undefined,
    { mode: 'server' },
  )
  await controller.sendMessage('Start')

  const done = controller.getThread()
  const [first, ...siblings] = done.graph.nodes.filter(({ toolCallId }) => toolCallId === 's')
  assert.deepEqual(quotas, [1, 1, 0])
  assert.equal(first?.status, 'error')
  assert.equal(first?.error, timeoutMessage)
  assert.ok(siblings.every(({ status }) => status === 'completed'))
  assert.equal(done.blackboard.budget.usedReads, 2)
  assert.deepEqual(new Set(done.blackboard.attemptedReadUrls), new Set([url, autoUrl]))
})

it('makes discovered links readable in a later turn and reports partial and fully skipped read calls', async () => {
  const discovered = 'https://example.com/discovered'
  const unrelated = 'https://example.com/unrelated'
  const { controller, requests } = setup(
    makeThread(1, 3),
    [
      [complete([search('search', 'find links')])],
      [
        complete([
          call('partial', 'read_sources', {
            urls: [discovered, unrelated],
            researchGoal: 'Read details',
          }),
          call('skip', 'read_sources', { urls: [discovered], researchGoal: 'Duplicate request' }),
        ]),
      ],
      [complete([], 'Done.')],
    ],
    async function* (req) {
      assert.ok(req.toolName === 'research_search' || req.toolName === 'read_sources')
      const complete = workerOutcome(req)
      assert.equal(complete.type, 'worker_complete')
      if (req.toolName === 'research_search') {
        complete.outcome.discoveredLinks = [{ url: discovered, title: 'Details' }]
      } else {
        assert.deepEqual(req.input.urls, [discovered])
        complete.outcome.discoveredSources = [{ url: discovered, sourceType: 'page' }]
      }
      yield complete
    },
  )
  await controller.sendMessage('Start')
  assert.equal(requests[1]?.availability.canRead, true)
  const message = controller
    .getThread()
    .messages.findLast(
      (entry) =>
        entry.role === 'assistant' && entry.parts.some((part) => part.type === 'tool_call'),
    )
  assert.equal(message?.role, 'assistant')
  const [partial, skip] = message.parts.filter((part) => part.type === 'tool_call')
  assert.deepEqual(partial?.outputSummary?.toolResultPayload.skipped, [
    { url: unrelated, reason: 'not_discovered' },
  ])
  assert.deepEqual(skip?.outputSummary?.toolResultPayload.skipped, [
    { url: discovered, reason: 'duplicate' },
  ])
  assert.equal(skip?.durationMs, 0)
})

it('retains the latest reasoning at word boundaries, including after a very large delta', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const limit = agentApiLimits.reasoningChars
  const exact = 'line\n'.repeat(limit / 5)
  const deltaSnapshots: ResearchThread[] = []
  const { controller, checkpoints, states } = setup(
    makeThread(),
    [[complete([search('search', 'first')])], [complete([], 'Done.')]],
    async function* (req) {
      assert.equal(req.toolName, 'research_search')
      for (const [passId, passKind, delta] of [
        ['1', 'initial', exact],
        ['1', 'initial', 'Newest line'],
        ['1', 'initial', ' and then another line'],
        ['2', 'after_read', '中文内容🪄'.repeat(limit / 5)],
        ['2', 'after_read', '继续推理'],
        ['3', 'repair', 'x'.repeat(limit * 2)],
        ['3', 'repair', 'continuation'],
        ['3', 'repair', ' Latest complete words'],
      ] as const) {
        yield { type: 'extracting_reasoning', nodeId: req.input.nodeId, passId, passKind, delta }
        deltaSnapshots.push(controller.getThread())
        if (delta === 'Newest line') t.mock.timers.tick(50)
      }
      yield workerOutcome(req)
    },
  )
  await controller.sendMessage('Start')

  assert.equal(controller.getThread().status, 'completed')
  const streamed = deltaSnapshots.flatMap(({ graph }) => graph.nodes[1]?.reasoningPasses ?? [])
  assert.ok(streamed.some(({ content, truncated }) => content === exact && !truncated))
  assert.ok(streamed.some(({ content }) => content.endsWith('Newest line')))
  assert.ok(streamed.every(({ content }) => content.length <= limit && content.isWellFormed()))
  assert.ok(streamed.every(({ content }) => !content.includes('[Truncated]')))
  assert.equal(
    states.some(({ graph }) => graph.nodes[1]?.reasoningPasses?.[0]?.content === exact),
    false,
  )
  assert.ok(
    states.some(({ graph }) =>
      graph.nodes[1]?.reasoningPasses?.[0]?.content.endsWith('Newest line'),
    ),
  )
  const passes = checkpoints.at(-1)?.graph.nodes[1]?.reasoningPasses
  assert.match(passes![0]!.content, /^(?:line\n)+Newest line and then another line$/)
  assert.match(passes![1]!.content, /继续推理$/)
  assert.equal(passes?.[2]?.content, 'Latest complete words')
  assert.ok(passes?.every(({ truncated }) => truncated))
})

it('coalesces 200 lead deltas per second, shares untouched branches and flushes before tools', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const initial = makeThread()
  initial.messages.push({ id: 'old', role: 'user', kind: 'initial', content: 'Start', createdAt })
  initial.blackboard.learnings.push({ ...firstLearning, sourceNodeId: '0' })
  initial.reports.push({
    id: 'existing',
    version: 1,
    title: 'Earlier report',
    markdown: '# Earlier report',
    headings: ['Earlier report'],
    citationCount: 0,
    citedIndices: [],
    createdAt,
  })
  const { controller, states, checkpoints } = setup(initial, [
    async function* () {
      const first = states.at(-1)!
      freezeSnapshot(first)
      const start = states.length
      for (let index = 0; index < 100; index++) {
        yield { type: 'text-delta', delta: 't' }
        yield { type: 'reasoning-delta', delta: 'r' }
        t.mock.timers.tick(4)
        if (index === 3) freezeSnapshot(states.at(-1)!)
      }
      assert.equal(states.length - start, 25)
      const firstFrame = states[start]!
      const lastFrame = states.at(-1)!
      assert.notEqual(firstFrame.messages, lastFrame.messages)
      for (const frame of [firstFrame, lastFrame]) {
        assert.equal(frame.messages[0], first.messages[0])
        assert.equal(frame.blackboard.learnings, first.blackboard.learnings)
        assert.equal(frame.reports, first.reports)
        assert.equal(frame.graph, first.graph)
      }

      yield { type: 'text-delta', delta: ' tail' }
      assert.equal(states.at(-1), lastFrame)
      yield { type: 'tool-call', toolCall: search('live-tool', 'search') }
      const assistant = states.at(-1)?.messages.at(-1)
      assert.ok(assistant?.role === 'assistant')
      assert.deepEqual(assistant.parts[0], { type: 'text', markdown: `${'t'.repeat(100)} tail` })
      assert.equal(assistant.parts.at(-1)?.type, 'tool_call')

      yield complete([], `${'t'.repeat(100)} tail`)
    },
  ])
  await controller.sendMessage('Continue')
  assert.deepEqual(checkpoints.at(-1), controller.getThread())
  const finished = states.length
  t.mock.timers.tick(50)
  assert.equal(states.length, finished)
})

it('retains live pass facts and actual query history when the final worker outcome arrives', async () => {
  const target = { url, question: 'What does the report verify?', status: 'reading' } as const
  const { controller, checkpoints, states } = setup(
    makeThread(),
    [[complete([search('search', 'first')])], [complete([], 'Done.')]],
    async function* (req) {
      assert.equal(req.toolName, 'research_search')
      const { nodeId, plan } = req.input
      const pass = { kind: 'initial', inputCount: 2 } as const
      yield { type: 'searching', nodeId, query: plan.query, searchPlan: plan, attempt: 1 }
      yield { type: 'search_complete', nodeId, results: [], limitations: [], retrievedCount: 2 }
      yield { type: 'extracting', nodeId, passId: '1', learningCount: 0, pass }
      yield {
        type: 'extracting',
        nodeId,
        passId: '1',
        learningCount: 0,
        pass: {
          kind: 'initial',
          findingsCount: 1,
          verifiedCount: 0,
          assessmentReason: 'unmatched_quotes',
        },
      }
      yield { type: 'reading_source', nodeId, passId: '1', urls: [url], targets: [target] }
      freezeSnapshot(states.at(-1)!)
      yield {
        type: 'read_target_complete',
        nodeId,
        passId: '1',
        target: { ...target, status: 'failed' },
      }
      yield {
        type: 'searching',
        nodeId,
        query: 'revised',
        searchPlan: { ...plan, query: 'revised' },
        attempt: 2,
      }
      yield {
        type: 'extracting',
        nodeId,
        passId: '2',
        learningCount: 1,
        pass: { kind: 'rewrite', inputCount: 1, verifiedCount: 1, rewriteQuery: 'revised' },
      }
      yield workerOutcome(req)
    },
  )
  await controller.sendMessage('Start')
  assert.ok(
    states.some(
      ({ graph }) => graph.nodes[1]?.reasoningPasses?.[0]?.readTargets?.[0]?.status === 'reading',
    ),
  )
  assert.ok(states.some(({ graph }) => graph.nodes[1]?.workerVerifiedCount === 1))
  const saved = checkpoints.at(-1)!.graph.nodes[1]!
  assert.deepEqual(saved.searchQueries, ['first', 'revised'])
  assert.equal(saved.retrievedCount, 2)
  assert.equal(saved.reasoningPasses?.[0]?.inputCount, 2)
  assert.equal(saved.reasoningPasses?.[0]?.findingsCount, 1)
  assert.deepEqual(saved.reasoningPasses?.[0]?.readTargets, [{ ...target, status: 'failed' }])
  assert.equal(saved.reasoningPasses?.[1]?.rewriteQuery, 'revised')
  assert.deepEqual(saved.learningIndices, [1])
})

it('commits all evidence siblings before awaiting the first evidence checkpoint', async () => {
  let failCheckpoint = true
  const { controller } = setup(
    makeThread(3),
    [
      [complete([search('batch', 'first', 'second')])],
      [complete([search('retry', 'third')])],
      [complete([], 'Done')],
    ],
    async function* (req) {
      assert.equal(req.toolName, 'research_search')
      yield workerOutcome(req)
    },
    undefined,
    (snapshot) => {
      if (snapshot.blackboard.learnings.length && failCheckpoint) {
        failCheckpoint = false
        throw new Error('Unable to save evidence checkpoint')
      }
    },
  )
  await controller.sendMessage('Start')
  const failed = controller.getThread()
  assert.equal(failed.status, 'error')
  assert.equal(failed.blackboard.budget.usedSearches, 2)
  assert.deepEqual(
    failed.blackboard.learnings.map(({ learning }) => learning),
    ['first', 'second'],
  )
  await controller.resumeFromCheckpoint()
  assert.equal(controller.getThread().blackboard.budget.usedSearches, 3)
  assert.deepEqual(
    controller.getThread().blackboard.learnings.map(({ learning }) => learning),
    ['first', 'second', 'third'],
  )
})

it('releases all uncommitted graph reservations when an evidence outcome throws during commit', async () => {
  const { controller } = setup(
    makeThread(),
    [
      [complete([search('batch', 'invalid', 'uncommitted')])],
      [complete([search('retry', 'retry one', 'retry two')])],
      [complete([], 'Done')],
    ],
    async function* (req) {
      assert.equal(req.toolName, 'research_search')
      const event = workerOutcome(req)
      assert.equal(event.type, 'worker_complete')
      if (req.input.plan.query === 'invalid') {
        Object.defineProperty(event.outcome, 'readUrlsAttempted', {
          get() {
            throw new Error('Invalid worker outcome')
          },
        })
      }
      yield event
    },
  )
  await controller.sendMessage('Start')
  assert.equal(controller.getThread().status, 'error')
  assert.equal(controller.getThread().blackboard.budget.usedSearches, 0)
  await controller.resumeFromCheckpoint()
  const completed = controller.getThread()
  assert.equal(completed.status, 'completed')
  assert.equal(completed.blackboard.budget.usedSearches, 2)
  assert.deepEqual(
    completed.blackboard.learnings.map(({ learning }) => learning),
    ['retry one', 'retry two'],
  )
})

it('pauses for clarification, resumes on answer, and supersedes queued clarification on steering', async () => {
  const ask = call('ask', 'ask_user', { questions: [{ id: 'q', question: 'What timeframe?' }] })
  const plan = call('plan', 'update_plan', { steps: planSteps })
  const { controller, checkpoints } = setup(makeThread(), [
    [complete([plan, ask])],
    [complete([], 'Understood')],
  ])
  await controller.sendMessage('Start')
  const awaiting = controller.getThread()
  assert.equal(awaiting.status, 'awaiting_user')
  assert.deepEqual(awaiting.currentPlan?.steps, planSteps)
  assert.deepEqual(getPlanParts(awaiting).at(-1)?.steps, planSteps)
  const beforePause = checkpoints.find(
    ({ status, currentPlan }) => status === 'running' && currentPlan,
  )
  assert.deepEqual(awaiting.currentPlan, beforePause?.currentPlan)
  await controller.sendMessage('This year')
  const resolved = controller.getThread()
  assert.equal(resolved.status, 'completed')
  assert.ok(
    resolved.messages.some(
      (message) =>
        message.role === 'user' &&
        message.kind === 'clarification' &&
        message.replyToRequestId === 'ask',
    ),
  )
  assert.ok(
    resolved.messages.some(
      (message) =>
        message.role === 'assistant' &&
        message.parts.some((part) => part.type === 'clarification' && part.answered),
    ),
  )

  const { promise: asked, resolve: announceAsk } = Promise.withResolvers<void>()
  const { promise: proceed, resolve: allowAsk } = Promise.withResolvers<void>()
  const steered = setup(makeThread(), [
    async function* () {
      announceAsk()
      await proceed
      yield complete([ask])
    },
    [complete([], 'Using the new scope')],
  ])
  const run = steered.controller.sendMessage('Start')
  await asked
  steered.controller.enqueueSteering('Use last month')
  allowAsk()
  await run
  assert.equal(steered.controller.getThread().status, 'completed')
  assert.ok(
    steered.controller
      .getThread()
      .messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.parts.some((part) => part.type === 'clarification' && part.supersededBySteering),
      ),
  )
})

it('drains edits and reordering after the tool batch, and drains again after a direct reply', async () => {
  const { promise: working, resolve: announceWorker } = Promise.withResolvers<void>()
  const { promise: release, resolve: finishWorker } = Promise.withResolvers<void>()
  const { promise: replying, resolve: announceReply } = Promise.withResolvers<void>()
  const { promise: releaseReply, resolve: finishReply } = Promise.withResolvers<void>()
  const { controller, requests } = setup(
    makeThread(),
    [
      [complete([search('first', 'one')])],
      async function* () {
        announceReply()
        await releaseReply
        yield complete([], 'A reply')
      },
      [complete([], 'Last reply')],
    ],
    async function* (req) {
      announceWorker()
      await release
      assert.equal(req.signal?.aborted, false)
      assert.equal(req.toolName, 'research_search')
      yield workerOutcome(req)
    },
  )
  const run = controller.sendMessage('Start')
  await working
  const a = controller.enqueueSteering('First')
  const b = controller.enqueueSteering('Second')
  const c = controller.enqueueSteering('Remove')
  controller.editSteering(a, 'First edited')
  controller.removeSteering(c)
  controller.reorderSteering([b, a])
  finishWorker()
  await replying
  assert.ok(
    requests[1]?.messages.some(
      (message) => message.role === 'user' && message.content === '1. Second\n\n2. First edited',
    ),
  )
  assert.equal(requests[1]?.blackboard.learnings.length, 1)
  controller.enqueueSteering('Do not finish yet')
  finishReply()
  await run
  assert.equal(controller.getThread().status, 'completed')
  assert.equal(requests.length, 3)
  assert.ok(
    requests[2]?.messages.some(
      (message) =>
        message.role === 'user' &&
        message.kind === 'steering' &&
        message.content === 'Do not finish yet',
    ),
  )
})

it('interrupts only unfinished searches, preserves checked evidence, and reuses released search budget', async () => {
  const { promise: working, resolve: announceSlow } = Promise.withResolvers<void>()
  const { promise: fastDone, resolve: announceFast } = Promise.withResolvers<void>()
  const { controller, requests } = setup(
    makeThread(),
    [
      [complete([search('fast', 'fast'), search('slow', 'slow')])],
      [complete([search('retry', 'slow')])],
      [complete([], 'Used preserved evidence')],
    ],
    async function* (req) {
      assert.equal(req.toolName, 'research_search')
      if (req.input.nodeId === '0-1') {
        announceSlow()
        await new Promise<void>((_resolve, reject) =>
          req.signal!.addEventListener('abort', () => reject(req.signal!.reason), { once: true }),
        )
        return
      }
      yield workerOutcome(req)
      if (req.input.nodeId === '0-0') announceFast()
    },
  )
  const run = controller.sendMessage('Start')
  await Promise.all([working, fastDone])
  await controller.interruptAndSteer('Correct scope')
  await run
  const thread = controller.getThread()
  assert.deepEqual(
    thread.blackboard.learnings.map(({ learning }) => learning),
    ['fast', 'slow'],
  )
  assert.deepEqual(
    thread.graph.nodes.slice(1).map(({ status }) => status),
    ['completed', 'interrupted', 'completed'],
  )
  assert.equal(requests[1]?.blackboard.budget.usedSearches, 1)
  const replay = buildCoreMessagesFromThread({
    messages: requests[1]!.messages,
    dynamicContext: '',
    mode: 'tools',
  })
  const toolResults = replay.find(({ role }) => role === 'tool')
  assert.deepEqual(
    toolResults?.content
      .filter(({ type }) => type === 'tool-result')
      .map(({ toolCallId }) => toolCallId),
    ['fast', 'slow'],
  )
  const interrupted = toolResults?.content[1]
  assert.ok(interrupted?.type === 'tool-result' && interrupted.output.type === 'json')
  assert.equal(typeof interrupted.output.value, 'string')
  assert.equal(JSON.parse(interrupted.output.value).status, 'interrupted')
})

it('makes JSON fallback sticky across turns, retries once, and limits finalization tools', async () => {
  const plan = call('p', 'update_plan', { steps: planSteps })
  const { controller, checkpoints, requests } = setup(
    makeThread(0, 0),
    [
      [
        { type: 'mode-fallback', from: 'tools', to: 'json', reason: 'Unsupported' },
        complete([plan], '', 'json'),
      ],
      [
        { type: 'text-delta', delta: 'First attempt to discard' },
        {
          type: 'error',
          code: 'validation',
          message: 'bad envelope',
          retryable: true,
          tokenUsage: { totalTokens: 9 },
        },
      ],
      async function* (request) {
        request.onRunMeta?.({
          mode: 'server',
          aiProvider: 'openai-compatible',
          aiModel: 'https://private-gateway.example/route',
          apiProtocol: 'chat-completions',
          searchProvider: 'tavily',
        })
        const done = complete([], 'Final summary', 'json')
        assert.equal(done.type, 'turn-complete')
        done.result.tokenUsage = { inputTokens: 10, outputTokens: 3, totalTokens: 13 }
        yield done
      },
    ],
    undefined,
    1,
  )
  await controller.sendMessage('Start')
  assert.equal(controller.getThread().resolvedTransportMode, 'json')
  assert.deepEqual(
    requests.map(({ mode }) => mode),
    ['auto', 'json', 'json'],
  )
  assert.deepEqual(requests[1]?.availability, {
    canSearch: false,
    canRead: false,
    canWriteReport: false,
    canPatchReport: false,
    canAskUser: false,
    canUpdatePlan: false,
  })
  assert.ok(
    requests[2]?.messages.some(
      (message) => message.role === 'user' && message.content.includes('previous response'),
    ),
  )
  assert.ok(
    checkpoints.every((snapshot) =>
      snapshot.messages.every(
        (message) => message.role !== 'user' || !message.content.includes('previous response'),
      ),
    ),
  )
  const done = controller.getThread()
  assert.equal(done.status, 'completed')
  assert.deepEqual(Object.keys(done.lastRetry!).sort(), [
    'code',
    'durationMs',
    'occurredAt',
    'turn',
  ])
  assert.equal(done.lastRetry?.turn, 2)
  assert.equal(done.lastRetry?.code, 'validation')
  assert.ok(Number.isInteger(done.lastRetry?.durationMs) && done.lastRetry!.durationMs >= 0)
  assert.ok(Number.isFinite(Date.parse(done.lastRetry!.occurredAt)))
  assert.ok(checkpoints.some((checkpoint) => checkpoint.lastRetry?.code === 'validation'))
  assert.deepEqual(
    done.diagnosticEvents?.map(({ type }) => type),
    ['transport_fallback', 'turn_retry'],
  )
  assert.deepEqual(done.diagnosticEvents?.[1], { type: 'turn_retry', ...done.lastRetry })
  assert.deepEqual(done.runMeta, {
    mode: 'server',
    aiProvider: 'openai-compatible',
    apiProtocol: 'chat-completions',
    searchProvider: 'tavily',
    transportFallbackReason: 'native_tools_unsupported',
    tokenUsage: { inputTokens: 10, outputTokens: 3, totalTokens: 22 },
  })
  assert.doesNotMatch(JSON.stringify(done.messages), /First attempt to discard|bad envelope/)
  const expected: PlanStep[] = [
    planSteps[0]!,
    { ...planSteps[1]!, status: 'completed' },
    { ...planSteps[2]!, status: 'skipped' },
    planSteps[3]!,
  ]
  assert.deepEqual(done.currentPlan?.steps, expected)
  assert.deepEqual(getPlanParts(done).at(-1)?.steps, planSteps)
})

it('keeps follow-up direct answers, searches, and report patching in the same thread with stable citations', async () => {
  const initial = makeThread(0, 0)
  initial.status = 'completed'
  initial.blackboard.learnings = [{ ...firstLearning, sourceNodeId: '0' }]
  initial.messages.push({ id: 'start', role: 'user', kind: 'initial', content: 'Start', createdAt })
  initial.reports.push({
    id: 'v1',
    version: 1,
    title: 'Existing',
    markdown: '# Existing\n\n[1]',
    headings: ['Existing'],
    citationCount: 1,
    citedIndices: [1],
    createdAt,
  })
  initial.activeReportId = 'v1'
  const patch = call('patch', 'patch_report', {
    instruction: 'Update with evidence',
    targetHeadings: ['Existing'],
  })
  const { controller } = setup(
    initial,
    [
      [complete([], 'Existing evidence [1].')],
      [complete([search('new', 'Second finding')])],
      [complete([], 'New evidence [2].')],
      [complete([search('another', 'Third finding'), patch])],
      [complete([], 'Updated report.')],
    ],
    async function* (req) {
      if (req.toolName === 'research_search') {
        yield workerOutcome(req)
      } else if (req.toolName === 'patch_report') {
        assert.equal(req.input.learnings.length, 3)
        assert.equal(req.input.includeDocumentIntro, true)
        yield {
          type: 'report_complete',
          outcome: {
            kind: 'patch_report',
            markdown: '# Updated\n\n[1] [3]',
            headings: ['Updated'],
            citationCount: 3,
            citedIndices: [1, 3],
            changedBlockIds: [12],
          },
        }
      } else assert.fail('Unexpected worker')
    },
  )
  await controller.sendMessage('What did you find?')
  assert.equal(controller.getThread().blackboard.budget.usedSearches, 0)
  assert.equal(controller.getThread().settings.maxSearches, 6)
  await controller.sendMessage('Check further')
  assert.equal(controller.getThread().blackboard.learnings[1]?.learning, 'Second finding')
  await controller.sendMessage('Add one more result to the report')
  const done = controller.getThread()
  assert.deepEqual(done.blackboard.learnings[0], initial.blackboard.learnings[0])
  assert.deepEqual(done.reports[0], initial.reports[0])
  assert.equal(done.reports[1]?.parentVersionId, 'v1')
  assert.equal(done.reports[1]?.version, 2)
  assert.equal(done.reports[1]?.title, 'Updated')
  assert.equal(done.reports[1]?.citationCount, 3)
  assert.equal(done.reports[1]?.citedCount, 2)
  assert.equal(done.reports[1]?.learningPoolCount, 3)
  assert.equal(done.status, 'completed')
})

it('returns actionable patch issues, then retains the old title for a successful patch without H1', async () => {
  const thread = makeThread()
  thread.blackboard.learnings = [{ ...firstLearning, sourceNodeId: '0' }]
  thread.reports = [
    {
      id: 'v1',
      version: 1,
      title: 'Existing',
      markdown: '# Existing\n\n## Evidence\n\nVerified [1].',
      headings: ['Existing', 'Evidence'],
      citationCount: 1,
      citedIndices: [1],
      createdAt,
    },
  ]
  thread.activeReportId = 'v1'
  const args = {
    instruction: 'Correct the evidence section. Do not update the report introduction.',
    targetHeadings: ['Evidence'],
  }
  let attempts = 0
  const { controller, requests } = setup(
    thread,
    [
      [complete([call('first', 'patch_report', args)])],
      [complete([call('second', 'patch_report', args)])],
      [complete([], 'Done.')],
    ],
    async function* (req) {
      assert.equal(req.toolName, 'patch_report')
      assert.equal(req.input.includeDocumentIntro, false)
      if (++attempts === 1)
        throw new ReportRevisionValidationError([
          {
            blockId: 20,
            rejectedMarkdown: 'rejected content',
            issues: [
              {
                reason: 'out_of_range_citation',
                invalidCitationNumbers: ['4'],
                excerpt: 'rejected content',
              },
            ],
          },
        ])
      yield {
        type: 'report_complete',
        outcome: {
          kind: 'patch_report',
          markdown: '## Evidence\n\nUpdated [1].',
          headings: ['Evidence'],
          citationCount: 1,
          citedIndices: [1],
          changedBlockIds: [20],
          tokenUsage: { totalTokens: 7 },
        },
      }
    },
  )
  await controller.sendMessage('Start')
  const error = requests[1]?.messages
    .flatMap((message) => (message.role === 'assistant' ? message.parts : []))
    .find((part) => part.type === 'tool_call' && part.callId === 'first')
  assert.equal(error?.type, 'tool_call')
  assert.match(error.outputSummary!.message, /Block 20: out_of_range_citation \(4\)/)
  assert.deepEqual(error.outputSummary!.toolResultPayload.revisionIssues, [
    { blockId: 20, reason: 'out_of_range_citation', invalidCitationNumbers: ['4'] },
  ])
  assert.doesNotMatch(JSON.stringify(error), /rejected content/)
  const done = controller.getThread()
  assert.equal(done.reports.length, 2)
  assert.equal(done.reports[1]?.title, 'Existing')
  assert.equal(done.runMeta?.tokenUsage?.totalTokens, 7)
})

it('restores interrupted checkpoints and drains steering while keeping native call results paired', async () => {
  const initial = makeThread()
  initial.status = 'interrupted'
  initial.currentPlan = { steps: planSteps, updatedAt: createdAt }
  initial.messages.push(
    { id: 'start', role: 'user', kind: 'initial', content: 'Start', createdAt },
    {
      id: 'assistant',
      role: 'assistant',
      createdAt,
      parts: [
        { type: 'reasoning', text: 'Checking.', streaming: true },
        {
          type: 'tool_call',
          toolName: 'research_search',
          callId: 'pending',
          status: 'running',
          input: {},
        },
        { type: 'plan', steps: planSteps, scopeVersion: 1 },
      ],
    },
  )
  initial.steeringQueue.push({ id: 'steer', content: 'Use the new scope', createdAt })
  const { controller, requests, checkpoints } = setup(initial, [
    [complete([], 'Resumed with the new scope.')],
  ])
  await controller.resumeFromCheckpoint()
  const messages = requests[0]!.messages
  const assistant = messages.find(({ role }) => role === 'assistant')
  assert.equal(assistant?.parts[0]?.type === 'reasoning' && assistant.parts[0].streaming, false)
  assert.equal(
    assistant?.parts[1]?.type === 'tool_call' && assistant.parts[1].status,
    'interrupted',
  )
  assert.equal(messages.at(-1)?.role, 'user')
  assert.deepEqual(requests[0]?.currentPlan, initial.currentPlan)
  assert.deepEqual(assistant?.parts[2], getPlanParts(initial)[0])
  for (const snapshot of checkpoints.filter(({ status }) => status === 'running')) {
    assert.deepEqual(snapshot.currentPlan, initial.currentPlan)
    assert.deepEqual(getPlanParts(snapshot), getPlanParts(initial))
  }
  const projected = buildCoreMessagesFromThread({
    messages,
    mode: 'tools',
    dynamicContext: '',
  })
  const replay = projected.find(({ role }) => role === 'tool')?.content[0]
  assert.ok(replay?.type === 'tool-result' && replay.output.type === 'json')
  assert.equal(replay.toolCallId, 'pending')
  assert.equal(typeof replay.output.value, 'string')
  assert.equal(JSON.parse(replay.output.value).status, 'interrupted')
  const done = controller.getThread()
  assert.equal(done.status, 'completed')
  assert.notEqual(done.currentPlan?.updatedAt, createdAt)
  assert.deepEqual(done.steeringQueue, [])
})

it('interrupts a streaming report without replacing its committed predecessor', async () => {
  const initial = makeThread()
  initial.status = 'completed'
  initial.blackboard.learnings = [{ ...firstLearning, sourceNodeId: '0' }]
  initial.reports.push({
    id: 'v1',
    version: 1,
    title: 'Existing',
    markdown: '# Existing\n\n[1]',
    headings: ['Existing'],
    citationCount: 1,
    citedIndices: [1],
    createdAt,
  })
  initial.activeReportId = 'v1'
  const { promise: streaming, resolve: announceDraft } = Promise.withResolvers<void>()
  const { controller, requests } = setup(
    initial,
    [[complete([call('report', 'write_report', {})])], [complete([], 'Kept the previous report.')]],
    async function* (req) {
      assert.equal(req.toolName, 'write_report')
      yield { type: 'report_delta', delta: '# Partial draft' }
      await new Promise<void>((_resolve, reject) => {
        req.signal!.addEventListener('abort', () => reject(req.signal!.reason), { once: true })
        announceDraft()
      })
    },
  )
  const run = controller.sendMessage('Rewrite the report')
  await streaming
  await controller.interruptAndSteer('Keep the old report')
  await run
  assert.deepEqual(controller.getThread().reports, initial.reports)
  assert.equal(controller.getThread().activeReportId, 'v1')
  assert.equal(requests[1]?.activeReportSummary?.version, 1)
  const reportCall = requests[1]?.messages.find((message) => message.role === 'assistant')
  assert.ok(
    reportCall?.role === 'assistant' &&
      reportCall.parts.some((part) => part.type === 'tool_call' && part.status === 'interrupted'),
  )
})

it('preserves discovered sources, exposes source previews, and allows retrying after a search timeout', async () => {
  const discovered = {
    url: 'https://example.com/off-topic',
    title: 'Unrelated dealer listing',
    sourceType: 'search-result' as const,
  }
  let attempt = 0
  const { controller, requests } = setup(
    makeThread(2, 2),
    [
      [complete([search('s1', 'AITO M7 896-line')])],
      [complete([search('s2', 'AITO M7 896-line')])],
      [complete([], 'Retried and completed.')],
    ],
    async function* (req) {
      assert.equal(req.toolName, 'research_search')
      attempt++
      if (attempt === 1) {
        yield {
          type: 'search_complete',
          nodeId: req.input.nodeId,
          results: [discovered],
          limitations: [],
          retrievedCount: 1,
        }
        throw new DOMException('The agent operation timed out.', 'TimeoutError')
      }
      yield workerOutcome(req)
    },
    undefined,
    undefined,
    { searchLanguage: 'en' },
  )
  await controller.sendMessage('Start')

  const thread = controller.getThread()
  assert.equal(thread.status, 'completed')
  assert.equal(attempt, 2)
  assert.ok(thread.blackboard.discoveredSources.some(({ url }) => url === discovered.url))
  const firstCall = thread.messages
    .find((message) => message.role === 'assistant')
    ?.parts.find((part) => part.type === 'tool_call' && part.callId === 's1')
  assert.equal(firstCall?.type, 'tool_call')
  assert.equal(firstCall.status, 'error')
  assert.equal(firstCall.progress?.completedCount, undefined)
  assert.deepEqual(firstCall.outputSummary?.toolResultPayload?.discoveredSources, [discovered])
  // The second turn received the discovered source in its unread blackboard pool so it could read or pivot.
  assert.ok(requests[1]?.blackboard.discoveredSources.some(({ url }) => url === discovered.url))
  assert.equal(requests[1]?.blackboard.executedTasks[0]?.status, 'error')
})
