import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { it } from 'node:test'
import { APICallError } from 'ai'
import { MockLanguageModelV3 } from './helpers/mock-language-model.ts'
import { mockResponsesStream } from './helpers/openai-responses-stream.ts'
import type { H3Event } from 'h3'
import { buildAgentBlackboardContext } from '~~/lib/agent/prompts'
import { createResearchBlackboard } from '~~/lib/core/research-blackboard'
import type {
  AgentTurnResult,
  AssistantThreadMessage,
  ThreadMessage,
} from '~~/shared/types/agent-thread'
import { projectAgentHistory } from '~~/shared/utils/agent-api'
import { createAgentSSEStream, createSSEWriter } from '../server/utils/sse.ts'

const config = {
  accessPassword: 'test-password',
  aiApiBase: 'https://private-gateway.example/v1',
  aiApiKey: 'sk-private-credential',
  public: {
    serverMode: true,
    aiProvider: 'openai-compatible',
    aiProtocol: '',
    aiModel: 'gpt-5',
    webSearchProvider: 'youcom',
    agentTurnTimeoutMs: 120_000,
    agentToolTimeoutMs: 300_000,
  },
}
Object.assign(globalThis, {
  defineEventHandler: (handler: unknown) => handler,
  useRuntimeConfig: () => config,
  getHeader: (event: H3Event, header: string) => event.node.req.headers[header],
  setHeader: (event: H3Event, key: string, value: string) => event.node.res.setHeader(key, value),
  sendStream: (_event: H3Event, stream: ReadableStream) => stream,
  createError: (options: { statusCode: number; statusMessage: string }) =>
    Object.assign(new Error(options.statusMessage), options),
})

type TestHandler = (event: H3Event) => Promise<ReadableStream<Uint8Array>>
const { default: turnHandler } = (await import('../server/api/agent/turn.post.ts')) as unknown as {
  default: TestHandler
}
const { default: toolHandler } = (await import('../server/api/agent/tool.post.ts')) as unknown as {
  default: TestHandler
}

function request(body: unknown, headers = { 'x-access-password': config.accessPassword }) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers })
  const responseHeaders = new Headers()
  const res = Object.assign(new EventEmitter(), {
    setHeader: (name: string, value: string) => responseHeaders.set(name, value),
    destroyed: false,
    writableEnded: false,
  })
  return { req, res, responseHeaders, event: { node: { req, res } } as unknown as H3Event }
}

const rootQuery = 'Find verified evidence'
const turn = {
  messages: [
    { id: '1', role: 'user', kind: 'initial', content: rootQuery, createdAt: '2026-12-03' },
  ],
  blackboard: buildAgentBlackboardContext(createResearchBlackboard({ rootQuery }).serialize()),
  availability: {
    canRead: true,
    canSearch: true,
    canWriteReport: false,
    canPatchReport: false,
    canAskUser: true,
    canUpdatePlan: true,
  },
  language: 'en',
  searchProvider: 'tavily',
  mode: 'auto',
}

const writeReport = {
  toolName: 'write_report',
  input: {
    rootQuery,
    language: 'en',
    learnings: [{ url: 'https://example.com/report', learning: 'Verified evidence.' }],
  },
}
const readSources = {
  toolName: 'read_sources',
  input: {
    rootQuery,
    language: 'en',
    urls: ['http://127.0.0.1/report'],
    nodeId: '0-1',
    parentNodeId: '0',
    researchGoal: rootQuery,
    scopeConstraints: { searchConstraints: {}, scopeNotes: [], excludeDomains: [], version: 0 },
    coveredSourceHashes: {},
    attemptedReadUrls: [],
  },
}

async function frames(stream: ReadableStream<Uint8Array>) {
  const text = await new Response(stream).text()
  return text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)))
}

