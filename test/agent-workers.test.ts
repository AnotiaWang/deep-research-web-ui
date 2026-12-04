import assert from 'node:assert/strict'
import { afterEach, it } from 'node:test'
import { computed } from 'vue'
import {
  MockLanguageModelV3,
  modelFinish,
  modelReasoning,
  modelStream,
  modelText,
} from './helpers/mock-language-model.ts'
import {
  runPatchReportWorker,
  runReadSourcesWorker,
  runSearchWorker,
  runWriteReportWorker,
  type AutoReadPool,
  type SearchWorkerInput,
  type WorkerDeps,
} from '~~/lib/agent/workers'
import type { WebSearchFunction } from '~~/lib/core/web-search'
import type { AgentToolProgressEvent } from '~~/shared/types/agent-thread'
import { getSearchFailureReason } from '~~/shared/utils/search-failure'
import {
  findReportBlocksForPatch,
  ReportRevisionValidationError,
} from '~~/shared/utils/report-revision'
import { normalizeReadableUrl } from '~~/shared/utils/source-url'
import { createWorkspaceAgentTransport } from '~/composables/useAgentTransport'
import { splitMarkdownBlocks } from '~/utils/markdown'

const globals = globalThis as typeof globalThis & { getLanguageModel?: () => MockLanguageModelV3 }
const originalModel = globals.getLanguageModel
afterEach(() => {
  globals.getLanguageModel = originalModel
})

const url = 'https://evidence.example.com/findings'
const snippet = 'The public report confirms twenty completed projects.'
const fullPage = 'The annual report confirms another five pilot projects.'
const excludedUrl = 'https://child.excluded.com/article'
const evidence = { url, learning: 'Twenty completed projects.', quote: snippet }
const learning = { url, learning: evidence.learning }
const input: SearchWorkerInput = {
  nodeId: '0-0',
  parentNodeId: '0',
  plan: { query: 'Original query', researchGoal: 'Check project results' },
  rootQuery: 'Project results',
  language: 'en',
  searchLanguage: 'zh',
  scopeConstraints: {
    searchConstraints: { startDate: '2025-01-01', includeDomains: ['example.com', 'excluded.com'] },
    excludeDomains: ['excluded.com'],
    scopeNotes: ['Focus on completed projects'],
    version: 1,
  },
  coveredSourceHashes: {},
  remainingReads: 2,
  attemptedReadUrls: [],
}
const deps: WorkerDeps = { aiConfig: { provider: 'openai-compatible', model: 'test' } }

function extraction(learnings: unknown[], extra: Record<string, unknown> = {}) {
  return { learnings, relevantUrls: [url], followUpQuestions: [], ...extra }
}

function mockModel(...outputs: (string | object)[]) {
  const prompts: string[] = []
  globals.getLanguageModel = () =>
    new MockLanguageModelV3({
      async doStream({ prompt }) {
        const output = outputs.shift()
        assert.notEqual(output, undefined, 'Unexpected extraction or report turn')
        prompts.push(JSON.stringify(prompt))
        return modelStream([
          ...modelReasoning('Consider evidence.'),
          ...modelText(typeof output === 'string' ? output : JSON.stringify(output)),
          modelFinish(),
        ])
      },
    })
  return prompts
}

async function collect(events: AsyncIterable<AgentToolProgressEvent>) {
  const collected: AgentToolProgressEvent[] = []
  for await (const event of events) collected.push(event)
  return collected
}

it('reports concrete search failures without surfacing upstream error details', async () => {
  for (const failure of [
    {
      name: 'timeout',
      error: new DOMException('upstream detail', 'TimeoutError'),
      message: /in time/,
    },
    {
      name: 'network',
      error: Object.assign(new Error('upstream detail'), { code: 'ERR_NETWORK' }),
      message: /network or proxy/,
    },
  ]) {
    const events = await collect(
      runSearchWorker(input, {
        ...deps,
        webSearchFunction: async () => {
          throw failure.error
        },
      }),
    )
    const failed = events.find(({ type }) => type === 'worker_error')
    const completed = events.find(({ type }) => type === 'worker_complete')
    assert.equal(failed?.searchFailureReason, failure.name)
    assert.match(failed!.message, failure.message)
    assert.doesNotMatch(failed!.message, /upstream detail/)
    assert.equal(completed?.outcome.error, failed?.message)
    assert.equal(completed?.outcome.searchFailureReason, failure.name)
  }
})

