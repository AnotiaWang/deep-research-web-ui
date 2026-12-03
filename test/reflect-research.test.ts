import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { LanguageModelV1CallOptions, LanguageModelV1StreamPart } from 'ai'
import { MockLanguageModelV1, convertArrayToReadableStream } from 'ai/test'
import { countTokens, promptTokenBudget } from '../lib/ai/providers.ts'
import {
  createResearchOrchestrator,
  reflectResearchSchema,
  reflectTaskSchema,
  type OrchestratorRoundSummary,
  type ReflectResearchResult,
} from '../lib/core/reflect-research.ts'

const globals = globalThis as typeof globalThis & { getLanguageModel?: () => MockLanguageModelV1 }
const originalModel = globals.getLanguageModel
afterEach(() => {
  globals.getLanguageModel = originalModel
})

const aiConfig = { provider: 'openai-compatible', model: 'mock' } as const
const seedTask = {
  nodeId: 'first-search',
  query: 'City rail launch announcement',
  researchGoal: 'Find the announced date',
}
const initialTurn = {
  query: 'Find the announced date',
  initialLearnings: ['The city council approved the rail project.'],
  plannedTasks: [
    { ...seedTask, searchPlan: { ...seedTask, sourcePreference: 'primary' as const } },
  ],
}
const roundSummary: OrchestratorRoundSummary = {
  round: 1,
  remainingRounds: 1,
  remainingSearches: 3,
  maxNextTasks: 2,
  anchorNodeId: 'root',
  validParentNodeIds: ['root', seedTask.nodeId, 'failed-search'],
  roundTasks: [
    {
      ...seedTask,
      parentNodeId: 'root',
      status: 'verified',
      learningCount: 1,
      followUpQuestions: ['Were there delays after the announcement?'],
    },
    {
      nodeId: 'other-search',
      parentNodeId: 'root',
      query: 'Local press launch coverage',
      researchGoal: 'Corroborate the timeline',
      status: 'no_evidence',
      learningCount: 0,
      followUpQuestions: [],
    },
    {
      nodeId: 'failed-search',
      parentNodeId: 'root',
      query: 'Historical rail archive',
      researchGoal: 'Check for schedule revisions',
      status: 'error',
      learningCount: 0,
      followUpQuestions: [],
      error: 'Search timed out',
    },
  ],
  newLearnings: [
    {
      sourceNodeId: seedTask.nodeId,
      url: 'https://city.example/launch',
      learning: 'The city announced a launch date in July.',
    },
  ],
  totalLearningsCount: 1,
}
const nextTask = {
  parentNodeId: seedTask.nodeId,
  query: 'City rail updated opening schedule',
  researchGoal: 'Verify if the announced date changed',
  sourcePreference: 'primary',
} as const
const continueResult: ReflectResearchResult = {
  decision: 'continue',
  gaps: ['Confirm the final timeline'],
  nextTasks: [nextTask],
}
const normalizedContinue = {
  ...continueResult,
  nextTasks: [{ ...nextTask, action: 'search' }],
}
const finishResult: ReflectResearchResult = {
  decision: 'finish',
  stopReason: 'The project records confirm the opening date.',
  gaps: [],
  nextTasks: [],
}

function textOutput(
  text: string,
  finishReason: 'stop' | 'length' = 'stop',
): LanguageModelV1StreamPart[] {
  return [
    { type: 'text-delta', textDelta: text },
    { type: 'finish', finishReason, usage: { promptTokens: 1, completionTokens: 1 } },
  ]
}

function mockModel(...outputs: LanguageModelV1StreamPart[][]) {
  const calls: LanguageModelV1CallOptions[] = []
  globals.getLanguageModel = () =>
    new MockLanguageModelV1({
      doStream: async (options) => {
        calls.push(options)
        const parts = outputs.shift()
        assert.ok(parts, 'Unexpected model call')
        return {
          rawCall: { rawPrompt: '', rawSettings: {} },
          stream: convertArrayToReadableStream(parts),
        }
      },
    })
  return calls
}

function promptTexts({ prompt }: LanguageModelV1CallOptions) {
  return prompt.map(({ content }) =>
    typeof content === 'string'
      ? content
      : content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
  )
}

