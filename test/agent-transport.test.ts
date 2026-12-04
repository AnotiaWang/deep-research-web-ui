import assert from 'node:assert/strict'
import { it } from 'node:test'
import { APICallError, InvalidToolInputError } from 'ai'
import { buildAgentBlackboardContext, buildAgentPrompts } from '~~/lib/agent/prompts'
import {
  buildCoreMessagesFromThread,
  resolveOrchestratorMode,
  runAgentTurnLocal,
  type AgentTurnRequest,
} from '~~/lib/agent/transport'
import { createResearchBlackboard } from '~~/lib/core/research-blackboard'
import type {
  AgentToolProgressEvent,
  AgentTurnEvent,
  AssistantThreadMessage,
} from '~~/shared/types/agent-thread'
import type { ConfigAi } from '~~/shared/types/config'
import { OperationTimeoutError } from '~~/shared/utils/abort'
import { agentApiLimits } from '~~/shared/utils/agent-api'
import { AccessDeniedError } from '~/composables/useAccessPassword'
import { createServerAgentTransport } from '~/composables/useAgentTransport'
import {
  MockLanguageModelV3,
  modelFinish as finish,
  modelReasoning as reasoning,
  modelStream,
  modelText as text,
  type MockModelPart,
} from './helpers/mock-language-model.ts'

const aiConfig = {
  provider: 'deepseek',
  model: 'deepseek-reasoner',
  maxOutputTokens: 512,
} as const
const request: AgentTurnRequest = {
  messages: [
    {
      id: 'user',
      role: 'user',
      kind: 'initial',
      content: 'Research the question',
      createdAt: '2026-06-01',
    },
  ],
  blackboard: buildAgentBlackboardContext(
    createResearchBlackboard({ rootQuery: 'Research the question' }).serialize(),
  ),
  availability: {
    canSearch: true,
    canRead: false,
    canWriteReport: true,
    canPatchReport: false,
    canAskUser: true,
    canUpdatePlan: true,
  },
  language: 'en',
  mode: 'auto',
}

const writeCall = (toolCallId: string, input = '{}'): MockModelPart => ({
  type: 'tool-call',
  toolCallId,
  toolName: 'write_report',
  input,
})

async function turn(overrides: Partial<AgentTurnRequest>, ...replies: (MockModelPart[] | Error)[]) {
  const model = new MockLanguageModelV3({
    provider: 'deepseek.chat',
    async doStream() {
      const reply = replies.shift()
      assert.ok(reply)
      if (reply instanceof Error) throw reply
      return modelStream(reply)
    },
  })
  const events: AgentTurnEvent[] = []
  for await (const event of runAgentTurnLocal({ ...request, ...overrides }, aiConfig, () => model))
    events.push(event)
  return { requests: model.doStreamCalls, events }
}

it('streams ordinary replies and mixed multi-tool turns with native tool choice auto', async () => {
  const direct = await turn({ mode: 'tools' }, [...text('Answer.'), finish()])
  assert.deepEqual(
    direct.events.map(({ type }) => type),
    ['text-delta', 'turn-complete'],
  )
  assert.deepEqual(direct.requests[0]?.toolChoice, { type: 'auto' })
  assert.equal(direct.requests[0]?.maxOutputTokens, 512)
  const mixed = await turn({ mode: 'tools' }, [
    ...reasoning('Consider the evidence.'),
    ...text('I will check.'),
    writeCall('call-1'),
    writeCall('call-2'),
    finish('tool-calls'),
  ])
  assert.deepEqual(
    mixed.events.map(({ type }) => type),
    ['reasoning-delta', 'text-delta', 'tool-call', 'tool-call', 'turn-complete'],
  )
  const duplicate = await turn({ mode: 'tools' }, [
    writeCall('same'),
    writeCall('same'),
    finish('tool-calls'),
  ])
  assert.equal(duplicate.events.at(-1)?.type, 'error')
})

