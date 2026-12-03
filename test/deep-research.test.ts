import assert from 'node:assert/strict'
import { afterEach, it } from 'node:test'
import { APICallError, type LanguageModelV1CallOptions, type LanguageModelV1StreamPart } from 'ai'
import { MockLanguageModelV1, convertArrayToReadableStream } from 'ai/test'
import { deepResearch, type ResearchStep } from '../lib/core/deep-research.ts'
import { computeDynamicReadBudget, createSourceReader } from '../lib/core/read-source.ts'
import type { WebSearchFunction } from '../lib/core/web-search.ts'

const globals = globalThis as typeof globalThis & { getLanguageModel?: () => MockLanguageModelV1 }
const originalModel = globals.getLanguageModel
afterEach(() => {
  globals.getLanguageModel = originalModel
})

const scheduleQuery = 'Rail schedule'
const fundingQuery = 'Rail funding'
const followUpQuery = 'Revised rail timetable'
const rootGoal = 'Verify the city rail opening date and funding'
const schedule = {
  url: 'https://city.example/schedule',
  content: 'The city published a preliminary schedule for the rail opening.',
}
const funding = {
  url: 'https://city.example/funding',
  content: 'The funding allocation for the rail project has been published.',
  sourceType: 'page' as const,
}
const timetable = {
  url: 'https://city.example/timetable',
  content: 'A revised timetable is available from the transport department.',
}
const pageQuote = 'The commissioning certificate confirms revenue service began on 17 July.'
const focusedFinding = 'The commissioning certificate verifies the actual opening date.'
const plannedRead = {
  action: 'read' as const,
  parentNodeId: '0-1',
  urls: [schedule.url],
  researchGoal: 'Find the commissioning certificate and actual revenue service date',
}
const plannedSearch = { parentNodeId: '0-0', query: followUpQuery, researchGoal: rootGoal }

function planning(...queries: string[]) {
  return { queries: queries.map((query) => ({ query, researchGoal: rootGoal })) }
}

function extraction({ url, content }: { url: string; content: string }, learning = content) {
  return {
    learnings: [{ url, learning, quote: content }],
    relevantUrls: [url],
    followUpQuestions: [],
  }
}

function finish(finishReason: 'tool-calls' | 'stop'): LanguageModelV1StreamPart {
  return { type: 'finish', finishReason, usage: { promptTokens: 1, completionTokens: 1 } }
}

function toolCall(toolName: string, toolCallId: string, args: object): LanguageModelV1StreamPart {
  return {
    type: 'tool-call',
    toolCallType: 'function',
    toolCallId,
    toolName,
    args: JSON.stringify(args),
  }
}

function mockModel(respond: (options: LanguageModelV1CallOptions) => unknown) {
  const calls: LanguageModelV1CallOptions[] = []
  globals.getLanguageModel = () =>
    new MockLanguageModelV1({
      async doStream(options) {
        calls.push(options)
        const result = respond(options)
        assert.ok(result, 'Unexpected model request')
        const parts: LanguageModelV1StreamPart[] = Array.isArray(result)
          ? result
          : [{ type: 'text-delta', textDelta: JSON.stringify(result) }, finish('stop')]
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: convertArrayToReadableStream(parts),
        }
      },
    })
  return calls
}

function lastPrompt({ prompt }: LanguageModelV1CallOptions) {
  const content = prompt.at(-1)?.content
  return typeof content === 'string'
    ? content
    : (content?.map((part) => (part.type === 'text' ? part.text : '')).join('') ?? '')
}

function searchFixture(readSource?: WebSearchFunction['readSource']) {
  const searches: string[] = []
  const webSearchFunction: WebSearchFunction = async (query) => {
    searches.push(query)
    if (query === scheduleQuery) return [schedule, timetable]
    if (query === fundingQuery) return [funding]
    if (query === followUpQuery) return [timetable]
    assert.fail(`Unexpected web search: ${query}`)
  }
  webSearchFunction.readSource = readSource
  return { searches, webSearchFunction }
}

async function run(options: Partial<Parameters<typeof deepResearch>[0]> = {}) {
  const steps: ResearchStep[] = []
  const { learnings } = await deepResearch({
    query: rootGoal,
    breadth: 2,
    maxDepth: 3,
    maxSearches: 5,
    currentDepth: 1,
    languageCode: 'en',
    aiConfig: {
      provider: 'openai-compatible',
      model: 'mock',
      contextSize: 9000,
      maxOutputTokens: 512,
    },
    ...searchFixture(),
    onProgress: (step) => steps.push(step),
    ...options,
  })
  assert.deepEqual(
    steps.filter(({ type }) => type === 'error'),
    [],
  )
  return { steps, learnings }
}