it('recognizes fetch network signatures and prioritizes specific causes', () => {
  for (const code of ['ERR_NETWORK', 'ENOTFOUND', 'ECONNREFUSED'])
    assert.equal(getSearchFailureReason(new Error('wrapper', { cause: { code } })), 'network')
  for (const message of [
    'Failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
  ])
    assert.equal(getSearchFailureReason(new TypeError(message)), 'network')
  assert.equal(
    getSearchFailureReason(
      new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
    ),
    'timeout',
  )
  assert.equal(getSearchFailureReason({ status: 429 }), 'rate_limit')
  assert.equal(getSearchFailureReason({ status: 401 }), 'authentication')
  assert.equal(getSearchFailureReason(new TypeError('Invalid URL')), undefined)
})

it('filters excluded domains and repairs invalid quotes once without internal query rewrites', async () => {
  const prompts = mockModel(
    extraction([{ ...evidence, quote: 'A paraphrase is not proof.' }]),
    extraction([evidence]),
  )
  const requests: Parameters<WebSearchFunction>[1][] = []
  const events = await collect(
    runSearchWorker(input, {
      ...deps,
      webSearchFunction: async (_query, options) => {
        requests.push(options)
        options?.onNotice?.(['time'])
        return [
          { url, content: snippet },
          { url: excludedUrl, content: 'Hidden content' },
        ]
      },
    }),
  )
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.startDate, '2025-01-01')
  assert.deepEqual(requests[0]?.includeDomains, ['example.com', 'excluded.com'])
  assert.equal(requests[0]?.lang, 'zh')
  assert.deepEqual(
    events.filter(({ type }) => type === 'searching').map(({ query }) => query),
    ['Original query'],
  )
  assert.deepEqual(
    events.filter(({ type }) => type === 'extracting_reasoning').map(({ passKind }) => passKind),
    ['initial', 'repair'],
  )
  const passes = events.filter(({ type }) => type === 'extracting').map(({ pass }) => pass)
  assert.deepEqual(passes[1], {
    kind: 'initial',
    findingsCount: 1,
    verifiedCount: 0,
    assessmentReason: 'unmatched_quotes',
  })
  assert.equal(passes[2]?.kind, 'repair')
  assert.deepEqual(
    events
      .filter(({ type }) => type === 'search_complete')
      .map(({ retrievedCount }) => retrievedCount),
    [1],
  )
  assert.equal(
    prompts.some((prompt) => prompt.includes(excludedUrl)),
    false,
  )
  assert.match(prompts[0]!, /Focus on completed projects/)
  const done = events.at(-1)
  assert.equal(done?.type, 'worker_complete')
  if (done?.type === 'worker_complete') {
    assert.equal(done.outcome.status, 'verified')
    assert.equal(done.outcome.learnings[0]?.evidence?.excerpt, snippet)
    assert.equal(done.outcome.discoveredSources.length, 1)
    assert.equal(done.outcome.extractedSourceHashes[url]?.length, 1)
    assert.deepEqual(done.outcome.tokenUsage, { inputTokens: 20, outputTokens: 2, totalTokens: 22 })
  }
})

it('cleans and ranks provider results before publishing them or assigning extraction source IDs', async () => {
  const foreignMirror = 'https://docs.example.com/ru/guide'
  const preferredUrl = 'https://docs.example.com/zh/guide?utm_source=search'
  const prompts = mockModel(
    extraction([{ ...evidence, url: preferredUrl }], { relevantUrls: [preferredUrl] }),
  )
  const events = await collect(
    runSearchWorker(input, {
      ...deps,
      webSearchFunction: async () => [
        { url: foreignMirror, content: 'A localized guide.' },
        { url: preferredUrl, content: snippet },
        { url: 'https://docs.example.com/zh/guide#summary', content: 'Duplicate text.' },
        { url: 'file:///unreadable', content: 'Invalid URL.' },
      ],
    }),
  )
  const completed = events.find(({ type }) => type === 'search_complete')!
  assert.equal(completed.retrievedCount, 2)
  assert.deepEqual(
    completed.results.map(({ url }) => url),
    [preferredUrl, foreignMirror],
  )
  assert.match(prompts[0]!, /source_id=\\"0\\"[^>]*\/zh\/guide/)
  assert.doesNotMatch(prompts[0]!, /Duplicate text|Invalid URL/)
  assert.equal(
    events.find(({ type }) => type === 'worker_complete')?.outcome.learnings[0]?.url,
    preferredUrl,
  )
})