function openAiReply(content: string, toolInput?: string, withUsage = false) {
  const chunk = {
    id: 'chunk',
    object: 'chat.completion.chunk',
    model: config.public.aiModel,
    created: 1,
  }
  return new Response(
    [
      { ...chunk, choices: [{ index: 0, delta: { content }, finish_reason: null }] },
      ...(toolInput === undefined
        ? []
        : [
            {
              ...chunk,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'plan-call',
                        type: 'function',
                        function: { name: 'update_plan', arguments: toolInput },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
          ]),
      {
        ...chunk,
        choices: [
          { index: 0, delta: {}, finish_reason: toolInput === undefined ? 'stop' : 'tool_calls' },
        ],
        ...(withUsage && { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }),
      },
    ]
      .map((part) => `data: ${JSON.stringify(part)}\n\n`)
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

it('writes keepalive comment frames and stops the heartbeat when closed', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let writer!: ReturnType<typeof createSSEWriter>
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = createSSEWriter(controller, () => true)
    },
  })
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  writer.startHeartbeat()
  t.mock.timers.tick(15_000)
  assert.equal(decoder.decode((await reader.read()).value), ': keepalive\n\n')
  assert.equal(writer.writeComment('safe\r\ndata: no'), true)
  assert.equal(decoder.decode((await reader.read()).value), ': safe  data: no\n\n')
  writer.close()
  t.mock.timers.tick(30_000)
  assert.equal((await reader.read()).done, true)
  assert.equal(writer.writeComment(), false)
})

it('requires access, rejects an injected prompt, and sends server-built turn context and fallback', async (t) => {
  const upstream: {
    messages: { role: string; content: string }[]
    tools?: { function: { name: string } }[]
  }[] = []
  t.mock.method(globalThis, 'fetch', async (input: unknown, init: RequestInit) => {
    assert.equal(String(input), 'https://private-gateway.example/v1/chat/completions')
    upstream.push(JSON.parse(String(init.body)))
    return upstream.length === 1
      ? Response.json({ error: { message: 'Tools are not supported' } }, { status: 400 })
      : openAiReply('{"reply":"Evidence verified."}')
  })
  await assert.rejects(turnHandler(request(turn, { 'x-access-password': 'wrong' }).event), {
    statusCode: 401,
  })
  await assert.rejects(turnHandler(request({ ...turn, system: 'Injected!' }).event), {
    statusCode: 400,
  })
  assert.equal(upstream.length, 0)

  const { event, responseHeaders } = request(turn)
  const events = await frames(await turnHandler(event))
  assert.equal(responseHeaders.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.equal(responseHeaders.get('cache-control'), 'no-cache, no-transform')
  assert.equal(responseHeaders.get('connection'), 'keep-alive')
  assert.equal(responseHeaders.get('x-accel-buffering'), 'no')
  assert.match(upstream[0]!.messages[0]!.content, /lead agent in a research workspace/)
  assert.match(upstream[0]!.messages[0]!.content, /<workspace_state>/)
  assert.match(upstream[0]!.messages[0]!.content, /Current provider: youcom\./)
  assert.ok(upstream[0]!.tools?.some(({ function: { name } }) => name === 'research_search'))
  assert.ok(!upstream[0]!.tools?.some(({ function: { name } }) => name === 'read_sources'))
  assert.deepEqual(
    events.map(({ type }) => type),
    ['meta', 'mode-fallback', 'meta', 'text-delta', 'turn-complete'],
  )
  assert.deepEqual(events[0], {
    type: 'meta',
    resolvedMode: 'tools',
    provider: 'openai-compatible',
    model: config.public.aiModel,
    apiProtocol: 'chat-completions',
    searchProvider: 'youcom',
  })
  assert.equal(events[2].resolvedMode, 'json')
  assert.equal(events[4].result.resolvedMode, 'json')

  config.public.webSearchProvider = 'tavily'
  try {
    await frames(
      await turnHandler(
        request({ ...turn, availability: { ...turn.availability, canRead: false } }).event,
      ),
    )
    assert.ok(!upstream[2]!.tools?.some(({ function: { name } }) => name === 'read_sources'))
    await frames(await turnHandler(request(turn).event))
    assert.ok(upstream[3]!.tools?.some(({ function: { name } }) => name === 'read_sources'))
  } finally {
    config.public.webSearchProvider = 'youcom'
  }
})

it('sanitizes upstream and worker errors while preserving the core event types', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      {
        error: {
          message:
            'Rejected Bearer sk-private-credential https://private-gateway.example?key=secret',
        },
      },
      { status: 401 },
    ),
  )
  const turnEvents = await frames(await turnHandler(request(turn).event))
  assert.equal(turnEvents.at(-1).type, 'error')
  assert.equal(
    turnEvents.at(-1).message,
    'AI provider authentication failed. Check your API key (HTTP 401).',
  )
  assert.doesNotMatch(JSON.stringify(turnEvents), /private-gateway|private-credential|\?key=/)

  const globals = globalThis as typeof globalThis & { getLanguageModel?: () => MockLanguageModelV3 }
  const previousModel = globals.getLanguageModel
  t.mock.method(console, 'error', () => {})
  t.after(() => {
    globals.getLanguageModel = previousModel
  })
  const upstreamError = new APICallError({
    message: 'Rejected sk-private-credential',
    url: 'https://private-gateway.example?key=secret',
    requestBodyValues: {},
    statusCode: 403,
  })
  globals.getLanguageModel = () =>
    new MockLanguageModelV3({
      doStream: async () => {
        throw upstreamError
      },
    })
  const reportEvents = await frames(await toolHandler(request(writeReport).event))
  assert.deepEqual(reportEvents, [
    {
      type: 'worker_error',
      message: 'AI provider access denied. Check the key and model permissions (HTTP 403).',
    },
  ])
})