function orchestrator(options: Partial<Parameters<typeof createResearchOrchestrator>[0]> = {}) {
  return createResearchOrchestrator({
    rootQuery: 'Establish what happened with the city rail launch',
    anchorNodeId: 'root',
    language: 'en',
    aiConfig,
    searchProvider: 'firecrawl',
    searchConstraints: { includeDomains: ['city.example'], startDate: '2025-01-01' },
    ...options,
  })
}

function secondRound(): OrchestratorRoundSummary {
  return {
    ...roundSummary,
    round: 2,
    remainingRounds: 0,
    remainingSearches: 1,
    maxNextTasks: 0,
    newLearnings: [],
    totalLearningsCount: 2,
  }
}

describe('research orchestrator', () => {
  it('seeds a prior plan and asks for complementary searches using round metadata and evidence', async () => {
    const calls = mockModel(textOutput(JSON.stringify(continueResult)))
    const reflector = orchestrator({ aiConfig: { ...aiConfig, maxOutputTokens: 2048 } })
    reflector.seedInitialTurn(initialTurn)
    const seed = reflector.getMessages()
    assert.deepEqual(
      seed.map(({ role }) => role),
      ['user', 'assistant'],
    )
    assert.match(String(seed[0]?.content), /Original user research goal: Establish what happened/)
    assert.match(String(seed[0]?.content), /Current research focus: Find the announced date/)
    assert.match(String(seed[0]?.content), /city council approved/)
    assert.match(String(seed[0]?.content), /Current provider: Firecrawl/)
    assert.match(String(seed[0]?.content), /"includeDomains":\["city.example"\]/)
    assert.match(String(seed[0]?.content), /"startDate":"2025-01-01"/)
    assert.match(String(seed[0]?.content), /Respond in English/)
    assert.deepEqual(JSON.parse(String(seed[1]?.content)), {
      anchorNodeId: 'root',
      plannedTasks: [{ ...seedTask, sourcePreference: 'primary' }],
    })

    const signal = new AbortController().signal
    const events = await Array.fromAsync(reflector.reflectAndPlan(roundSummary, { signal }))
    assert.deepEqual(events, [{ type: 'object', value: normalizedContinue }])
    assert.equal(calls[0]!.abortSignal, signal)
    assert.equal(calls[0]!.maxTokens, 2048)
    assert.equal(calls[0]!.mode.type, 'regular')
    assert.deepEqual(
      calls[0]!.prompt.map(({ role }) => role),
      ['system', 'user', 'assistant', 'user'],
    )
    const [system, , , roundPrompt] = promptTexts(calls[0]!)
    assert.match(system!, /evidence coverage.*contradictions/)
    assert.match(system!, /parentNodeId from validParentNodeIds/)
    assert.match(system!, /Finish early/)
    const { newLearnings, ...expectedRound } = roundSummary
    assert.deepEqual(JSON.parse(roundPrompt!.match(/Round summary: ([^\n]+)/)![1]!), expectedRound)
    assert.deepEqual(
      JSON.parse(roundPrompt!.match(/New learnings \(excerpts\): ([^\n]+)/)![1]!),
      newLearnings,
    )
    const schema = JSON.parse(roundPrompt!.match(/JSON matching this JSON schema: ([^\n]+)/)![1]!)
    assert.deepEqual(schema.properties.decision.enum, ['continue', 'finish'])
    assert.ok(schema.properties.nextTasks.items.required.includes('parentNodeId'))
    assert.deepEqual(reflector.getMessages().slice(0, 2), seed)
    assert.deepEqual(JSON.parse(String(reflector.getMessages().at(-1)?.content)), continueResult)
  })

  it('preserves the exact provider prompt prefix through Turn 3 and finishes with no next tasks', async () => {
    const calls = mockModel(
      textOutput(JSON.stringify(continueResult)),
      textOutput(JSON.stringify(finishResult)),
    )
    const reflector = orchestrator()
    reflector.seedInitialTurn(initialTurn)
    const seed = reflector.getMessages()
    await Array.fromAsync(reflector.reflectAndPlan(roundSummary))
    const afterTurn2 = reflector.getMessages()
    assert.equal(seed.length, 2)
    assert.equal(afterTurn2.length, 4)
    assert.deepEqual(afterTurn2.slice(0, 2), seed)

    assert.deepEqual(await Array.fromAsync(reflector.reflectAndPlan(secondRound())), [
      { type: 'object', value: finishResult },
    ])
    const afterTurn3 = reflector.getMessages()
    assert.equal(afterTurn3.length, 6)
    assert.deepEqual(afterTurn3.slice(0, 4), afterTurn2)
    assert.equal(afterTurn3.at(-1)?.content, JSON.stringify(finishResult))
    assert.deepEqual(calls[1]!.prompt.slice(0, calls[0]!.prompt.length), calls[0]!.prompt)
    assert.equal(promptTexts(calls[1]!).at(-2), afterTurn2.at(-1)?.content)
    assert.match(promptTexts(calls[1]!).at(-1)!, /"round":2,"remainingRounds":0/)
  })

  it('normalizes a fenced early stop without arrays and preserves the provider reply in history', async () => {
    const value = { decision: 'finish', stopReason: 'Evidence is sufficient' }
    const reply = '```json\n' + JSON.stringify(value) + '\n```'
    mockModel(textOutput(reply))
    const reflector = orchestrator()
    reflector.seedInitialTurn(initialTurn)

    assert.deepEqual(await Array.fromAsync(reflector.reflectAndPlan(roundSummary)), [
      { type: 'object', value: { ...value, gaps: [], nextTasks: [] } },
    ])
    assert.equal(reflector.getMessages().at(-1)?.content, reply)
  })

  it('budgets unread candidates and accepts only read URLs shown in the current turn', async () => {
    const url = 'https://city.example/project-record'
    const alreadyRead = 'https://city.example/old-record'
    const readTask = {
      action: 'read',
      parentNodeId: seedTask.nodeId,
      urls: [url, alreadyRead],
      researchGoal: 'Confirm the signed opening date',
    }
    const calls = mockModel(
      textOutput(
        JSON.stringify({
          decision: 'continue',
          nextTasks: [readTask, { ...readTask, urls: ['https://example.net/hallucinated'] }],
        }),
      ),
    )
    const config = { ...aiConfig, contextSize: 4000, maxOutputTokens: 512 }
    const reflector = orchestrator({ aiConfig: config, canRead: true })
    reflector.seedInitialTurn(initialTurn)
    const candidate = { url, sourceNodeId: seedTask.nodeId, title: 'Signed record', read: false }
    const summary = {
      ...roundSummary,
      canRead: true,
      remainingReads: 1,
      unreadSources: [
        { ...candidate, url: 'https://city.example/' + 'oversized-candidate-'.repeat(2000) },
        candidate,
        { ...candidate, url: alreadyRead, read: true },
      ],
    }
    assert.deepEqual(await Array.fromAsync(reflector.reflectAndPlan(summary)), [
      {
        type: 'object',
        value: {
          decision: 'continue',
          gaps: [],
          nextTasks: [{ ...readTask, urls: [url] }],
        },
      },
    ])
    const [system, ...messages] = promptTexts(calls[0]!)
    assert.match(system!, /Copy URLs only from the unread discovered sources list/)
    assert.deepEqual(
      JSON.parse(messages.at(-1)!.match(/Unread discovered sources: ([^\n]+)/)![1]!),
      [candidate],
    )
    assert.doesNotMatch(messages.at(-1)!, /oversized-candidate|old-record/)
    assert.ok(
      messages.reduce((total, content) => total + countTokens(content), 0) <=
        promptTokenBudget({
          contextSize: config.contextSize,
          maxOutputTokens: config.maxOutputTokens,
          system: system!,
        }),
    )
  })

  it('passes reasoning deltas through in order', async () => {
    mockModel([
      { type: 'reasoning', textDelta: 'Check initial evidence. ' },
      { type: 'reasoning', textDelta: 'One gap remains.' },
      ...textOutput(JSON.stringify(continueResult)),
    ])
    const reflector = orchestrator()
    reflector.seedInitialTurn(initialTurn)
    assert.deepEqual(await Array.fromAsync(reflector.reflectAndPlan(roundSummary)), [
      { type: 'reasoning', delta: 'Check initial evidence. ' },
      { type: 'reasoning', delta: 'One gap remains.' },
      { type: 'object', value: normalizedContinue },
    ])
  })

  it('yields a sanitized provider error and can retry from the same prefix', async (t) => {
    t.mock.method(console, 'error', () => {})
    const upstreamError = Object.assign(new Error('Incorrect API key provided: sk-test-key'), {
      url: 'https://gateway.example/chat/completions',
      statusCode: 401,
    })
    const calls = mockModel(
      [
        { type: 'text-delta', textDelta: JSON.stringify(continueResult) },
        { type: 'error', error: upstreamError },
      ],
      textOutput(JSON.stringify(finishResult)),
    )
    const reflector = orchestrator()
    reflector.seedInitialTurn(initialTurn)
    const seed = reflector.getMessages()

    const events = await Array.fromAsync(reflector.reflectAndPlan(roundSummary))
    assert.deepEqual(events.at(-1), {
      type: 'error',
      message: 'The AI provider rejected the request (HTTP 401).',
    })
    assert.deepEqual(reflector.getMessages(), seed)
    assert.deepEqual(await Array.fromAsync(reflector.reflectAndPlan(roundSummary)), [
      { type: 'object', value: finishResult },
    ])
    assert.deepEqual(calls[1]!.prompt, calls[0]!.prompt)
  })

  for (const [description, text, reason] of [
    ['a missing nextTasks array', '{"decision":"continue"}', 'stop'],
    [
      'an invalid parent ID',
      JSON.stringify({ ...continueResult, nextTasks: [{ ...nextTask, parentNodeId: ' ' }] }),
      'stop',
    ],
    ['repaired but incomplete JSON', '{"decision":"finish"', 'stop'],
    ['truncated output that looked valid', JSON.stringify(finishResult), 'length'],
    ['a non-object JSON value', 'null', 'stop'],
  ] as const) {
    it(`yields bad-end and leaves history untouched for ${description}`, async (t) => {
      t.mock.method(console, 'warn', () => {})
      mockModel(textOutput(text, reason))
      const reflector = orchestrator()
      reflector.seedInitialTurn(initialTurn)
      const seed = reflector.getMessages()

      const events = await Array.fromAsync(reflector.reflectAndPlan(roundSummary))
      assert.deepEqual(events.at(-1), { type: 'bad-end', rawText: text, finishReason: reason })
      assert.deepEqual(reflector.getMessages(), seed)
    })
  }

  it('preserves source references and the next turn when new learnings exceed the context budget', async () => {
    const config = { ...aiConfig, contextSize: 3600, maxOutputTokens: 512 }
    const calls = mockModel(
      textOutput(JSON.stringify(continueResult)),
      textOutput(JSON.stringify(finishResult)),
    )
    const reflector = orchestrator({ aiConfig: config })
    reflector.seedInitialTurn(initialTurn)
    const hugeLearning =
      'A revised rail opening date was announced. '.repeat(3000) + ' END OF LONG SOURCE'
    const summary = {
      ...roundSummary,
      newLearnings: [
        { ...roundSummary.newLearnings[0]!, learning: hugeLearning },
        {
          sourceNodeId: 'other-search',
          url: 'https://city.example/schedule',
          learning: 'Short corroboration.',
        },
      ],
      totalLearningsCount: 2,
    }
    await Array.fromAsync(reflector.reflectAndPlan(summary))
    await Array.fromAsync(reflector.reflectAndPlan(secondRound()))

    for (const call of calls) {
      const [system, ...messages] = promptTexts(call)
      const limit = promptTokenBudget({
        contextSize: config.contextSize,
        maxOutputTokens: config.maxOutputTokens,
        system: system!,
      })
      assert.ok(messages.reduce((total, content) => total + countTokens(content), 0) <= limit)
    }
    const content = promptTexts(calls[0]!).at(-1)!
    const excerpts = JSON.parse(content.match(/New learnings \(excerpts\): ([^\n]+)/)![1]!)
    assert.equal(excerpts.length, 2)
    assert.equal(excerpts[0].sourceNodeId, seedTask.nodeId)
    assert.equal(excerpts[0].url, 'https://city.example/launch')
    assert.match(excerpts[0].learning, /^A revised rail opening date/)
    assert.doesNotMatch(excerpts[0].learning, /END OF LONG SOURCE/)
    assert.deepEqual(excerpts[1], summary.newLearnings[1])
    assert.match(content, /"totalLearningsCount":2/)
    assert.match(content, /JSON matching this JSON schema/)
    assert.match(content, /Respond in English/)
    assert.deepEqual(calls[1]!.prompt.slice(0, calls[0]!.prompt.length), calls[0]!.prompt)
  })

  it('rejects an oversized fixed prompt before calling the model', async () => {
    const calls = mockModel()
    const reflector = orchestrator({
      aiConfig: { ...aiConfig, contextSize: 3000, maxOutputTokens: 512 },
    })
    reflector.seedInitialTurn(initialTurn)
    const seed = reflector.getMessages()
    await assert.rejects(
      Array.fromAsync(
        reflector.reflectAndPlan({ ...roundSummary, validParentNodeIds: ['parent '.repeat(5000)] }),
      ),
      /model context budget/,
    )
    assert.equal(calls.length, 0)
    assert.deepEqual(reflector.getMessages(), seed)
  })

  it('asks for search queries in the separate search language for both turns', async () => {
    const calls = mockModel(textOutput(JSON.stringify(finishResult)))
    const reflector = orchestrator({ language: 'zh', searchLanguage: 'en' })
    reflector.seedInitialTurn(initialTurn)
    await Array.fromAsync(reflector.reflectAndPlan(roundSummary))
    const [, seedPrompt, , reflectPrompt] = promptTexts(calls[0]!)

    for (const prompt of [seedPrompt!, reflectPrompt!]) {
      assert.match(prompt, /Respond in 中文/)
      assert.match(prompt, /Write each "query" field in English/)
      assert.match(prompt, /Keep "researchGoal", "gaps", and "stopReason" in the response language/)
    }
  })

  it('rejects cancellation before a call and between provisional output and commit', async () => {
    const calls = mockModel(textOutput(JSON.stringify(continueResult)))
    const reflector = orchestrator()
    reflector.seedInitialTurn(initialTurn)
    const seed = reflector.getMessages()
    const controller = new AbortController()
    await assert.rejects(
      Array.fromAsync(reflector.reflectAndPlan(roundSummary, { signal: AbortSignal.abort() })),
      { name: 'AbortError' },
    )
    assert.equal(calls.length, 0)

    const events = reflector.reflectAndPlan(roundSummary, { signal: controller.signal })
    assert.equal((await events.next()).value?.type, 'object')
    controller.abort()
    await assert.rejects(events.next(), { name: 'AbortError' })
    assert.deepEqual(reflector.getMessages(), seed)
  })

  it('keeps history private and rejects a concurrent reflection', async () => {
    const calls = mockModel(textOutput(JSON.stringify(finishResult)))
    const reflector = orchestrator()
    reflector.seedInitialTurn(initialTurn)
    const seed = reflector.getMessages()
    reflector.getMessages()[0]!.content = 'Changed externally'
    assert.deepEqual(reflector.getMessages(), seed)

    const events = reflector.reflectAndPlan(roundSummary)
    assert.equal((await events.next()).value?.type, 'object')
    await assert.rejects(Array.fromAsync(reflector.reflectAndPlan(roundSummary)), /in progress/)
    assert.equal(calls.length, 1)
    assert.equal((await events.next()).done, true)
    assert.deepEqual(reflector.getMessages().slice(0, 2), seed)
  })
})

it('extends search plan validation with a required, nonblank parent node ID', () => {
  assert.deepEqual(
    reflectTaskSchema.parse({ ...nextTask, parentNodeId: ' first-search ' }),
    nextTask,
  )
  assert.equal(reflectTaskSchema.safeParse({ ...nextTask, parentNodeId: undefined }).success, false)
  assert.equal(reflectTaskSchema.safeParse({ ...nextTask, query: ' ' }).success, false)
  assert.deepEqual(reflectResearchSchema.parse({ decision: 'finish' }), {
    decision: 'finish',
    gaps: [],
    nextTasks: [],
  })
})