it('hands query rewrites back to the lead agent instead of running a hidden second search', async () => {
  const prompts = mockModel(
    extraction([], {
      goalAnswered: 'none',
      primarySourceFound: false,
      rewriteQuery: 'Focused project query',
      followUpQuestions: ['Search in Chinese for official specs'],
    }),
  )
  const events = await collect(
    runSearchWorker(
      { ...input, plan: { ...input.plan, sourcePreference: 'primary' } },
      {
        ...deps,
        webSearchFunction: async () => [{ url, title: 'Third-party article', content: snippet }],
      },
    ),
  )
  assert.equal(events.filter(({ type }) => type === 'searching').length, 1)
  assert.equal(prompts.length, 1)
  const done = events.find(({ type }) => type === 'worker_complete')
  assert.equal(done?.outcome.status, 'no_evidence')
  assert.equal(done?.outcome.discoveredSources.length, 1)
  assert.deepEqual(done?.outcome.followUpQuestions, ['Search in Chinese for official specs'])
})

it('stops a stalled extraction pass on the soft pass deadline while preserving discovered sources', async () => {
  globals.getLanguageModel = () =>
    new MockLanguageModelV3({
      async doStream({ abortSignal }) {
        return {
          stream: new ReadableStream({
            start(controller) {
              abortSignal?.addEventListener(
                'abort',
                () => controller.error(abortSignal.reason ?? new Error('aborted')),
                { once: true },
              )
            },
          }),
        }
      },
    })
  const events = await collect(
    runSearchWorker(input, {
      ...deps,
      extractionPassTimeoutMs: 25,
      webSearchFunction: async () => [{ url, title: 'Discovered title', content: snippet }],
    }),
  )
  const failed = events.find(({ type }) => type === 'worker_error')
  const done = events.find(({ type }) => type === 'worker_complete')
  assert.equal(failed?.message, 'Evidence extraction timed out.')
  assert.equal(done?.outcome.status, 'error')
  assert.equal(done?.outcome.error, 'Evidence extraction timed out.')
  assert.deepEqual(
    done?.outcome.discoveredSources.map(({ url, title }) => ({ url, title })),
    [{ url, title: 'Discovered title' }],
  )
  assert.ok(done?.outcome.timings && (done.outcome.timings.extractMs ?? 0) > 0)
})

it('emits discovered sources and timings when the outer tool deadline fires during search extraction', async () => {
  mockModel(extraction([]))
  const controller = new AbortController()
  const timeout = new DOMException('Worker deadline exceeded.', 'TimeoutError')
  const events: AgentToolProgressEvent[] = []
  const worker = runSearchWorker(input, {
    ...deps,
    signal: controller.signal,
    webSearchFunction: async () => [{ url, title: 'Search result', content: snippet }],
  })
  await assert.rejects(async () => {
    for await (const event of worker) {
      events.push(event)
      if (event.type === 'extracting') controller.abort(timeout)
    }
  }, timeout)

  const done = events.at(-1)
  assert.equal(done?.type, 'worker_complete')
  assert.equal(done.outcome.status, 'error')
  assert.equal(done.outcome.error, 'The agent tool timed out.')
  assert.deepEqual(
    done.outcome.discoveredSources.map(({ url, title }) => ({ url, title })),
    [{ url, title: 'Search result' }],
  )
  assert.ok(done.outcome.timings && (done.outcome.timings.extractMs ?? 0) >= 0)
})