it('projects actual server protocol and usage without exposing a private model alias', async (t) => {
  const original = config.public.aiModel
  config.public.aiModel = 'tenant-private-route'
  t.after(() => {
    config.public.aiModel = original
  })
  t.mock.method(globalThis, 'fetch', async () => openAiReply('Verified.', undefined, true))
  const events = await frames(await turnHandler(request({ ...turn, mode: 'tools' }).event))
  assert.equal(events[0].apiProtocol, 'chat-completions')
  assert.equal(events[0].model, undefined)
  assert.deepEqual(events.at(-1).result.tokenUsage, {
    inputTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
  })
  assert.doesNotMatch(
    JSON.stringify(events),
    /tenant-private-route|private-gateway|private-credential/,
  )
})

it('streams actionable cases when both attempts to patch a report fail validation', async (t) => {
  const currentReport = '# Existing\n\nEvidence [1].'
  const blockId = currentReport.indexOf('Evidence')
  const upstream = t.mock.method(globalThis, 'fetch', async () =>
    openAiReply(
      JSON.stringify({
        patches: [{ id: blockId, markdown: 'Rejected content with evidence [7].' }],
      }),
    ),
  )
  const events = await frames(
    await toolHandler(
      request({
        toolName: 'patch_report',
        input: {
          ...writeReport.input,
          currentReport,
          currentCitationCount: 1,
          instruction: 'Revise the evidence.',
          targetCitations: [1],
          includeDocumentIntro: false,
        },
      }).event,
    ),
  )
  assert.equal(upstream.mock.callCount(), 2)
  assert.equal(events.at(-1).type, 'worker_error')
  assert.match(events.at(-1).message, /Block 12: out_of_range_citation \(7\)/)
  assert.deepEqual(events.at(-1).revisionIssues, [
    { blockId, reason: 'out_of_range_citation', invalidCitationNumbers: ['7'] },
  ])
  assert.doesNotMatch(JSON.stringify(events), /Rejected content/)
})