it('skips already-extracted content across goals and verifies new text from the same URL', async () => {
  // Evidence usually covers an excerpt of a document. Repeated full text should still be skipped.
  const fullSchedule = { ...schedule, content: `Project background. ${schedule.content}` }
  const scheduleAlias = { ...fullSchedule, url: 'https://CITY.example:443/schedule#opening' }
  const updatedSchedule = {
    ...scheduleAlias,
    content: 'The updated schedule advances the rail opening by one week.',
  }
  const repeatedQuery = 'Rail opening records'
  const searches: string[] = []
  const calls = mockModel((options) => {
    const prompt = lastPrompt(options)
    if (prompt.includes('"round":1')) {
      return {
        decision: 'continue',
        nextTasks: [{ ...plannedSearch, researchGoal: 'Find the revised opening date' }],
      }
    }
    if (prompt.includes('"round":2')) {
      return { decision: 'continue', nextTasks: [{ ...plannedSearch, query: repeatedQuery }] }
    }
    if (prompt.includes(`<query>${scheduleQuery}</query>`)) return extraction(schedule)
    if (prompt.includes(`<query>${followUpQuery}</query>`)) {
      assert.ok(!prompt.includes(schedule.content))
      assert.ok(prompt.includes(updatedSchedule.content))
      assert.match(prompt, /city\.example\/timetable/)
      return {
        learnings: [...extraction(updatedSchedule).learnings, ...extraction(timetable).learnings],
        relevantUrls: [updatedSchedule.url, timetable.url],
        followUpQuestions: [],
      }
    }
    assert.doesNotMatch(prompt, /<query>/)
    return planning(scheduleQuery)
  })
  const { learnings, steps } = await run({
    orchestratorMode: 'json',
    webSearchFunction: async (query) => {
      searches.push(query)
      if (query === scheduleQuery) return [fullSchedule, timetable]
      if (query === followUpQuery) return [scheduleAlias, updatedSchedule, timetable]
      assert.equal(query, repeatedQuery)
      return [scheduleAlias, updatedSchedule, timetable]
    },
  })

  assert.deepEqual(searches, [scheduleQuery, followUpQuery, repeatedQuery])
  assert.equal(calls.length, 5)
  assert.deepEqual(
    learnings.map(({ evidence }) => evidence?.excerpt),
    [schedule.content, updatedSchedule.content, timetable.content],
  )
  const searchCompletions = steps.filter(({ type }) => type === 'search_complete')
  assert.deepEqual(
    searchCompletions[1]?.results.map(({ url }) => url),
    [updatedSchedule.url, timetable.url],
  )
  const skipped = steps.find(({ type }) => type === 'no_evidence')
  assert.equal(skipped?.assessment.reason, 'already_extracted')
  assert.equal(skipped?.assessment.resultsCount, 2)
  assert.equal(skipped?.nodeId, searchCompletions[2]?.nodeId)
})