it('extracts only freshly read pages while retaining both passes and billable URLs', async () => {
  const otherUrl = 'https://example.com/other'
  const prompts = mockModel(
    extraction([evidence], {
      readRequests: [
        { sourceId: 0, question: 'Were there pilots?' },
        { sourceId: 1, question: 'Can we cross-check the pilots?' },
      ],
    }),
    extraction([{ url, learning: 'There were five pilots.', quote: fullPage }]),
  )
  const page = Promise.withResolvers<{ url: string; content: string }>()
  const events: AgentToolProgressEvent[] = []
  for await (const event of runSearchWorker(input, {
    ...deps,
    webSearchFunction: async () => [
      { url, content: snippet },
      { url: otherUrl, content: 'Another snippet was discovered.' },
    ],
    readSource: async (address) => (address === url ? page.promise : undefined),
  })) {
    events.push(event)
    if (event.type === 'read_target_complete' && event.target.status === 'failed')
      page.resolve({ url, content: fullPage })
  }
  assert.equal(prompts.length, 2)
  assert.match(prompts[0]!, new RegExp(snippet))
  assert.match(prompts[1]!, new RegExp(fullPage))
  assert.ok(!prompts[1]?.includes(snippet) && !prompts[1]?.includes(otherUrl))
  assert.match(prompts[1]!, /Were there pilots/)
  assert.match(prompts[1]!, /Previously extracted learnings.*Twenty completed projects/)
  assert.doesNotMatch(prompts[1]!, /Can we cross-check the pilots/)
  const reading = events.find(({ type }) => type === 'reading_source')
  assert.equal(reading?.passId, '1')
  assert.deepEqual(
    reading?.targets?.map(({ question, status }) => [question, status]),
    [
      ['Were there pilots?', 'reading'],
      ['Can we cross-check the pilots?', 'reading'],
    ],
  )
  assert.deepEqual(
    events
      .filter(({ type }) => type === 'read_target_complete')
      .map(({ target }) => [target.url, target.status]),
    [
      [otherUrl, 'failed'],
      [url, 'ok'],
    ],
  )
  assert.ok(
    events.some(
      (event) => event.type === 'extracting_reasoning' && event.passKind === 'after_read',
    ),
  )
  const done = events.find(({ type }) => type === 'worker_complete')!
  assert.deepEqual(done.outcome.readUrlsAttempted, [url, otherUrl])
  assert.equal(done.outcome.extractedSourceHashes[url]?.length, 2)
  assert.deepEqual(
    done.outcome.discoveredSources.map(({ url, sourceType }) => [url, sourceType]),
    [
      [url, 'page'],
      [otherUrl, undefined],
    ],
  )
  assert.deepEqual(
    done.outcome.learnings.map(({ evidence }) => evidence?.sourceType),
    ['search-result', 'page'],
  )
  assert.deepEqual(done.outcome.assessment, {
    resultsCount: 2,
    relevantCount: 1,
    findingsCount: 2,
    verifiedCount: 2,
    extractionRetried: false,
    reason: 'verified',
  })
  for (const elapsed of Object.values(done.outcome.timings!)) {
    assert.ok(Number.isFinite(elapsed) && elapsed > 0)
  }
})

it('repairs partial page anchors with only the read page’s context and registers verified outbound links', async () => {
  const otherUrl = 'https://example.com/unread'
  const officialLink = 'https://example.com/docs/pilots'
  const secondLink = 'https://example.com/docs/archive'
  const quote = 'The report confirms that 5% of projects were pilots.'
  const page = `${quote} See ${officialLink} and ${secondLink} and ${excludedUrl}.`
  const onPage = { url, learning: 'The report concerns pilot projects.', quote }
  const prompts = mockModel(
    extraction([evidence], {
      readRequests: [
        { sourceId: 0, question: 'How many pilots were there?' },
        { sourceId: 1, question: 'Unfunded question from another page.' },
      ],
      discoveredLinks: [{ url: officialLink }],
    }),
    extraction([onPage, { ...onPage, learning: '9% of projects were pilots.' }], {
      discoveredLinks: [
        { url: officialLink, title: 'Official docs' },
        { url: excludedUrl },
        { url: 'https://made-up.example.com/docs' },
      ],
    }),
    extraction(
      [
        onPage,
        { ...onPage, learning: '5% of projects were pilots.' },
        { ...onPage, learning: '13% of projects were pilots.' },
      ],
      { discoveredLinks: [{ url: officialLink }, { url: secondLink }] },
    ),
  )
  const events = await collect(
    runSearchWorker(
      { ...input, remainingReads: 1 },
      {
        ...deps,
        webSearchFunction: async () => [
          { url, content: snippet },
          { url: otherUrl, content: 'A different snippet.' },
        ],
        readSource: async (address) => ({ url: address, content: page }),
      },
    ),
  )
  for (const prompt of prompts.slice(1)) {
    assert.match(prompt, /How many pilots were there/)
    assert.match(prompt, /Previously extracted learnings.*Twenty completed projects/)
    assert.doesNotMatch(prompt, /Unfunded question|example.com\/unread/)
  }
  assert.equal(prompts.length, 3)
  assert.match(prompts[2]!, /Missing anchors.*draftIndex.*1.*missingAnchors.*9/)
  const outcome = events.find(({ type }) => type === 'worker_complete')!.outcome
  assert.deepEqual(outcome.readUrlsAttempted, [url])
  assert.deepEqual(outcome.discoveredLinks, [
    { url: officialLink, title: 'Official docs' },
    { url: secondLink },
  ])
  assert.deepEqual(outcome.assessment, {
    resultsCount: 2,
    relevantCount: 1,
    findingsCount: 6,
    verifiedCount: 3,
    extractionRetried: true,
    reason: 'verified',
  })
  assert.deepEqual(outcome.tokenUsage, { inputTokens: 30, outputTokens: 3, totalTokens: 33 })
})

