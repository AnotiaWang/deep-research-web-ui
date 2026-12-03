import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { LoadAPIKeyError, streamText, type ModelMessage } from 'ai'
import { buildAgentBlackboardContext } from '../lib/agent/prompts.ts'
import { buildCoreMessagesFromThread, runAgentTurnLocal } from '../lib/agent/transport.ts'
import { createResearchBlackboard } from '../lib/core/research-blackboard.ts'
import type { ThreadMessage } from '../shared/types/agent-thread.ts'
import type { ConfigAi } from '../shared/types/config.ts'
import {
  getAiProviderError,
  getApiBase,
  getLanguageModel,
  isAiApiKeyRequired,
} from '../shared/utils/ai-model.ts'
import { DEFAULT_AI_MODEL, parseAiTemperature } from '../shared/utils/ai-model-settings.ts'

it('resolves Zod 4 in the AI SDK, its adapters, and current consumers', () => {
  const require = createRequire(import.meta.url)
  assert.match(require('zod/package.json').version, /^4\./)
  const zodVersionFor = (name: string): string =>
    createRequire(require.resolve(name))('zod/package.json').version

  for (const name of [
    'ai',
    '@ai-sdk/openai',
    '@ai-sdk/deepseek',
    '@ai-sdk/openai-compatible',
    '@openrouter/ai-sdk-provider',
    '@modelcontextprotocol/sdk/client/index.js',
    '@tavily/core',
  ]) {
    assert.match(zodVersionFor(name), /^4\./, name)
  }
})

describe('getApiBase', () => {
  it('returns the default Requesty router URL', () => {
    assert.equal(
      getApiBase({
        provider: 'requesty',
        model: 'openai/gpt-4o',
      }),
      'https://router.requesty.ai/v1',
    )
  })

  it('returns the default LiteLLM proxy URL', () => {
    assert.equal(
      getApiBase({
        provider: 'litellm',
        model: 'gpt-4o',
      }),
      'http://localhost:4000/v1',
    )
  })

  it('allows a custom LiteLLM API base', () => {
    assert.equal(
      getApiBase({
        provider: 'litellm',
        model: 'gpt-4o',
        apiBase: 'https://litellm.example.com/v1',
      }),
      'https://litellm.example.com/v1',
    )
  })
})

describe('isAiApiKeyRequired', () => {
  it('allows unauthenticated local providers', () => {
    assert.equal(isAiApiKeyRequired('litellm'), false)
    assert.equal(isAiApiKeyRequired('ollama'), false)
  })

  it('keeps API keys required for hosted providers', () => {
    assert.equal(isAiApiKeyRequired('openai-compatible'), true)
    assert.equal(isAiApiKeyRequired('openrouter'), true)
    assert.equal(isAiApiKeyRequired('requesty'), true)
    assert.equal(isAiApiKeyRequired('deepseek'), true)
  })
})

describe('getAiProviderError', () => {
  it('accepts supported providers', () => {
    assert.equal(getAiProviderError('openai-compatible'), undefined)
    assert.equal(getAiProviderError('litellm'), undefined)
  })

  it('rejects the removed infiniai provider with a migration hint', () => {
    const error = getAiProviderError('infiniai')
    assert.match(error!, /no longer supported/)
    assert.match(error!, /cloud\.infini-ai\.com\/maas\/v1/)
  })

  it('rejects unknown providers', () => {
    assert.match(getAiProviderError('foo')!, /Unknown AI provider "foo"/)
    assert.match(getAiProviderError('toString')!, /Unknown AI provider/)
  })
})