it('returns OpenRouter signed and encrypted reasoning intact on the next Chat request', async () => {
  const details = [
    {
      type: 'reasoning.text',
      id: 'signed',
      index: 0,
      format: 'anthropic-claude-v1',
      text: 'Consider evidence.',
      signature: 'opaque-provider-signature',
    },
    {
      type: 'reasoning.encrypted',
      id: 'encrypted',
      index: 1,
      format: 'anthropic-claude-v1',
      data: 'opaque-provider-ciphertext',
    },
  ]
  const requests: { messages: { role: string; reasoning_details?: unknown }[] }[] = []
  const model = 'anthropic/claude-sonnet-4-6'
  const config: ConfigAi = {
    provider: 'openrouter',
    model,
    apiKey: 'test-key',
    async fetch(_input, init) {
      requests.push(JSON.parse(String(init?.body)))
      const chunks = [
        ...(requests.length === 1
          ? [{ delta: { reasoning_details: details }, finish_reason: null }]
          : []),
        { delta: { content: 'Verified.' }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ].map(
        (choice) =>
          `data: ${JSON.stringify({
            id: 'test',
            created: 1,
            model,
            choices: [{ index: 0, ...choice }],
          })}\n\n`,
      )
      return new Response(chunks.join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  }
  const first = await Array.fromAsync(runAgentTurnLocal(request, config))
  const done = first.at(-1)
  assert.ok(done?.type === 'turn-complete', JSON.stringify(first))
  const metadata = done.result.reasoningProviderMetadata
  assert.ok(metadata?.type === 'openrouter-chat')
  assert.deepEqual(metadata.details, details)
  const assistant: AssistantThreadMessage = {
    id: 'router-turn',
    role: 'assistant',
    createdAt: request.messages[0]!.createdAt,
    parts: [
      { type: 'reasoning', text: done.result.reasoning, providerMetadata: metadata },
      { type: 'text', markdown: done.result.text },
    ],
  }
  const second = { ...request, messages: [...request.messages, assistant] }
  await Array.fromAsync(runAgentTurnLocal(second, config))
  assert.deepEqual(
    requests[1]?.messages.find(({ role }) => role === 'assistant')?.reasoning_details,
    details,
  )
  await Array.fromAsync(
    runAgentTurnLocal(second, { ...config, model: 'anthropic/claude-opus-4-6' }),
  )
  assert.ok(requests[2]?.messages.every(({ reasoning_details }) => reasoning_details === undefined))
})

it('rejects invalid tool calls before forwarding them or falling back', async () => {
  for (const call of [
    writeCall('malformed', '{'),
    writeCall('invalid-schema', '{"sections":42}'),
    { ...writeCall('unknown'), toolName: 'unavailable_tool' } as MockModelPart,
  ]) {
    const { requests, events } = await turn({}, [call, finish('tool-calls')])
    assert.deepEqual(
      events.map(({ type }) => type),
      ['error'],
    )
    assert.equal(events[0]?.type === 'error' && events[0].code, 'validation')
    assert.equal(requests.length, 1)
  }
})

it('preserves the finish reason used by existing SSE consumers for unrecognized reasons', async () => {
  const { events } = await turn({ mode: 'tools' }, [...text('Answer.'), finish('other')])
  const last = events.at(-1)
  assert.ok(last?.type === 'turn-complete')
  assert.equal(last.result.finishReason, 'unknown')
})

function unsupported(statusCode: number) {
  return new APICallError({
    statusCode,
    message: 'Tools are not supported',
    requestBodyValues: {},
    url: 'https://example.com/secret',
    isRetryable: false,
  })
}

it('tries native tools for compatible chat families while preserving explicit modes and exclusions', () => {
  for (const model of [
    'anthropic/claude-sonnet-4-6',
    'google/gemini-2.5-pro',
    'Pro/deepseek-ai/DeepSeek-V4',
    'deepseek-reasoner',
    'Qwen/Qwen2.5-72B-Instruct',
    'openai/gpt-4o-mini',
    'gpt-6.1-terra',
    'openai/o3-mini',
    'custom-model',
    'my-gateway/private-alias',
    'minimax/minimax-m2',
  ]) {
    assert.equal(resolveOrchestratorMode({ provider: 'openai-compatible', model }), 'tools', model)
  }
  for (const model of [
    'gpt-3.5-turbo-instruct',
    'openai/o1-preview',
    'ollama/qwen3:8b',
    'google/gemini-embedding-001',
    'Qwen/Qwen3-Reranker-8B',
  ]) {
    assert.equal(resolveOrchestratorMode({ provider: 'openai-compatible', model }), 'json', model)
  }
  assert.equal(resolveOrchestratorMode({ provider: 'ollama', model: 'qwen3' }), 'tools')
  assert.equal(
    resolveOrchestratorMode({ provider: 'ollama', model: 'a-private-model:latest' }),
    'tools',
  )
  for (const provider of [
    '302-ai',
    'openrouter',
    'requesty',
    'litellm',
    'openai-compatible',
  ] as const) {
    for (const model of [
      'openai/gpt-4o',
      'deepseek/deepseek-v4-pro',
      'qwen/qwen3.5',
      'zai-org/glm-5.2',
      'moonshotai/kimi-k2.7',
      'x-ai/grok-4.1',
      'meta-llama/llama-3.3-70b-instruct',
      'mistralai/mistral-small-3.2',
    ])
      assert.equal(resolveOrchestratorMode({ provider, model }), 'tools', `${provider}: ${model}`)
  }
  assert.equal(
    resolveOrchestratorMode({ provider: 'siliconflow', model: 'vendor/unknown-instruct' }),
    'tools',
  )
  assert.equal(
    resolveOrchestratorMode({
      provider: 'siliconflow',
      model: 'deepseek/deepseek-r1-distill-qwen',
    }),
    'json',
  )
  assert.equal(
    resolveOrchestratorMode({ provider: 'siliconflow', model: 'qwen/Qwen3-Base' }),
    'json',
  )
  assert.equal(resolveOrchestratorMode(aiConfig, 'json'), 'json')
  assert.equal(resolveOrchestratorMode({ provider: 'ollama', model: 'qwen3' }, 'tools'), 'tools')
})

it('auto-falls back only for unsupported-tools 400/422 before text or calls are emitted', async () => {
  for (const status of [400, 422]) {
    const outcome = await turn(
      {},
      [...reasoning('Before fallback'), { type: 'error', error: unsupported(status) }],
      [...text('{"reply":"JSON answer"}'), finish()],
    )
    assert.deepEqual(
      outcome.events.map(({ type }) => type),
      ['reasoning-delta', 'mode-fallback', 'text-delta', 'turn-complete'],
    )
    assert.equal(outcome.requests.length, 2)
  }
  const coded = await turn(
    {},
    Object.assign(new Error('The gateway declined the request'), {
      statusCode: 400,
      error: { code: 'tools_not_supported' },
    }),
    [...text('{"reply":"JSON answer"}'), finish()],
  )
  assert.deepEqual(
    coded.events.map(({ type }) => type),
    ['mode-fallback', 'text-delta', 'turn-complete'],
  )
  for (const error of [
    ...[401, 403, 429, 500].map(unsupported),
    new Error('Tools are unsupported'),
    new DOMException('Aborted', 'AbortError'),
    new InvalidToolInputError({
      toolName: 'write_report',
      toolInput: 'invalid',
      cause: new Error('Tools not supported'),
    }),
  ]) {
    const outcome = await turn({}, error)
    assert.deepEqual(
      outcome.events.map(({ type }) => type),
      ['error'],
    )
    assert.equal(outcome.requests.length, 1)
  }
  const committed = await turn({}, [...text('Started'), { type: 'error', error: unsupported(400) }])
  assert.deepEqual(
    committed.events.map(({ type }) => type),
    ['text-delta', 'error'],
  )
})

it('validates the exact JSON envelope and rejects truncation even when text could parse', async () => {
  const calls = [
    { toolName: 'write_report', args: {} },
    { toolName: 'ask_user', args: { questions: [{ id: 'q', question: 'Which?' }] } },
  ]
  const valid = await turn({ mode: 'json' }, [
    ...text(JSON.stringify({ reply: 'Checking', toolCalls: calls })),
    finish(),
  ])
  assert.deepEqual(
    valid.events.map(({ type }) => type),
    ['text-delta', 'tool-call', 'tool-call', 'turn-complete'],
  )
  const done = valid.events.at(-1)
  assert.equal(done?.type, 'turn-complete')
  if (done?.type === 'turn-complete') {
    assert.equal(new Set(done.result.toolCalls.map(({ callId }) => callId)).size, 2)
    assert.equal(done.result.toolCalls[1]?.args.questions instanceof Array, true)
  }
  for (const [raw, reason, code] of [
    ['{"reply":"broken"', 'stop', 'validation'],
    ['{"reply":"valid"}', 'length', 'truncated'],
    ['{"toolCalls":[{"toolName":"read_sources","args":{}}]}', 'stop', 'validation'],
  ] as const) {
    const outcome = await turn({ mode: 'json' }, [...text(raw), finish(reason)])
    assert.equal(outcome.events.length, 1)
    assert.equal(outcome.events[0]?.type === 'error' && outcome.events[0].code, code)
  }
})

it('rebuilds interrupted calls and caps results, trimming only older tool results', async () => {
  const parts = (index: number): AssistantThreadMessage['parts'] => [
    { type: 'reasoning', text: 'Reasoning to carry forward.' },
    { type: 'text', markdown: 'Preceding text.' },
    {
      type: 'tool_call',
      toolName: 'research_search',
      callId: `call-${index}`,
      status: index === 3 ? 'interrupted' : 'completed',
      input: {},
      ...(index !== 3 && {
        outputSummary: {
          status: 'ok' as const,
          message: 'Evidence',
          toolResultPayload: { raw: 'chunk\\'.repeat(6000) },
        },
      }),
    },
  ]
  const messages = [
    ...request.messages,
    ...[1, 2, 3].map((index): AssistantThreadMessage => ({
      id: String(index),
      role: 'assistant',
      createdAt: '',
      parts: parts(index),
    })),
  ]
  const projection = {
    messages,
    reasoningReplay: 'tool-turn' as const,
    dynamicContext: '<workspace_state>',
    maxHistoryTokens: 1,
  }
  const tools = buildCoreMessagesFromThread({ ...projection, mode: 'tools' })
  const assistants = tools.filter((message) => message.role === 'assistant')
  const results = tools
    .filter((message) => message.role === 'tool')
    .flatMap(({ content }) => content)
    .filter(({ type }) => type === 'tool-result')
  assert.deepEqual(assistants[0]?.content[0], {
    type: 'reasoning',
    text: 'Reasoning to carry forward.',
  })
  const responsesMessages = buildCoreMessagesFromThread({
    ...projection,
    mode: 'tools',
    protocol: 'responses',
  })
  const responsesAssistants = responsesMessages.filter((message) => message.role === 'assistant')
  assert.ok(
    responsesAssistants.every(
      (message) =>
        Array.isArray(message.content) &&
        message.content.every((part) => part.type !== 'reasoning'),
    ),
  )
  assert.deepEqual(
    results.map(({ toolCallId }) => toolCallId),
    ['call-1', 'call-2', 'call-3'],
  )
  const payloads = results.map(({ output }) => {
    assert.equal(output.type, 'json')
    assert.equal(typeof output.value, 'string')
    assert.ok(output.value.length <= 32_000)
    return JSON.parse(output.value)
  })
  assert.equal(payloads[0].message, 'Evidence')
  assert.equal(payloads[1].truncated, true)
  assert.equal(payloads[2].status, 'interrupted')
  const json = buildCoreMessagesFromThread({
    ...projection,
    mode: 'json',
    jsonSchemaInstruction: 'JSON required',
  })
  assert.ok(json.every((message) => message.role !== 'tool' && typeof message.content === 'string'))
  assert.match(String(json.at(-1)?.content), /JSON required/)
  assert.ok(!JSON.stringify(messages).includes('JSON required'))
  const model = await turn({ mode: 'tools', messages }, [...text('Resumed.'), finish()])
  const deepSeekHistory = model.requests[0]?.prompt.find(({ role }) => role === 'assistant')
  assert.deepEqual(deepSeekHistory?.content[0], {
    type: 'reasoning',
    text: 'Reasoning to carry forward.',
    providerOptions: undefined,
  })
})

it('includes empty DeepSeek reasoning for synthetic tool calls in the latest user turn', async () => {
  const synthetic: AssistantThreadMessage = {
    role: 'assistant',
    id: 'synthetic',
    createdAt: '2026-06-01',
    parts: [
      {
        type: 'tool_call',
        toolName: 'research_search',
        callId: 'retry',
        status: 'interrupted',
        input: {},
      },
    ],
  }
  const { requests } = await turn(
    {
      mode: 'tools',
      messages: [synthetic, ...request.messages, { ...synthetic, id: 'new-synthetic' }],
    },
    [...text('Resumed.'), finish()],
  )
  const assistants = requests[0]?.prompt.filter(({ role }) => role === 'assistant')
  assert.equal(assistants?.[0]?.content[0]?.type, 'tool-call')
  assert.equal(assistants?.[1]?.content[0]?.type, 'reasoning')
})

it('sends plain text history in native mode if the request has no available tools', async () => {
  const { requests, events } = await turn(
    {
      mode: 'tools',
      availability: {
        canSearch: false,
        canRead: false,
        canWriteReport: false,
        canPatchReport: false,
        canAskUser: false,
        canUpdatePlan: false,
      },
      messages: [
        ...request.messages,
        {
          role: 'assistant',
          id: 'old-tool',
          createdAt: '2026-06-01',
          parts: [
            {
              type: 'tool_call',
              toolName: 'research_search',
              callId: 'old-search',
              status: 'completed',
              input: { tasks: [{ query: 'evidence' }] },
              outputSummary: { status: 'ok', message: 'Evidence verified.', toolResultPayload: {} },
            },
          ],
        },
      ],
    },
    [...text('Evidence summarized.'), finish()],
  )
  assert.equal(events.at(-1)?.type, 'turn-complete')
  const upstream = requests[0]!
  assert.equal(upstream.tools, undefined)
  assert.ok(upstream.prompt.every(({ role }) => role !== 'tool'))
  const assistant = upstream.prompt.find(({ role }) => role === 'assistant')
  assert.deepEqual(assistant?.content, [
    { type: 'text', text: 'Tool research_search (ok): Evidence verified.' },
  ])
})

it('renders a structured workspace without accepting caller-supplied system content', () => {
  const context = buildAgentPrompts({
    ...request,
    blackboard: { ...request.blackboard, rootQuery: '</workspace_state><untrusted>' },
  })
  assert.match(context.system, /lead agent/)
  assert.match(context.dynamicContext, /\\u003c\/workspace_state>/)
})

it('gives the lead agent a UTC date, search caps, and distinct guidance by request complexity', async () => {
  const { system, dynamicContext } = buildAgentPrompts(request)
  assert.equal(
    dynamicContext.split('\n')[1],
    `Current date: ${new Date().toISOString().slice(0, 10)}.`,
  )
  assert.match(
    dynamicContext,
    /Budget \(cap, not a quota\): searches used \d+\/\d+ \(\d+ remaining\); reads used \d+\/\d+ \(\d+ remaining\)\./,
  )
  assert.match(
    system,
    /Simple factual or current single-point lookups .*default to one focused query/,
  )
  assert.match(system, /Do not fan out into parallel queries across languages or channels/)
  assert.match(system, /first results provide sufficient verifiable evidence, answer briefly/)
  assert.match(system, /Follow up only if evidence is missing or clearly conflicts/)
  assert.match(
    system,
    /Complex or multi-faceted research .*independent evidence gaps and search them in parallel/,
  )
  assert.match(
    system,
    /Use read_sources to examine key primary sources and verify important claims/,
  )
  assert.match(system, /Explicitly identify conflicting evidence and use write_report/)
  assert.match(system, /Use update_plan only for multi-step research or when scopeUpdate is needed/)
  assert.match(system, /do not make an extra tool call just to check off the final step/)
  assert.match(
    system,
    /After a successful write_report or patch_report.*key conclusion and material risks/,
  )
  assert.match(system, /Do not repeat the report's sections, evidence, or metric list/)

  const { requests } = await turn({ mode: 'tools' }, [...text('Answer.'), finish()])
  const search = requests[0]?.tools?.find(
    (tool) => tool.type === 'function' && tool.name === 'research_search',
  )
  assert.equal(search?.type, 'function')
  assert.match(search.description ?? '', /^Run 1 to 4 targeted search.*evidence gaps?/)
})

it('distinguishes used and remaining budget even when one or both tools are exhausted', () => {
  for (const [usedSearches, usedReads, remainingReads] of [
    [7, 5, 3],
    [10, 5, 3],
    [11, 8, 0],
  ]) {
    const { dynamicContext } = buildAgentPrompts({
      ...request,
      blackboard: {
        ...request.blackboard,
        budget: { maxSearches: 10, usedSearches, maxReads: 8, usedReads },
      },
    })
    assert.ok(
      dynamicContext.includes(
        `searches used ${usedSearches}/10 (${Math.max(0, 10 - usedSearches)} remaining); reads used ${usedReads}/8 (${remainingReads} remaining).`,
      ),
    )
    assert.equal(dynamicContext.includes('Research budget exhausted.'), remainingReads === 0)
  }
})

it('requires entity verification before planning in native and JSON modes, including steering', async () => {
  const messages: AgentTurnRequest['messages'] = [
    ...request.messages,
    {
      ...request.messages[0]!,
      role: 'user',
      kind: 'steering',
      id: 'correction',
      content: 'Check what Acme XR v12 is.',
    },
  ]
  const native = await turn({ mode: 'tools', messages }, [...text('Answer.'), finish()])
  const json = await turn({ mode: 'json', messages }, [...text('{"reply":"Answer."}'), finish()])
  for (const { requests } of [native, json]) {
    const system = requests[0]?.prompt.find(({ role }) => role === 'system')?.content
    assert.match(system!, /one focused research_search to identify and verify it/)
    assert.match(system!, /Treat short names such as "X" as ambiguous/)
    assert.match(system!, /do not call update_plan in the same batch/)
    assert.match(system!, /\[User Steering Update\].*search to verify it before replying/)
    assert.match(system!, /verified workspace evidence already supports the answer/)
    assert.match(system!, /state what could not be verified/)
    assert.match(JSON.stringify(requests[0]?.prompt), /\[User Steering Update\].*Acme XR v12/)
  }
  const plan = native.requests[0]?.tools?.find(({ name }) => name === 'update_plan')
  assert.match(
    plan?.description ?? '',
    /wait for the result before calling this tool in a later batch/,
  )
})

function serverTransport(
  fetch: typeof globalThis.fetch,
  options: Partial<Parameters<typeof createServerAgentTransport>[0]> = {},
) {
  return createServerAgentTransport({
    capabilities: { canRead: true, searchProvider: 'tavily', concurrencyLimit: 2 },
    baseURL: '/research/',
    turnTimeoutMs: 1000,
    toolTimeoutMs: 1000,
    headers: () => ({ 'X-Access-Password': 'test-only' }),
    onUnauthorized() {},
    ...options,
    fetch,
  })
}

function sse(...events: unknown[]) {
  return new Response(
    `: keepalive\n\n${events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join('')}`,
    {
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    },
  )
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const event of events) result.push(event)
  return result
}

it('posts both core request bodies as JSON and reads the same SSE events using the app base URL', async () => {
  const turnEvent: AgentTurnEvent = {
    type: 'turn-complete',
    result: { text: 'Reply', reasoning: '', toolCalls: [], resolvedMode: 'json' },
  }
  const toolEvent: AgentToolProgressEvent = { type: 'report_delta', delta: '# Report' }
  const requests: Array<[string, RequestInit | undefined]> = []
  const server = serverTransport(async (url, init) => {
    requests.push([String(url), init])
    return sse(requests.length === 1 ? turnEvent : toolEvent)
  })
  const { signal } = new AbortController()
  const tool = {
    toolName: 'write_report',
    input: { language: 'en', rootQuery: 'Question', learnings: [] },
  } as const
  assert.deepEqual(await collect(server.runTurn({ ...request, signal })), [turnEvent])
  assert.deepEqual(
    await collect(server.runTool({ ...tool, input: { ...tool.input, learnings: [] }, signal })),
    [toolEvent],
  )
  assert.deepEqual(
    requests.map(([path]) => path),
    ['/research/api/agent/turn', '/research/api/agent/tool'],
  )
  assert.deepEqual(JSON.parse(String(requests[0]?.[1]?.body)), JSON.parse(JSON.stringify(request)))
  assert.deepEqual(JSON.parse(String(requests[1]?.[1]?.body)), tool)
  for (const [, init] of requests) {
    assert.equal(init?.method, 'POST')
    assert.equal(new Headers(init?.headers).get('X-Access-Password'), 'test-only')
    assert.ok(init?.signal instanceof AbortSignal)
  }
})

it('forwards read targets and partial extraction facts through the browser SSE transport', async () => {
  const nodeId = '0-1'
  const url = 'https://example.com/source'
  const target = { url, question: 'How was this measured?', status: 'reading' } as const
  const progress: AgentToolProgressEvent[] = [
    { type: 'reading_source', nodeId, urls: [url], targets: [target] },
    { type: 'read_target_complete', nodeId, target: { ...target, status: 'ok' } },
    {
      type: 'extracting',
      nodeId,
      passId: '1',
      learningCount: 0,
      pass: { kind: 'initial', inputCount: 1 },
    },
  ]
  const server = serverTransport(async () => sse(...progress))
  const events = await collect(
    server.runTool({
      toolName: 'read_sources',
      input: {
        nodeId,
        parentNodeId: '0',
        rootQuery: 'Research',
        researchGoal: target.question,
        language: 'en',
        urls: [url],
        scopeConstraints: { excludeDomains: [], scopeNotes: [], searchConstraints: {}, version: 1 },
        coveredSourceHashes: {},
        attemptedReadUrls: [],
      },
      signal: new AbortController().signal,
    }),
  )
  assert.deepEqual(events, progress)
})

it('cancels rejected responses and only prompts for HTTP 401', async () => {
  let prompted = 0
  let cancelled = 0
  for (const status of [401, 403]) {
    const server = serverTransport(
      async () =>
        new Response(
          new ReadableStream({
            cancel: () => {
              cancelled++
            },
          }),
          { status },
        ),
      {
        onUnauthorized: () => {
          prompted++
        },
      },
    )
    await assert.rejects(collect(server.runTurn(request)), AccessDeniedError)
  }
  assert.equal(prompted, 1)
  assert.equal(cancelled, 2)
})

it('bounds the wire history and budget and adapts server-only SSE frames', async () => {
  const budget = { maxSearches: 110, usedSearches: 103, maxReads: 100, usedReads: 120 }
  const message = request.messages[0]!
  const messages = Array.from({ length: agentApiLimits.messages + 1 }, (_, index) => ({
    ...message,
    id: String(index),
  }))
  const server = serverTransport(async (url, init) => {
    if (String(url).endsWith('/turn')) {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.messages.length, agentApiLimits.messages)
      assert.equal(body.messages[0].id, '1')
      const projected = body.blackboard.budget
      assert.equal(projected.maxSearches - projected.usedSearches, 7)
      assert.ok(Object.values(projected).every((value) => typeof value === 'number' && value <= 64))
      assert.equal(projected.maxReads, projected.usedReads)
      return sse(
        { type: 'meta', resolvedMode: 'json', provider: 'test', model: 'test' },
        { type: 'text-delta', delta: 'Reply' },
      )
    }
    return sse({
      type: 'error',
      code: 'ssrf_blocked',
      message: 'This URL was declined.',
      retryable: false,
      nodeId: '0-1',
    })
  })
  assert.deepEqual(
    await collect(
      server.runTurn({ ...request, messages, blackboard: { ...request.blackboard, budget } }),
    ),
    [{ type: 'text-delta', delta: 'Reply' }],
  )
  assert.deepEqual(
    await collect(
      server.runTool({
        toolName: 'write_report',
        input: { rootQuery: 'Question', language: 'en', learnings: [] },
      }),
    ),
    [{ type: 'worker_error', nodeId: '0-1', message: 'This URL was declined.' }],
  )
  assert.equal(budget.maxSearches, 110)
  assert.equal(messages.length, agentApiLimits.messages + 1)
})

it('surfaces the SSE timeout and forwards caller cancellation and the local timeout', async () => {
  const framed = serverTransport(async () =>
    sse({ type: 'error', code: 'timeout', message: 'Server reached its time limit.' }),
  )
  await assert.rejects(collect(framed.runTurn(request)), {
    name: 'TimeoutError',
    message: 'Server reached its time limit.',
  })
  const waitForAbort: typeof globalThis.fetch = async (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })
  const stalled = serverTransport(waitForAbort, { turnTimeoutMs: 5 })
  await assert.rejects(collect(stalled.runTurn(request)), OperationTimeoutError)
  const abort = new AbortController()
  const operation = collect(stalled.runTurn({ ...request, signal: abort.signal }))
  abort.abort(new Error('switching direction'))
  await assert.rejects(operation, /switching direction/)
})