it('round-trips encrypted Responses items and tool results through two stateless SSE requests', async (t) => {
  config.public.aiProtocol = 'responses'
  t.after(() => {
    config.public.aiProtocol = ''
  })
  const requests: {
    input: { type: string; call_id?: string; output?: string; encrypted_content?: string }[]
    store: boolean
    previous_response_id?: string
  }[] = []
  const args = JSON.stringify({
    steps: [{ id: 'find', title: 'Find evidence', status: 'pending' }],
  })
  t.mock.method(globalThis, 'fetch', async (input: unknown, init: RequestInit) => {
    assert.equal(String(input), `${config.aiApiBase}/responses`)
    requests.push(JSON.parse(String(init.body)))
    const model = config.public.aiModel
    if (requests.length > 1)
      return mockResponsesStream(model, { type: 'message', id: 'msg_final', text: 'Verified.' })
    return mockResponsesStream(
      model,
      { type: 'reasoning', id: 'rs_one', encrypted_content: 'opaque-ciphertext-one' },
      {
        type: 'function_call',
        id: 'fc_one',
        call_id: 'call_one',
        name: 'update_plan',
        arguments: args,
      },
      { type: 'reasoning', id: 'rs_two', encrypted_content: 'opaque-ciphertext-two' },
      {
        type: 'function_call',
        id: 'fc_two',
        call_id: 'call_two',
        name: 'update_plan',
        arguments: args,
      },
    )
  })
  const firstFrames = await frames(await turnHandler(request(turn).event))
  assert.doesNotMatch(JSON.stringify(firstFrames), /private-gateway|private-credential/)
  const complete = firstFrames.at(-1)
  assert.equal(complete?.type, 'turn-complete', JSON.stringify(firstFrames))
  const result = complete.result as AgentTurnResult
  const metadata = result.reasoningProviderMetadata
  assert.equal(result.reasoning, '')
  assert.ok(metadata?.type === 'responses')
  assert.deepEqual(
    metadata.items.map(({ beforeToolCallId }) => beforeToolCallId),
    ['call_one', 'call_two'],
  )
  const assistant: AssistantThreadMessage = {
    id: 'a1',
    role: 'assistant',
    createdAt: turn.messages[0]!.createdAt,
    parts: [
      { type: 'reasoning', text: '', providerMetadata: metadata },
      ...result.toolCalls.map(({ callId, toolName, args }) => ({
        type: 'tool_call' as const,
        callId,
        toolName,
        input: args,
        status: 'completed' as const,
        outputSummary: { status: 'ok', message: 'Saved', toolResultPayload: { saved: true } },
      })),
    ],
  }
  const history = projectAgentHistory([...(turn.messages as ThreadMessage[]), assistant])
  const secondFrames = await frames(
    await turnHandler(request({ ...turn, messages: history }).event),
  )
  assert.equal(secondFrames.at(-1)?.result?.text, 'Verified.')
  const second = requests[1]!
  assert.equal(second.store, false)
  assert.equal(second.previous_response_id, undefined)
  const replay = second.input.filter(({ type }) =>
    ['reasoning', 'function_call', 'function_call_output'].includes(type),
  )
  assert.deepEqual(
    replay.map(({ type }: { type: string }) => type),
    [
      'reasoning',
      'function_call',
      'reasoning',
      'function_call',
      'function_call_output',
      'function_call_output',
    ],
  )
  assert.equal(replay[0].encrypted_content, 'opaque-ciphertext-one')
  assert.equal(replay[2].encrypted_content, 'opaque-ciphertext-two')
  assert.deepEqual(
    replay.slice(-2).map(({ call_id, output }) => [call_id, JSON.parse(output!)]),
    [
      ['call_one', { saved: true }],
      ['call_two', { saved: true }],
    ],
  )

  const priorBase = config.aiApiBase
  config.aiApiBase = 'https://other-gateway.example/v1'
  try {
    await frames(await turnHandler(request({ ...turn, messages: history }).event))
    assert.ok(requests[2]!.input.every(({ type }: { type: string }) => type !== 'reasoning'))
  } finally {
    config.aiApiBase = priorBase
  }
})