for (const fallback of [false, true]) {
  it(`executes a cross-branch read and search with ${fallback ? 'auto fallback to JSON' : 'native tool history'}`, async () => {
    const reflectionCalls: LanguageModelV1CallOptions[] = []
    const reads: string[] = []
    const page = {
      ...schedule,
      content: `${'Unrelated municipal archive entry about neighbourhood zoning.\n\n'.repeat(2000)}${pageQuote}`,
    }
    const { searches, webSearchFunction } = searchFixture(async (url) => {
      reads.push(url)
      return page
    })
    const calls = mockModel((options) => {
      const prompt = lastPrompt(options)
      if (prompt.includes('"round":1')) {
        reflectionCalls.push(options)
        assert.match(prompt, /"sourceNodeId":"0-0"/)
        assert.doesNotMatch(prompt.match(/Unread discovered sources: ([^\n]+)/)![1]!, /funding/)
        if (options.mode.type === 'regular' && options.mode.tools?.length) {
          assert.ok(options.mode.tools.some(({ name }) => name === 'read_sources'))
          assert.doesNotMatch(prompt, /JSON matching this JSON schema/)
          if (fallback) {
            throw new APICallError({
              statusCode: 400,
              message: 'Tools are not supported by this provider',
              url: 'https://provider.example/v1',
              requestBodyValues: {},
              isRetryable: false,
            })
          }
          const { action: _action, ...readArgs } = plannedRead
          return [
            toolCall('plan_search', 'search-1', plannedSearch),
            toolCall('read_sources', 'read-1', readArgs),
            finish('tool-calls'),
          ]
        }
        assert.match(prompt, /JSON matching this JSON schema/)
        return { decision: 'continue', nextTasks: [plannedRead, plannedSearch] }
      }
      if (prompt.includes('"round":2')) {
        reflectionCalls.push(options)
        assert.match(prompt, new RegExp(focusedFinding.replace(/\.$/, '')))
        assert.doesNotMatch(prompt.match(/Unread discovered sources: ([^\n]+)/)![1]!, /schedule/)
        if (fallback) return { decision: 'finish' }
        return [toolCall('finish_research', 'finish-1', {}), finish('tool-calls')]
      }
      if (prompt.includes('<query>')) {
        if (prompt.includes(plannedRead.researchGoal)) {
          assert.match(prompt, /source_type="page"/)
          assert.ok(prompt.includes(pageQuote))
          assert.ok(prompt.includes('[... source text omitted ...]'))
          return extraction({ ...schedule, content: pageQuote }, focusedFinding)
        }
        if (prompt.includes(`<query>${scheduleQuery}</query>`)) return extraction(schedule)
        if (prompt.includes(`<query>${fundingQuery}</query>`)) return extraction(funding)
        if (prompt.includes(`<query>${followUpQuery}</query>`)) return extraction(timetable)
      }
      return planning(scheduleQuery, fundingQuery)
    })

    const { steps, learnings } = await run({
      webSearchFunction,
      aiConfig: {
        provider: 'openai-compatible',
        model: 'gpt-5-mini',
        contextSize: 9000,
        maxOutputTokens: 512,
      },
    })
    assert.deepEqual(searches, [scheduleQuery, fundingQuery, followUpQuery])
    assert.deepEqual(reads, [schedule.url])
    // An explicit read may revisit a URL that already yielded verified snippet evidence.
    assert.ok(
      learnings.some(
        ({ url, evidence }) => url === schedule.url && evidence?.sourceType === 'search-result',
      ),
    )
    assert.ok(
      learnings.some(
        ({ learning, evidence }) =>
          learning === focusedFinding &&
          evidence?.excerpt === pageQuote &&
          evidence.sourceType === 'page',
      ),
    )
    const generated = steps.find(
      (step) => step.type === 'generating_query' && step.nodeId === '0-1-0',
    )
    assert.equal(generated?.type, 'generating_query')
    assert.equal(generated.parentNodeId, '0-1')
    assert.equal(generated.researchRound, 2)
    assert.deepEqual(
      [
        ...new Set(
          steps
            .filter((step) => 'nodeId' in step && step.nodeId === '0-1-0')
            .map(({ type }) => type),
        ),
      ],
      [
        'generating_query',
        'generated_query',
        'reading_source',
        'search_complete',
        'processing_search_result',
        'node_complete',
      ],
    )

    const finalReflection = reflectionCalls.at(-1)!
    assert.equal(finalReflection.mode.type, 'regular')
    if (fallback) {
      assert.equal(reflectionCalls.length, 3)
      assert.equal(finalReflection.mode.tools, undefined)
      assert.ok(finalReflection.prompt.every(({ role }) => role !== 'tool'))
      assert.deepEqual(
        finalReflection.prompt.slice(0, reflectionCalls[1]!.prompt.length),
        reflectionCalls[1]!.prompt,
      )
    } else {
      assert.equal(reflectionCalls.length, 2)
      const toolResults = finalReflection.prompt.find(({ role }) => role === 'tool')
      assert.deepEqual(
        toolResults?.content.map(({ toolCallId }) => toolCallId),
        ['search-1', 'read-1'],
      )
      assert.ok(finalReflection.mode.tools?.some(({ name }) => name === 'finish_research'))
    }
    assert.equal(calls.length, fallback ? 8 : 7)
  })
}