describe('agent turn streaming through AI SDK providers', () => {
  const reasoning = 'Check the research scope.'
  const reply = 'The research should focus on the past five years.'
  const completion = JSON.stringify({ reply })
  const providers = [
    {
      provider: 'openai-compatible',
      model: 'gpt-4o-mini',
      url: 'https://api.openai.com/v1/chat/completions',
      deltas: [{ content: `<think>${reasoning}</think>` }, { content: completion }],
    },
    {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      url: 'https://api.deepseek.com/v1/chat/completions',
      deltas: [{ reasoning_content: reasoning }, { content: completion }],
    },
    {
      provider: 'openai-compatible',
      model: 'vendor/deepseek-v4-flash',
      url: 'https://api.openai.com/v1/chat/completions',
      deltas: [{ reasoning_content: reasoning }, { content: completion }],
    },
    {
      provider: 'siliconflow',
      model: 'Pro/deepseek-ai/DeepSeek-V4',
      url: 'https://api.siliconflow.cn/v1/chat/completions',
      deltas: [{ reasoning_content: reasoning }, { content: completion }],
    },
    {
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      deltas: [{ reasoning }, { content: completion }],
    },
  ] as const

  for (const { provider, model, url, deltas } of providers) {
    it(`validates and streams reasoning and an agent reply through ${provider}`, async () => {
      const chunk = (delta: object, finishReason: 'stop' | null = null) =>
        `data: ${JSON.stringify({
          id: 'turn',
          created: 0,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`

      let requests = 0
      const events = []
      const rootQuery = 'Compare renewable energy adoption'
      for await (const event of runAgentTurnLocal(
        {
          messages: [
            { id: '1', role: 'user', content: rootQuery, kind: 'initial', createdAt: '2026-12-03' },
          ],
          blackboard: buildAgentBlackboardContext(
            createResearchBlackboard({ rootQuery }).serialize(),
          ),
          availability: {
            canSearch: false,
            canRead: false,
            canWriteReport: false,
            canPatchReport: false,
            canAskUser: false,
            canUpdatePlan: false,
          },
          mode: 'json',
          language: 'en',
        },
        {
          provider,
          model,
          apiKey: 'test-key',
          fetch: async (input, init) => {
            requests++
            assert.equal(String(input), url)
            assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-key')
            const body = JSON.parse(String(init?.body))
            assert.equal(body.model, model)
            assert.equal(body.stream, true)
            if (provider === 'openrouter') assert.equal(body.include_reasoning, true)
            return new Response(
              [
                chunk({ role: 'assistant' }),
                ...deltas.map((delta) => chunk(delta)),
                chunk({}, 'stop'),
                'data: [DONE]\n\n',
              ].join(''),
              { headers: { 'Content-Type': 'text/event-stream' } },
            )
          },
        },
      )) {
        events.push(event)
      }

      assert.equal(requests, 1)
      assert.deepEqual(
        events.filter((event) => event.type === 'error'),
        [],
      )
      assert.equal(
        events
          .flatMap((event) => (event.type === 'reasoning-delta' ? [event.delta] : []))
          .join('')
          .trim(),
        reasoning,
      )
      const completed = events.find((event) => event.type === 'turn-complete')
      assert.equal(completed?.result.text, reply)
    })
  }
})

describe('parseAiTemperature', () => {
  it('accepts an explicit zero and finite nonnegative numeric settings', () => {
    assert.equal(parseAiTemperature(0), 0)
    assert.equal(parseAiTemperature('0'), 0)
    assert.equal(parseAiTemperature(1.25), 1.25)
    assert.equal(parseAiTemperature(' 0.35 '), 0.35)
  })

  it('treats empty or invalid settings as unset', () => {
    for (const value of [undefined, null, '', ' ', 'invalid', true, -1, '-0.3', NaN, Infinity]) {
      assert.equal(parseAiTemperature(value), undefined)
    }
  })
})