it('shares the auto-read pool and skips a URL already reserved by a concurrent node', async () => {
  const variant = `${url}?utm_source=other`
  const secondUrl = 'https://example.com/second'
  mockModel(
    extraction([evidence], { readRequests: [{ sourceId: 0, question: 'Read first' }] }),
    extraction([{ ...evidence, url: variant }], {
      relevantUrls: [variant],
      readRequests: [
        { sourceId: 0, question: 'Duplicate read' },
        { sourceId: 1, question: 'Read second' },
      ],
    }),
  )
  let remainingReads = 2
  const inFlight = new Set<string>()
  const pool: AutoReadPool = {
    remainingReads: () => remainingReads,
    reserve(candidates) {
      const approved: string[] = []
      for (const candidate of candidates) {
        const normalized = normalizeReadableUrl(candidate)!
        if (!remainingReads || inFlight.has(normalized)) continue
        remainingReads--
        inFlight.add(normalized)
        approved.push(normalized)
      }
      return approved
    },
  }
  const firstReadStarted = Promise.withResolvers<void>()
  const finishFirstRead = Promise.withResolvers<undefined>()
  const reads: string[] = []
  const first = collect(
    runSearchWorker(
      { ...input, remainingReads: 0, autoReadPool: pool },
      {
        ...deps,
        webSearchFunction: async () => [{ url, content: snippet }],
        readSource: async (address) => {
          reads.push(address)
          firstReadStarted.resolve()
          return finishFirstRead.promise
        },
      },
    ),
  )
  await Promise.race([
    firstReadStarted.promise,
    first.then(() => assert.fail('First node completed without starting its read')),
  ])
  const second = await collect(
    runSearchWorker(
      { ...input, nodeId: '0-1', remainingReads: 0, autoReadPool: pool },
      {
        ...deps,
        webSearchFunction: async () => [
          { url: variant, content: snippet },
          { url: secondUrl, content: 'Another candidate.' },
        ],
        readSource: async (address) => {
          reads.push(address)
          return undefined
        },
      },
    ),
  )
  finishFirstRead.resolve(undefined)
  assert.deepEqual(
    (await first).find(({ type }) => type === 'worker_complete')?.outcome.readUrlsAttempted,
    [url],
  )
  assert.deepEqual(reads, [url, secondUrl])
  assert.equal(pool.remainingReads(), 0)
  assert.deepEqual(second.find(({ type }) => type === 'reading_source')?.urls, [secondUrl])
  assert.deepEqual(
    second.find(({ type }) => type === 'worker_complete')?.outcome.readUrlsAttempted,
    [secondUrl],
  )
})

it('leaves provider language unset when only the worker response language is given', async () => {
  const prompts = mockModel(extraction([{ ...evidence, learning: '已完成二十个项目。' }]))
  const events = await collect(
    runSearchWorker(
      { ...input, language: 'zh', searchLanguage: undefined },
      {
        ...deps,
        webSearchFunction: async (_query, options) => {
          assert.ok(!Object.hasOwn(options, 'lang'))
          return [{ url, content: snippet }]
        },
      },
    ),
  )
  assert.match(prompts[0]!, /Respond in 中文/)
  const done = events.find(({ type }) => type === 'worker_complete')
  assert.equal(done?.outcome.learnings[0]?.learning, '已完成二十个项目。')
  assert.equal(done?.outcome.learnings[0]?.evidence?.excerpt, snippet)
})

it('emits verified evidence before propagating an interruption during internal reading', async () => {
  mockModel(extraction([evidence], { readRequests: [{ sourceId: 0, question: 'Check pilots' }] }))
  const controller = new AbortController()
  const events: AgentToolProgressEvent[] = []
  await assert.rejects(
    async () => {
      for await (const event of runSearchWorker(input, {
        ...deps,
        signal: controller.signal,
        webSearchFunction: async () => [{ url, content: snippet }],
        readSource: async () => {
          controller.abort()
          return undefined
        },
      }))
        events.push(event)
    },
    { name: 'AbortError' },
  )
  const done = events.find(({ type }) => type === 'worker_complete')
  assert.equal(done?.outcome.status, 'verified')
  assert.equal(done?.outcome.learnings[0]?.evidence?.excerpt, snippet)
  assert.deepEqual(done?.outcome.readUrlsAttempted, [url])
})