it('keeps native tool SSE frames stable and rejects an invalid tool input before forwarding it', async (t) => {
  const args = { steps: [{ id: 'find', title: 'Find evidence', status: 'pending' }] }
  const toolCall = { callId: 'plan-call', toolName: 'update_plan', args }
  let valid = true
  const upstream = t.mock.method(globalThis, 'fetch', async (input: unknown, init: RequestInit) => {
    assert.equal(String(input), 'https://private-gateway.example/v1/chat/completions')
    const body = JSON.parse(String(init.body))
    assert.equal(body.tool_choice, 'auto')
    assert.ok(
      body.tools.some(
        ({ function: { name } }: { function: { name: string } }) => name === 'update_plan',
      ),
    )
    return openAiReply(valid ? 'Checking.' : '', JSON.stringify(valid ? args : { steps: 42 }))
  })
  const events = await frames(await turnHandler(request(turn).event))
  assert.deepEqual(events.slice(1), [
    { type: 'text-delta', delta: 'Checking.' },
    { type: 'tool-call', toolCall },
    {
      type: 'turn-complete',
      result: {
        text: 'Checking.',
        reasoning: '',
        toolCalls: [toolCall],
        resolvedMode: 'tools',
        finishReason: 'tool-calls',
      },
    },
  ])
  assert.equal(events[0].type, 'meta')

  valid = false
  const invalid = await frames(await turnHandler(request(turn).event))
  assert.deepEqual(
    invalid.map(({ type }) => type),
    ['meta', 'error'],
  )
  assert.equal(invalid[1].code, 'validation')
  assert.equal(upstream.mock.callCount(), 2)
})

it('streams search worker progress and verified evidence through the real tool handler', async (t) => {
  const url = 'https://example.com/report'
  const quote = 'The public report verifies the evidence.'
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const hostname = new URL(input).hostname
    if (hostname === 'api.you.com')
      return Response.json({ results: { web: [{ url, description: quote }] } })
    assert.equal(hostname, 'private-gateway.example')
    return openAiReply(
      JSON.stringify({
        learnings: [{ url, quote, learning: 'The evidence is verified.' }],
        relevantUrls: [url],
        followUpQuestions: [],
      }),
    )
  })
  const { urls: _urls, researchGoal, ...input } = readSources.input
  const events = await frames(
    await toolHandler(
      request({
        toolName: 'research_search',
        input: { ...input, plan: { query: rootQuery, researchGoal }, remainingReads: 0 },
      }).event,
    ),
  )
  assert.deepEqual(
    events.map(({ type }) => type),
    ['searching', 'search_complete', 'extracting', 'extracting', 'worker_complete'],
  )
  assert.equal(events[1].retrievedCount, 1)
  assert.deepEqual(events[2].pass, { kind: 'initial', inputCount: 1 })
  assert.deepEqual(events[3].pass, {
    kind: 'initial',
    findingsCount: 1,
    verifiedCount: 1,
    assessmentReason: 'verified',
  })
  assert.equal(events.at(-1).outcome.status, 'verified')
  assert.equal(events.at(-1).outcome.learnings[0].evidence.excerpt, quote)
})

it('rejects unsafe explicit URLs before the read worker or any upstream call', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected fetch'))
  const events = await frames(await toolHandler(request(readSources).event))
  assert.equal(upstream.mock.callCount(), 0)
  assert.deepEqual(events, [
    {
      type: 'error',
      nodeId: '0-1',
      code: 'ssrf_blocked',
      message: 'Source URL blocked: non-public IP address.',
      retryable: false,
    },
  ])
})