function mockCompletion(model: string) {
  const chunk = { id: 'mock', created: 1, model }
  const parts = [
    { ...chunk, choices: [{ index: 0, delta: { content: 'result' }, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  return new Response(
    `${parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join('')}data: [DONE]\n\n`,
    {
      headers: { 'Content-Type': 'text/event-stream' },
    },
  )
}

async function captureModelRequests(
  config: ConfigAi,
  options?: { retry?: boolean; cap?: number; topP?: number; messages?: ModelMessage[] },
) {
  const requests: Record<string, unknown>[] = []
  const apiKey = config.apiKey ?? (isAiApiKeyRequired(config.provider) ? 'test-key' : undefined)
  const result = streamText({
    model: getLanguageModel({
      ...config,
      apiKey,
      fetch: async (input, init) => {
        assert.equal(String(input), `${getApiBase(config).replace(/\/$/, '')}/chat/completions`)
        assert.equal(
          new Headers(init?.headers).get('authorization'),
          apiKey ? `Bearer ${apiKey}` : null,
        )
        requests.push(JSON.parse(String(init?.body)))
        if (options?.retry && requests.length === 1) {
          return Response.json(
            { error: { message: 'Rate limited', type: 'rate_limit_error', code: 429 } },
            { status: 429, headers: { 'Retry-After': '0' } },
          )
        }
        return mockCompletion(config.model)
      },
    }),
    system: 'You are a research assistant.',
    ...(options?.messages ? { messages: options.messages } : { prompt: 'Test' }),
    maxOutputTokens: options?.cap,
    topP: options?.topP,
  })
  let text = ''
  for await (const part of result.fullStream) {
    if (part.type === 'error') throw part.error
    if (part.type === 'text-delta') text += part.text
  }
  assert.equal(text, 'result')
  return requests
}

describe('model request settings', () => {
  const cases = [
    {
      config: { provider: 'openai-compatible', model: DEFAULT_AI_MODEL, reasoningEffort: 'max' },
      expected: { reasoning_effort: 'max', max_completion_tokens: 4_096 },
    },
    {
      config: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoningEffort: 'none' },
      expected: { reasoning: { effort: 'none' }, max_tokens: 4_096 },
    },
    {
      config: { provider: 'openrouter', model: 'openai/gpt-6-luna', reasoningEffort: 'max' },
      expected: { reasoning: { effort: 'max' }, max_tokens: 4_096 },
    },
    {
      config: { provider: 'requesty', model: 'openai/gpt-6-luna', reasoningEffort: 'max' },
      expected: { reasoning_effort: 'max', max_completion_tokens: 4_096 },
    },
    {
      config: { provider: '302-ai', model: 'gpt-6-luna', reasoningEffort: 'low' },
      expected: { reasoning_effort: 'low', max_tokens: 4_096 },
    },
    {
      config: { provider: 'litellm', model: 'gpt-6-luna', reasoningEffort: 'high' },
      expected: { reasoning_effort: 'high', max_completion_tokens: 4_096 },
    },
    {
      config: { provider: 'ollama', model: 'gpt-oss:20b', reasoningEffort: 'medium' },
      expected: { reasoning_effort: 'medium', max_tokens: 4_096 },
    },
    {
      config: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
      expected: { thinking: { type: 'enabled' }, reasoning_effort: 'high', max_tokens: 4_096 },
    },
    {
      config: {
        provider: 'siliconflow',
        model: 'deepseek-ai/DeepSeek-V4-Flash',
        reasoningEffort: 'max',
      },
      expected: {
        enable_thinking: true,
        reasoning_effort: 'max',
        max_tokens: 4_096,
      },
    },
  ] as const satisfies readonly { config: ConfigAi; expected: Record<string, unknown> }[]

  for (const { config, expected } of cases) {
    it(`streams with the documented request shape for ${config.provider} (${config.reasoningEffort})`, async () => {
      const [request] = await captureModelRequests(config, { cap: 4_096 })
      const { model, messages, stream, ...options } = request!
      assert.equal(model, config.model)
      assert.equal(stream, true)
      assert.ok(Array.isArray(messages) && messages.length === 2)
      assert.equal(messages[0].role, config.provider === 'requesty' ? 'developer' : 'system')
      assert.deepEqual(options, expected)
    })
  }

  it('uses the GPT-6 Luna provider defaults when no effort or output cap is configured', async () => {
    const [request] = await captureModelRequests({
      provider: 'openai-compatible',
      model: DEFAULT_AI_MODEL,
    })
    const { model, messages, stream, ...options } = request!
    assert.deepEqual(options, {})
  })

  it('omits unset temperature on an existing model while preserving its token limit', async () => {
    const [request] = await captureModelRequests(
      {
        provider: 'openai-compatible',
        model: 'gpt-4o-mini',
        reasoningEffort: 'high',
      },
      { cap: 4_096 },
    )
    const { model, messages, stream, ...options } = request!
    assert.deepEqual(options, { max_tokens: 4_096 })
  })

  it('passes explicit zero temperature on an existing model', async () => {
    const [request] = await captureModelRequests({
      provider: 'openai-compatible',
      model: 'gpt-4o-mini',
      temperature: 0,
    })
    assert.equal(request?.temperature, 0)
  })

  it('passes a fractional temperature on an OpenRouter model', async () => {
    const [request] = await captureModelRequests({
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      temperature: 0.35,
    })
    assert.equal(request?.temperature, 0.35)
  })

  it('preserves explicitly supplied SDK top-p when app temperature is unset', async () => {
    const [request] = await captureModelRequests(
      { provider: 'openai-compatible', model: DEFAULT_AI_MODEL },
      { topP: 0.9 },
    )
    assert.equal(request?.temperature, undefined)
    assert.equal(request?.top_p, 0.9)
  })

  it('preserves the OpenAI adapter sampling restrictions for GPT-5', async () => {
    const [request] = await captureModelRequests(
      { provider: 'openai-compatible', model: 'gpt-5-mini', temperature: 0.35 },
      { topP: 0.9 },
    )
    assert.equal(request?.temperature, undefined)
    assert.equal(request?.top_p, undefined)
    assert.equal((request?.messages as { role: string }[])[0]?.role, 'developer')
  })

  it('omits unset temperature on a gateway model alias and disables reasoning', async () => {
    const [request] = await captureModelRequests({
      provider: 'litellm',
      model: 'research-model',
      apiKey: 'proxy-key',
      reasoningEffort: 'none',
    })
    const { model, messages, stream, ...options } = request!
    assert.deepEqual(options, { reasoning_effort: 'none' })
  })

  it('uses the native DeepSeek thinking switch to disable reasoning', async () => {
    const [request] = await captureModelRequests({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'none',
    })
    assert.deepEqual(request?.thinking, { type: 'disabled' })
    assert.equal(request?.reasoning_effort, undefined)
  })

  it('keeps Ollama anonymous with a custom URL even when an OpenAI environment key exists', async (t) => {
    const oldKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'environment-test-key'
    t.after(() => {
      if (oldKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = oldKey
    })
    const [request] = await captureModelRequests({
      provider: 'ollama',
      model: 'qwen3',
      apiBase: 'http://localhost:11434/custom/v1/',
    })
    assert.equal(request?.stream_options, undefined)
  })

  it('rejects a missing hosted API key without sending a request', async (t) => {
    const oldKey = process.env.OPENAI_API_KEY
    delete process.env.OPENAI_API_KEY
    t.after(() => {
      if (oldKey !== undefined) process.env.OPENAI_API_KEY = oldKey
    })
    const stream = streamText({
      model: getLanguageModel({
        provider: 'openai-compatible',
        model: 'gpt-4o-mini',
        fetch: async () => assert.fail('unexpected upstream request'),
      }),
      prompt: 'Test',
      onError() {},
    })
    const failures = (await Array.fromAsync(stream.fullStream)).filter(
      ({ type }) => type === 'error',
    )
    assert.equal(failures.length, 1)
    assert.ok(LoadAPIKeyError.isInstance(failures[0]?.error))
  })

  it('preserves tool result encoding and DeepSeek reasoning on the wire', async () => {
    const createdAt = '2026-12-03'
    const history: ThreadMessage[] = [
      { id: 'user', role: 'user', kind: 'initial', content: 'Find evidence', createdAt },
      {
        id: 'assistant',
        role: 'assistant',
        createdAt,
        parts: [
          { type: 'reasoning', text: 'Inspect the evidence.' },
          {
            type: 'tool_call',
            callId: 'first',
            toolName: 'write_report',
            input: {},
            status: 'interrupted',
          },
          {
            type: 'tool_call',
            callId: 'second',
            toolName: 'write_report',
            input: {},
            status: 'completed',
            outputSummary: {
              status: 'ok',
              message: 'Verified',
              toolResultPayload: { value: 'A "quote"' },
            },
          },
        ],
      },
      {
        id: 'synthetic',
        role: 'assistant',
        createdAt,
        parts: [
          {
            type: 'tool_call',
            callId: 'third',
            toolName: 'write_report',
            input: {},
            status: 'interrupted',
          },
        ],
      },
    ]
    for (const config of [
      { provider: 'openai-compatible', model: 'gpt-4o-mini' },
      { provider: 'openai-compatible', model: 'vendor/deepseek-v4-flash' },
      { provider: 'siliconflow', model: 'DeepSeek-V4-Flash' },
      { provider: 'deepseek', model: 'deepseek-v4-pro', temperature: 0.25 },
      { provider: 'openrouter', model: 'openai/gpt-4o-mini' },
    ] as const) {
      const isDeepSeek = config.model.toLowerCase().includes('deepseek')
      const messages = buildCoreMessagesFromThread({
        messages: history,
        isDeepSeek,
        mode: 'tools',
        dynamicContext: '',
      })
      const [body] = await captureModelRequests(config, { messages })
      assert.ok(Array.isArray(body?.messages))
      const toolResults = body.messages.filter(({ role }) => role === 'tool')
      assert.deepEqual(
        toolResults.map(({ tool_call_id }) => tool_call_id),
        ['first', 'second', 'third'],
      )
      assert.equal(toolResults[1].content, JSON.stringify(JSON.stringify({ value: 'A "quote"' })))
      assert.equal(JSON.parse(JSON.parse(toolResults[0].content)).status, 'interrupted')
      const assistants = body.messages.filter(({ role }) => role === 'assistant')
      assert.equal(assistants[0].tool_calls[0].function.arguments, '{}')
      assert.equal(
        assistants[0].reasoning_content,
        isDeepSeek ? 'Inspect the evidence.' : undefined,
      )
      assert.equal(assistants[1].reasoning_content, isDeepSeek ? '' : undefined)
      if ('temperature' in config) assert.equal(body.temperature, config.temperature)
    }
  })

  it('keeps the two existing instruct-model exceptions on legacy Completions', async () => {
    for (const config of [
      {
        provider: 'openai-compatible',
        model: 'gpt-3.5-turbo-instruct',
        url: 'https://api.openai.com/v1/completions',
      },
      {
        provider: 'openrouter',
        model: 'openai/gpt-3.5-turbo-instruct',
        url: 'https://openrouter.ai/api/v1/completions',
      },
    ] as const) {
      let requests = 0
      const result = streamText({
        model: getLanguageModel({
          ...config,
          apiKey: 'test-key',
          fetch: async (input, init) => {
            requests++
            assert.equal(String(input), config.url)
            const body = JSON.parse(String(init?.body))
            assert.equal(body.model, config.model)
            assert.equal(body.stream, true)
            assert.match(body.prompt, /Finish this sentence/)
            assert.equal(body.messages, undefined)
            const chunk = (text: string, finish_reason: string | null) => ({
              id: 'instruct',
              model: config.model,
              created: 1,
              choices: [{ index: 0, text, finish_reason }],
            })
            const data = [chunk('Done', null), chunk('.', 'stop')]
              .map((part) => `data: ${JSON.stringify(part)}\n\n`)
              .join('')
            return new Response(`${data}data: [DONE]\n\n`, {
              headers: { 'Content-Type': 'text/event-stream' },
            })
          },
        }),
        prompt: 'Finish this sentence',
      })
      let text = ''
      for await (const part of result.fullStream) {
        if (part.type === 'error') throw part.error
        if (part.type === 'text-delta') text += part.text
      }
      assert.equal(text, 'Done.', config.provider)
      assert.equal(requests, 1)
    }
  })

  it('retries a pre-stream 429 through the normal model entry point', async () => {
    const requests = await captureModelRequests(
      { provider: 'openai-compatible', model: DEFAULT_AI_MODEL },
      { retry: true },
    )
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0], requests[1])
  })
})