it('does not offer or schedule read actions when the reader is unavailable', async () => {
  const { webSearchFunction, searches } = searchFixture()
  const calls = mockModel((options) => {
    const prompt = lastPrompt(options)
    if (prompt.includes('"round":1')) {
      assert.match(prompt, /"canRead":false/)
      assert.doesNotMatch(prompt, /Unread discovered sources|const":"read"/)
      assert.doesNotMatch(String(options.prompt[0]?.content), /read_sources/)
      return { decision: 'continue', nextTasks: [plannedRead, plannedSearch] }
    }
    if (prompt.includes(`<query>${scheduleQuery}</query>`)) return extraction(schedule)
    if (prompt.includes(`<query>${followUpQuery}</query>`)) return extraction(timetable)
    return planning(scheduleQuery)
  })
  const { steps } = await run({ webSearchFunction, maxDepth: 2 })
  assert.equal(calls.length, 4)
  assert.deepEqual(searches, [scheduleQuery, followUpQuery])
  assert.ok(steps.every(({ type }) => type !== 'reading_source'))
})

it('caps plans by remaining reads, drops invented and already-read URLs, and ends an unreadable task without a web search', async () => {
  const { searches, webSearchFunction } = searchFixture()
  const reads: string[] = []
  const sourceReader = createSourceReader(
    async (url) => {
      reads.push(url)
      return undefined
    },
    undefined,
    { maxReads: 1 },
  )
  const calls = mockModel((options) => {
    const prompt = lastPrompt(options)
    if (prompt.includes('"round":1')) {
      assert.match(prompt, /"remainingReads":1/)
      return {
        decision: 'continue',
        nextTasks: [
          { ...plannedRead, urls: [funding.url, 'https://other.example/invented'] },
          { ...plannedRead, urls: [schedule.url, timetable.url] },
        ],
      }
    }
    if (prompt.includes('"round":2')) {
      assert.match(prompt, /"remainingReads":0/)
      assert.match(prompt, /"status":"no_evidence"/)
      assert.doesNotMatch(prompt, /Unread discovered sources|const":"read"/)
      return { decision: 'continue', nextTasks: [{ ...plannedRead, urls: [timetable.url] }] }
    }
    if (prompt.includes(`<query>${scheduleQuery}</query>`)) return extraction(schedule)
    if (prompt.includes(`<query>${fundingQuery}</query>`)) return extraction(funding)
    return planning(scheduleQuery, fundingQuery)
  })
  const { steps } = await run({ webSearchFunction, sourceReader })
  assert.equal(calls.length, 5)
  assert.equal(sourceReader.remainingReads(), 0)
  assert.deepEqual(reads, [schedule.url])
  assert.deepEqual(searches, [scheduleQuery, fundingQuery])
  assert.deepEqual(
    steps
      .filter(({ type }) => type === 'no_evidence')
      .map(({ nodeId, assessment }) => [nodeId, assessment.reason]),
    [['0-1-0', 'no_results']],
  )
})

it('offers fresh sources on the next round and does not reschedule a failed read', async () => {
  const reads: string[] = []
  const { webSearchFunction, searches } = searchFixture(async (url) => {
    reads.push(url)
    return undefined
  })
  mockModel((options) => {
    const prompt = lastPrompt(options)
    if (prompt.includes('"round":1')) {
      return { decision: 'continue', nextTasks: [plannedRead] }
    }
    if (prompt.includes('"round":2')) {
      const candidates = JSON.parse(prompt.match(/Unread discovered sources: ([^\n]+)/)![1]!)
      assert.deepEqual(
        candidates.map(({ url }: { url: string }) => url),
        [timetable.url],
      )
      return {
        decision: 'continue',
        nextTasks: [plannedRead, { ...plannedRead, urls: [timetable.url] }],
      }
    }
    if (prompt.includes(`<query>${scheduleQuery}</query>`)) return extraction(schedule)
    if (prompt.includes(`<query>${fundingQuery}</query>`)) return extraction(funding)
    return planning(scheduleQuery, fundingQuery)
  })
  const { steps } = await run({ webSearchFunction })
  assert.deepEqual(reads, [schedule.url, timetable.url])
  assert.deepEqual(searches, [scheduleQuery, fundingQuery])
  assert.deepEqual(
    steps.filter((step) => step.type === 'reading_source').map(({ nodeId }) => nodeId),
    ['0-1-0', '0-1-1'],
  )
})

it('scales the default reader budget with the run search cap', async () => {
  for (const maxSearches of [2, 5, 12]) {
    const { webSearchFunction } = searchFixture(async () => undefined)
    const calls = mockModel((options) => {
      const prompt = lastPrompt(options)
      if (prompt.includes('"round":1')) return { decision: 'finish' }
      if (prompt.includes(`<query>${scheduleQuery}</query>`)) return extraction(schedule)
      return planning(scheduleQuery)
    })
    await run({ webSearchFunction, breadth: 1, maxDepth: 2, maxSearches })
    const prompt = lastPrompt(calls[2]!)
    assert.equal(
      JSON.parse(prompt.match(/Round summary: ([^\n]+)/)![1]!).remainingReads,
      computeDynamicReadBudget(maxSearches),
    )
  }
})