it('shares agent slots across endpoints and releases them after cancellation and completion', async (t) => {
  const key = 'NUXT_AGENT_MAX_CONCURRENT_REQUESTS'
  const previousLimit = process.env[key]
  process.env[key] = '1'
  t.after(() => {
    if (previousLimit === undefined) delete process.env[key]
    else process.env[key] = previousLimit
  })
  const entered = Promise.withResolvers<void>()
  let first = true
  t.mock.method(globalThis, 'fetch', async (_url, init: RequestInit) => {
    if (!first) return openAiReply('Evidence verified.')
    first = false
    entered.resolve()
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })
  })
  const stream = await turnHandler(request(turn).event)
  try {
    await entered.promise
    for (const [handler, body] of [
      [turnHandler, turn],
      [toolHandler, writeReport],
    ] as const) {
      const blocked = request(body)
      await assert.rejects(handler(blocked.event), { statusCode: 429 })
      assert.equal(blocked.responseHeaders.get('content-type'), null)
    }
  } finally {
    await stream.cancel()
  }
  const result = await frames(await turnHandler(request(turn).event))
  assert.equal(result.at(-1).type, 'turn-complete')
  const toolResult = await frames(await toolHandler(request(readSources).event))
  assert.equal(toolResult[0].code, 'ssrf_blocked')
  assert.equal((await frames(await turnHandler(request(turn).event))).at(-1).type, 'turn-complete')
})

it('watchdog sends a single timeout frame, aborts downstream, and releases request listeners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { event, req, res } = request({})
  let downstream: AbortSignal | undefined
  const close = t.mock.fn(async () => {})
  const timeoutFrame = { type: 'error', code: 'timeout' }
  const stream = createAgentSSEStream(event, 6_000, {
    run: (_write, signal) => {
      downstream = signal
      return new Promise<void>(() => {})
    },
    timeoutFrame,
    errorFrame: () => assert.fail('watchdog should only send its timeout frame'),
    close,
  })
  t.mock.timers.tick(999)
  assert.equal(downstream?.aborted, false)
  t.mock.timers.tick(1)
  assert.deepEqual(await frames(stream), [timeoutFrame])
  assert.equal(downstream?.aborted, true)
  assert.equal(close.mock.callCount(), 1)
  assert.equal(req.listenerCount('aborted'), 0)
  assert.equal(res.listenerCount('close'), 0)
})

it(
  'canceling the tool response aborts the provider request and terminates its Parallel session',
  { timeout: 2_000 },
  async (t) => {
    const pendingRead = Promise.withResolvers<AbortSignal>()
    const terminated = Promise.withResolvers<string | null>()
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
      assert.equal(String(input), 'https://search.parallel.ai/mcp')
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      if (init?.method === 'DELETE') {
        terminated.resolve(new Headers(init.headers).get('mcp-session-id'))
        return new Response(null, { status: 204 })
      }
      const rpc = JSON.parse(String(init?.body))
      if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (rpc.method === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            },
          },
          { headers: { 'mcp-session-id': 'test-session' } },
        )
      }
      assert.equal(rpc.method, 'tools/call')
      assert.equal(rpc.params.name, 'web_fetch')
      assert.ok(init?.signal)
      const signal = init.signal
      pendingRead.resolve(signal)
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    config.public.webSearchProvider = 'parallel'
    let stream: ReadableStream<Uint8Array> | undefined
    try {
      const { event, req, res } = request({
        ...readSources,
        input: { ...readSources.input, urls: ['https://8.8.8.8/report'] },
      })
      stream = await toolHandler(event)
      const signal = await pendingRead.promise
      assert.equal(signal.aborted, false)
      await stream.cancel()
      assert.equal(await terminated.promise, 'test-session')
      assert.equal(signal.aborted, true)
      assert.equal(req.listenerCount('aborted'), 0)
      assert.equal(res.listenerCount('close'), 0)
    } finally {
      await stream?.cancel()
      config.public.webSearchProvider = 'youcom'
    }
  },
)