it('emits an error outcome with the completed read when extraction times out without findings', async () => {
  mockModel(extraction([]))
  const controller = new AbortController()
  const timeout = new DOMException('Worker deadline exceeded.', 'TimeoutError')
  const events: AgentToolProgressEvent[] = []
  const { plan: _plan, ...common } = input
  const worker = runReadSourcesWorker(
    { ...common, researchGoal: 'How many pilot projects?', urls: [url] },
    { ...deps, signal: controller.signal, readSource: async () => ({ url, content: fullPage }) },
  )
  await assert.rejects(async () => {
    for await (const event of worker) {
      events.push(event)
      if (event.type === 'extracting') controller.abort(timeout)
    }
  }, timeout)

  assert.equal(events.find(({ type }) => type === 'read_target_complete')?.target.status, 'ok')
  const done = events.at(-1)
  assert.equal(done?.type, 'worker_complete')
  assert.equal(done.outcome.status, 'error')
  assert.equal(done.outcome.error, 'The agent tool timed out.')
  assert.deepEqual(done.outcome.learnings, [])
  assert.deepEqual(done.outcome.readUrlsAttempted, [url])
  assert.ok(done.outcome.timings?.readMs && done.outcome.timings.readMs > 0)
  assert.ok(done.outcome.timings?.extractMs && done.outcome.timings.extractMs > 0)
})

