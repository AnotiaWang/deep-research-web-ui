import assert from 'node:assert/strict'
import { afterEach, it } from 'node:test'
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
  type SearchWorkerInput,
  type WorkerDeps,
} from '~~/lib/agent/workers'
import type { WebSearchFunction } from '~~/lib/core/web-search'
import type { AgentToolProgressEvent } from '~~/shared/types/agent-thread'
import { getSearchFailureReason } from '~~/shared/utils/search-failure'
import { findReportBlocksForPatch } from '~~/shared/utils/report-revision'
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

it('filters excluded domains, repairs invalid quotes once, and freezes filters across a query rewrite', async () => {
  const prompts = mockModel(
    extraction([{ ...evidence, quote: 'A paraphrase is not proof.' }]),
    extraction([{ ...evidence, url: excludedUrl }], { rewriteQuery: 'Focused project query' }),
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
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.equal(request?.startDate, '2025-01-01')
    assert.deepEqual(request?.includeDomains, ['example.com', 'excluded.com'])
    assert.equal(request?.lang, 'zh')
  }
  assert.deepEqual(
    events.filter(({ type }) => type === 'searching').map(({ query }) => query),
    ['Original query', 'Focused project query'],
  )
  assert.deepEqual(
    events.filter(({ type }) => type === 'extracting_reasoning').map(({ passKind }) => passKind),
    ['initial', 'repair', 'rewrite'],
  )
  const passes = events.filter(({ type }) => type === 'extracting').map(({ pass }) => pass)
  assert.deepEqual(passes[1], {
    kind: 'initial',
    findingsCount: 1,
    verifiedCount: 0,
    assessmentReason: 'unmatched_quotes',
  })
  assert.equal(passes[2]?.kind, 'repair')
  assert.equal(passes[4]?.rewriteQuery, 'Focused project query')
  assert.deepEqual(
    events
      .filter(({ type }) => type === 'search_complete')
      .map(({ retrievedCount }) => retrievedCount),
    [1, 1],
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
  }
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
  const [block] = findReportBlocksForPatch(markdown, { headingQueries: ['Findings'] })
  const prompts = mockModel(
    `${markdown} Extra invalid number [99].\n\n## Sources\n\nSource links.`,
    { patches: [{ id: block!.id, markdown: 'Revised [1].' }] },
    { patches: [{ id: block!.id, markdown: 'Invalid [2].' }] },
  )
  const root = { rootQuery: 'Project results', learnings: [learning], language: 'en' }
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
  if (result.kind === 'patch_report') assert.deepEqual(result.changedBlockIds, [3])
  const invalid = await collect(runPatchReportWorker(patchInput, deps))
  assert.match(invalid.find(({ type }) => type === 'worker_error')!.message, /invalid citations/)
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