it('forwards the terminal evidence frame before the client tool deadline rejects', async (t) => {
  mockModel(extraction([]))
  const toolTimeoutMs = 1_000
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(globalThis, 'fetch', async (_endpoint, request: RequestInit) => {
    assert.deepEqual(JSON.parse(String(request.body)), { urls: [url] })
    return Response.json({ results: [{ url, content: fullPage }] })
  })
  const config = { config: { ai: deps.aiConfig, webSearch: { provider: 'keenable' } } }
  for (const [key, value] of Object.entries({ computed, useConfigStore: () => config })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const transport = createWorkspaceAgentTransport(
    { public: { agentToolTimeoutMs: toolTimeoutMs } } as ReturnType<typeof useRuntimeConfig>,
    config as ReturnType<typeof useConfigStore>,
    { nuxt: { runWithContext: (run: () => unknown) => run() } as ReturnType<typeof useNuxtApp> },
  )
  const { plan: _plan, ...common } = input
  const events: AgentToolProgressEvent[] = []
  await assert.rejects(
    async () => {
      for await (const event of transport.runTool({
        toolName: 'read_sources',
        input: { ...common, researchGoal: 'How many pilot projects?', urls: [url] },
      })) {
        events.push(event)
        if (event.type === 'extracting') t.mock.timers.tick(toolTimeoutMs)
      }
    },
    { name: 'TimeoutError' },
  )

  const done = events.at(-1)
  assert.equal(done?.type, 'worker_complete')
  assert.equal(done.outcome.status, 'error')
  assert.equal(done.outcome.error, 'The agent tool timed out.')
  assert.deepEqual(done.outcome.readUrlsAttempted, [url])
  assert.ok(done.outcome.timings)
})

it('focuses direct reads, skips failed pages, and excludes redirects to out-of-scope domains', async () => {
  const prompts = mockModel(
    extraction([{ url, learning: 'Five pilot projects.', quote: fullPage }]),
  )
  const { plan: _plan, ...common } = input
  const read = { ...common, researchGoal: 'How many pilot projects?', urls: [url] }
  const success = await collect(
    runReadSourcesWorker(read, { ...deps, readSource: async () => ({ url, content: fullPage }) }),
  )
  assert.match(prompts[0]!, /How many pilot projects/)
  assert.equal(success.find(({ type }) => type === 'worker_complete')?.outcome.status, 'verified')
  for (const readSource of [
    async () => undefined,
    async () => ({ url, finalUrl: excludedUrl, content: fullPage }),
  ]) {
    const failed = await collect(runReadSourcesWorker(read, { ...deps, readSource }))
    assert.equal(
      failed.find(({ type }) => type === 'read_target_complete')?.target.status,
      'failed',
    )
    assert.equal(
      failed.find(({ type }) => type === 'worker_complete')?.outcome.status,
      'no_evidence',
    )
  }
  assert.equal(prompts.length, 1)
})

it('streams reports, keeps valid citation indices, and applies only validated report patches', async () => {
  const markdown = '# Summary\n\nOriginal [1].\n\n## Findings\n\nResult [1].'
  const [heading, block] = findReportBlocksForPatch(markdown, { headingQueries: ['Findings'] })
  const patch = (body: string) => ({
    patches: [
      { id: heading!.id, markdown: heading!.markdown },
      { id: block!.id, markdown: body },
    ],
  })
  const prompts = mockModel(
    `${markdown} Extra invalid number [99].\n\n## Sources\n\nSource links.`,
    patch('Revised [1].'),
    { patches: [{ id: block!.id, markdown: 'Invalid [2].' }] },
  )
  const root = {
    rootQuery: 'Project results',
    learnings: [learning, { ...learning, learning: 'Unused learning.' }],
    language: 'en',
  }
  const written = await collect(
    runWriteReportWorker(
      { ...root, title: 'Summary', focusInstruction: 'Make it concise.', sections: ['Findings'] },
      deps,
    ),
  )
  assert.ok(written.some(({ type }) => type === 'report_delta'))
  assert.match(prompts[0]!, /Make it concise/)
  assert.match(prompts[0]!, /Requested title: Summary/)
  const report = written.find(({ type }) => type === 'report_complete')!.outcome
  assert.deepEqual(report.citedIndices, [1])
  assert.equal(report.citationCount, 2)
  assert.equal(report.citedCount, 1)
  assert.equal(report.learningPoolCount, 2)
  assert.deepEqual(report.tokenUsage, { inputTokens: 10, outputTokens: 1, totalTokens: 11 })
  assert.deepEqual(report.headings, ['Summary', 'Findings'])
  assert.doesNotMatch(report.markdown, /Sources/)
  const patchInput = {
    ...root,
    currentReport: markdown,
    currentCitationCount: 1,
    instruction: 'Make the finding clearer.',
    targetHeadings: ['Findings'],
  }
  const patched = await collect(runPatchReportWorker(patchInput, deps))
  const result = patched.find(({ type }) => type === 'report_complete')!.outcome
  assert.equal(result.markdown, markdown.replace('Result [1].', 'Revised [1].'))
  assert.equal(result.kind, 'patch_report')
  assert.equal(result.citationCount, 2)
  assert.equal(result.citedCount, 1)
  assert.equal(result.learningPoolCount, 2)
  if (result.kind === 'patch_report') assert.deepEqual(result.changedBlockIds, [3])
  const invalid = await collect(runPatchReportWorker(patchInput, deps))
  assert.match(invalid.find(({ type }) => type === 'worker_error')!.message, /exactly once/)
  assert.equal(prompts.length, 3)
  assert.equal(
    invalid.some(({ type }) => type === 'report_complete'),
    false,
  )
  const missing = await collect(
    runPatchReportWorker({ ...patchInput, targetHeadings: ['Missing'] }, deps),
  )
  assert.match(
    missing.find(({ type }) => type === 'worker_error')!.message,
    /Available headings: Summary, Findings/,
  )
})

it('repairs only failed report blocks, preserving first-pass edits and the selected document intro', async () => {
  const markdown = '# Report\n\nOriginal lead.\n\n## Findings\n\nOriginal finding [1].'
  const targets = { headingQueries: ['Findings'], includeDocumentIntro: true }
  const [title, intro, heading, finding] = findReportBlocksForPatch(markdown, targets)
  const prompts = mockModel(
    {
      patches: [
        { id: title!.id, markdown: title!.markdown },
        { id: intro!.id, markdown: 'Updated lead.' },
        { id: heading!.id, markdown: heading!.markdown },
        { id: finding!.id, markdown: 'Invalid finding [99].' },
      ],
    },
    { patches: [{ id: finding!.id, markdown: 'Updated finding [1].' }] },
  )
  const events = await collect(
    runPatchReportWorker(
      {
        rootQuery: 'Project results',
        currentReport: markdown,
        currentCitationCount: 1,
        learnings: [learning],
        language: 'en',
        instruction: 'Update the report.',
        targetHeadings: targets.headingQueries,
        includeDocumentIntro: targets.includeDocumentIntro,
      },
      deps,
    ),
  )
  assert.equal(prompts.length, 2)
  assert.match(prompts[0]!, /Original lead/)
  assert.match(prompts[1]!, /out_of_range_citation.*99/)
  assert.match(prompts[1]!, /Original finding/)
  assert.doesNotMatch(prompts[1]!, /Original lead|Updated lead/)
  assert.equal(events.filter(({ type }) => type === 'report_complete').length, 1)
  assert.equal(
    events.some(({ type }) => type === 'report_delta'),
    false,
  )
  const report = events.find(({ type }) => type === 'report_complete')!.outcome
  assert.equal(report.markdown, '# Report\n\nUpdated lead.\n\n## Findings\n\nUpdated finding [1].')
  assert.deepEqual(report.tokenUsage, { inputTokens: 20, outputTokens: 2, totalTokens: 22 })
})

it('throws the second patch validation error with block diagnostics and publishes no partial report', async () => {
  const markdown = '# Report\n\nOne finding [1].'
  const [block] = findReportBlocksForPatch(markdown, { citationNumbers: [1] })
  const prompts = mockModel(
    { patches: [{ id: block!.id, markdown: 'Invalid first [98].' }] },
    { patches: [{ id: block!.id, markdown: 'Still invalid [99].' }] },
  )
  const events: AgentToolProgressEvent[] = []
  await assert.rejects(
    async () => {
      for await (const event of runPatchReportWorker(
        {
          rootQuery: 'Project results',
          currentReport: markdown,
          currentCitationCount: 1,
          learnings: [learning],
          language: 'en',
          instruction: 'Update the finding.',
          targetCitations: [1],
        },
        deps,
      ))
        events.push(event)
    },
    (error: unknown) => {
      assert.ok(error instanceof ReportRevisionValidationError)
      assert.deepEqual(error.failedBlocks, [
        {
          blockId: block!.id,
          rejectedMarkdown: 'Still invalid [99].',
          issues: [
            {
              reason: 'out_of_range_citation',
              invalidCitationNumbers: ['99'],
              excerpt: 'Still invalid [99].',
            },
          ],
        },
      ])
      return true
    },
  )
  assert.equal(prompts.length, 2)
  assert.equal(
    events.some(({ type }) => type === 'report_complete' || type === 'report_delta'),
    false,
  )
})

it('omits usage when the SDK supplies no real token counts', async () => {
  globals.getLanguageModel = () =>
    new MockLanguageModelV3({
      async doStream() {
        const finish = modelFinish()
        assert.equal(finish.type, 'finish')
        finish.usage.inputTokens = {
          total: undefined,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        }
        finish.usage.outputTokens = { total: undefined, text: undefined, reasoning: undefined }
        return modelStream([...modelText('# Report\n\nA finding [1].'), finish])
      },
    })
  const events = await collect(
    runWriteReportWorker(
      { rootQuery: 'Project results', learnings: [learning], language: 'en' },
      deps,
    ),
  )
  const report = events.find(({ type }) => type === 'report_complete')!.outcome
  assert.equal(Object.hasOwn(report, 'tokenUsage'), false)
})

it('persists the generated H1 when a requested report title needs translation', async () => {
  const prompts = mockModel('# 项目总结\n\n## 结论\n\n项目结果 [1]。')
  const written = await collect(
    runWriteReportWorker(
      {
        rootQuery: '请总结项目结果',
        title: 'Project summary',
        sections: ['Findings'],
        learnings: [learning],
        language: 'zh',
      },
      deps,
    ),
  )
  assert.match(prompts[0]!, /Requested title: Project summary/)
  assert.match(prompts[0]!, /Respond in 中文/)
  const report = written.find(({ type }) => type === 'report_complete')?.outcome
  assert.equal(report?.kind, 'write_report')
  assert.ok(report?.kind === 'write_report')
  assert.equal(report.title, '项目总结')
  assert.match(report.markdown, /^# 项目总结/)
})

it('highlights the final Markdown block indices when replacements change the block count', async () => {
  const currentReport = [
    '# Report',
    '',
    '[reference]: https://example.com',
    '',
    'Repeated text.',
    '',
    'First target [1].',
    '',
    'Keep this block.',
    '',
    'Second target [1].',
  ].join('\r\n')
  const [first, second] = findReportBlocksForPatch(currentReport, { citationNumbers: [1] })
  mockModel({
    patches: [
      { id: second!.id, markdown: 'Revised second [1].' },
      { id: first!.id, markdown: 'Updated first [1].\n\n- Added [1].\n- More detail.' },
    ],
  })
  const events = await collect(
    runPatchReportWorker(
      {
        rootQuery: 'Verify findings',
        language: 'en',
        learnings: [learning],
        currentReport,
        currentCitationCount: 1,
        targetCitations: [1],
        instruction: 'Improve both findings.',
      },
      deps,
    ),
  )
  const result = events.find(({ type }) => type === 'report_complete')?.outcome
  assert.equal(result?.kind, 'patch_report')
  assert.ok(result?.kind === 'patch_report')
  assert.deepEqual(result.changedBlockIds, [2, 3, 5])
  assert.deepEqual(
    splitMarkdownBlocks(result.markdown)
      .filter(({ id }) => result.changedBlockIds.includes(id))
      .map(({ markdown }) => markdown.trim()),
    ['Updated first [1].', '- Added [1].\n- More detail.', 'Revised second [1].'],
  )
})
