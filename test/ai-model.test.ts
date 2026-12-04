import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { LoadAPIKeyError, Output, streamText, tool, type ModelMessage } from 'ai'
import { z } from 'zod'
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
  parseAiProtocol,
  resolveAiProtocol,
  supportsResponsesProtocol,
} from '../shared/utils/ai-model.ts'
import {
  DEFAULT_AI_MODEL,
  getAiModelSettings,
  parseAiTemperature,
} from '../shared/utils/ai-model-settings.ts'
import { mockResponsesStream } from './helpers/openai-responses-stream.ts'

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

it('opts into Responses only for current official models or explicitly supported providers', () => {
  const defaultConfig = { provider: 'openai-compatible', model: 'gpt-6-luna' } as const
  for (const value of [undefined, '', 'invalid', false, 'auto'])
    assert.equal(parseAiProtocol(value), 'auto')
  assert.equal(parseAiProtocol('responses'), 'responses')
  assert.equal(parseAiProtocol('chat-completions'), 'chat-completions')
  for (const model of [
    'o3-pro',
    'o3-pro-2025-06-10',
    'gpt-5-mini',
    'gpt-6.1-terra',
    'codex-mini-latest',
  ]) {
    for (const apiBase of [undefined, '', 'https://api.openai.com', 'https://api.openai.com/v1/'])
      assert.equal(resolveAiProtocol({ ...defaultConfig, model, apiBase }), 'responses')
  }
  for (const apiBase of [
    'https://api.openai.com.example/v1',
    'https://proxy.example/api.openai.com/v1',
    'https://api.openai.com@proxy.example/v1',
    'https://user@api.openai.com/v1',
    'http://api.openai.com/v1',
    'https://api.openai.com:3000/v1',
    'not a URL',
  ])
    assert.equal(resolveAiProtocol({ ...defaultConfig, apiBase }), 'chat-completions')
  for (const model of ['gpt-4o', 'o3-mini', 'openai/gpt-6-luna', 'gpt-60', 'codexical']) {
    assert.equal(resolveAiProtocol({ ...defaultConfig, model }), 'chat-completions')
  }
  for (const [provider, supported] of [
    ['openai-compatible', true],
    ['litellm', true],
    ['302-ai', true],
    ['requesty', true],
    ['openrouter', true],
    ['siliconflow', false],
    ['deepseek', false],
    ['ollama', false],
  ] as const) {
    const config = { ...defaultConfig, provider, apiBase: 'https://gateway.example/v1' }
    assert.equal(supportsResponsesProtocol(provider), supported)
    assert.equal(resolveAiProtocol(config), 'chat-completions')
    assert.equal(resolveAiProtocol({ ...config, protocol: 'chat-completions' }), 'chat-completions')
    assert.equal(
      resolveAiProtocol({ ...config, protocol: 'responses' }),
      supported ? 'responses' : 'chat-completions',
    )
  }
})

it('sends the stateless Responses request, attribution and non-strict schema for each adapter', async (t) => {
  const originalKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'not-for-litellm'
  t.after(() => {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = originalKey
  })
  for (const [provider, model, apiBase, endpoint] of [
    [
      'openai-compatible',
      'gpt-6-luna',
      'https://api.openai.com/',
      'https://api.openai.com/v1/responses',
    ],
    ['litellm', 'gpt-5-mini', undefined, 'http://localhost:4000/v1/responses'],
    ['302-ai', 'codex-mini-latest', undefined, 'https://api.302.ai/v1/responses'],
    [
      'requesty',
      'openai-responses/gpt-5-mini',
      undefined,
      'https://router.requesty.ai/v1/responses',
    ],
    [
      'openrouter',
      'openai/gpt-5-mini',
      'https://test-gateway.example/api/v1/',
      'https://test-gateway.example/api/v1/responses',
    ],
  ] as const) {
    const result = streamText({
      model: getLanguageModel({
        provider,
        model,
        apiBase,
        protocol: 'responses',
        reasoningEffort: 'high',
        apiKey: provider === 'litellm' ? undefined : 'provider-credential',
        fetch: async (input, init) => {
          assert.equal(String(input), endpoint)
          const headers = new Headers(init?.headers)
          assert.equal(
            headers.get('Authorization'),
            provider === 'litellm' ? null : 'Bearer provider-credential',
          )
          const attributed = provider === 'requesty' || provider === 'openrouter'
          assert.equal(
            headers.get('HTTP-Referer'),
            attributed ? 'https://deep-research.ataw.top' : null,
          )
          assert.equal(headers.get('X-Title'), attributed ? 'DeepFolio' : null)
          assert.equal(
            headers.get('X-OpenRouter-Title'),
            provider === 'openrouter' ? 'DeepFolio' : null,
          )
          const body = JSON.parse(String(init?.body))
          assert.equal(body.model, model)
          assert.equal(body.store, false)
          assert.deepEqual(body.include, ['reasoning.encrypted_content'])
          assert.deepEqual(body.reasoning, { effort: 'high', summary: 'auto' })
          assert.equal(body.max_output_tokens, 900)
          assert.equal(body.tools[0].strict, false)
          assert.equal(body.text.format.strict, false)
          for (const forbidden of [
            'messages',
            'max_tokens',
            'max_completion_tokens',
            'previous_response_id',
            'conversation',
          ])
            assert.ok(!(forbidden in body), forbidden)
          assert.ok(body.input.every(({ type }: { type: string }) => type !== 'item_reference'))
          return mockResponsesStream(model, {
            type: 'message',
            id: 'msg_answer',
            text: '{"answer":"Done"}',
          })
        },
      }),
      prompt: 'Answer',
      maxOutputTokens: 900,
      tools: { lookup: tool({ inputSchema: z.object({ query: z.string().optional() }) }) },
      output: Output.object({ schema: z.object({ answer: z.string() }) }),
      providerOptions: {
        openai: { store: true, previousResponseId: 'resp_old', conversation: 'conv_old' },
      },
    })
    for await (const part of result.fullStream) if (part.type === 'error') throw part.error
    assert.deepEqual(await result.warnings, [])
    assert.deepEqual(await result.output, { answer: 'Done' })
  }
})

it('sends Responses reasoning options without SDK warnings for gateway and non-reasoning models', async () => {
  for (const { model, reasoningEffort, expectedReasoning } of [
    {
      model: 'group/deepseek-v4.1-flash',
      reasoningEffort: 'high' as const,
      expectedReasoning: { effort: 'high', summary: 'auto' },
    },
    {
      model: 'group/deepseek-v4.1-flash',
      reasoningEffort: 'none' as const,
      expectedReasoning: { effort: 'none' },
    },
    {
      model: 'group/deepseek-v4.1-flash',
      reasoningEffort: undefined,
      expectedReasoning: undefined,
    },
    {
      model: 'gpt-4o',
      reasoningEffort: undefined,
      expectedReasoning: undefined,
    },
  ]) {
    let body: Record<string, unknown> | undefined
    const result = streamText({
      model: getLanguageModel({
        provider: 'openai-compatible',
        model,
        apiBase: 'https://gateway.example/v1',
        protocol: 'responses',
        reasoningEffort,
        apiKey: 'provider-credential',
        fetch: async (_input, init) => {
          body = JSON.parse(String(init?.body))
          return mockResponsesStream(model, {
            type: 'message',
            id: 'msg_answer',
            text: 'Done',
          })
        },
      }),
      prompt: 'Answer',
    })
    for await (const part of result.fullStream) if (part.type === 'error') throw part.error
    assert.deepEqual(
      body?.reasoning,
      expectedReasoning,
      `${model} (${reasoningEffort ?? 'default'})`,
    )
    assert.deepEqual(await result.warnings, [], `${model} (${reasoningEffort ?? 'default'})`)
  }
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
            if (provider === 'openrouter') assert.equal(body.include_reasoning, undefined)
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
  options?: {
    retry?: boolean
    cap?: number
    topP?: number
    messages?: ModelMessage[]
    tools?: boolean
  },
) {
  const requests: Record<string, unknown>[] = []
  const apiKey = config.apiKey ?? (isAiApiKeyRequired(config.provider) ? 'test-key' : undefined)
  const result = streamText({
    model: getLanguageModel({
      ...config,
      protocol: config.protocol ?? 'chat-completions',
      apiKey,
      fetch: async (input, init) => {
        assert.equal(String(input), `${getApiBase(config).replace(/\/$/, '')}/chat/completions`)
        const headers = new Headers(init?.headers)
        assert.equal(headers.get('authorization'), apiKey ? `Bearer ${apiKey}` : null)
        if (config.provider === 'openrouter' || config.provider === 'requesty') {
          assert.equal(headers.get('HTTP-Referer'), 'https://deep-research.ataw.top')
          assert.equal(headers.get('X-Title'), 'DeepFolio')
          assert.equal(
            headers.get('X-OpenRouter-Title'),
            config.provider === 'openrouter' ? 'DeepFolio' : null,
          )
        }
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
    ...(options?.tools && { tools: { write_report: tool({ inputSchema: z.object({}) }) } }),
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
      expected: { reasoning_effort: 'max', max_tokens: 4_096 },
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
      assert.equal(messages[0].role, 'system')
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

  it('only applies legacy Chat role, token and sampling rules to the matching bare model IDs', async () => {
    for (const model of [
      'openai/gpt-4o-mini',
      'openai/gpt-4.1',
      'openai/gpt-6-luna',
      'other-model',
    ]) {
      const [body] = await captureModelRequests(
        { provider: 'openai-compatible', model, temperature: 0.35 },
        { cap: 500, topP: 0.9 },
      )
      assert.equal(body?.temperature, 0.35, model)
      assert.equal(body.top_p, 0.9, model)
      assert.equal(body.max_tokens, 500, model)
      assert.equal(body.max_completion_tokens, undefined, model)
      assert.equal(body.messages[0].role, 'system', model)
    }
    const [body] = await captureModelRequests(
      { provider: 'openai-compatible', model: 'o4-mini', temperature: 0.35 },
      { cap: 500, topP: 0.9 },
    )
    assert.equal(body?.temperature, undefined)
    assert.equal(body.top_p, undefined)
    assert.equal(body.max_completion_tokens, 500)
    assert.equal(body.messages[0].role, 'developer')
  })

  it('sends SiliconFlow thinking switches separately from the documented numeric effort models', async () => {
    for (const [model, effort, enableThinking, reasoningEffort] of [
      ['deepseek-ai/DeepSeek-V4-Flash', 'none', false, undefined],
      ['Pro/zai-org/GLM-5.2', 'low', true, 'high'],
      ['Pro/zai-org/GLM-5.2', 'xhigh', true, 'max'],
      ['Qwen/Qwen3-30B-A3B-Thinking-2507', 'medium', true, undefined],
      ['moonshotai/Kimi-K2.7-Code', 'none', false, undefined],
      ['Qwen/Qwen3-30B-A3B-Base', 'high', undefined, undefined],
    ] as const) {
      const [body] = await captureModelRequests({
        provider: 'siliconflow',
        model,
        reasoningEffort: effort,
      })
      assert.equal(body?.enable_thinking, enableThinking, model)
      assert.equal(body?.reasoning_effort, reasoningEffort, model)
    }
    for (const model of [
      'anthropic/claude-sonnet-4-6',
      'google/gemini-3-pro',
      'Qwen/Qwen3-32B',
      'deepseek-reasoner',
    ]) {
      const [body] = await captureModelRequests({
        provider: '302-ai',
        model,
        reasoningEffort: 'high',
      })
      assert.equal(body?.reasoning_effort, 'high', model)
    }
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
        id: 'previous',
        role: 'assistant',
        createdAt,
        parts: [
          { type: 'reasoning', text: 'Prior reasoning without a call.' },
          { type: 'text', markdown: 'Prior answer.' },
        ],
      },
      { id: 'followup', role: 'user', kind: 'followup', content: 'Verify it', createdAt },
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
      const { reasoningReplay } = getAiModelSettings(config)
      const messages = buildCoreMessagesFromThread({
        messages: history,
        reasoningReplay,
        mode: 'tools',
        dynamicContext: '',
      })
      const [body] = await captureModelRequests(config, { messages, tools: true })
      assert.ok(Array.isArray(body?.messages))
      const toolResults = body.messages.filter(({ role }) => role === 'tool')
      assert.deepEqual(
        toolResults.map(({ tool_call_id }) => tool_call_id),
        ['first', 'second', 'third'],
      )
      assert.equal(toolResults[1].content, JSON.stringify(JSON.stringify({ value: 'A "quote"' })))
      assert.equal(JSON.parse(JSON.parse(toolResults[0].content)).status, 'interrupted')
      const assistants = body.messages.filter(({ role }) => role === 'assistant')
      assert.equal(assistants[1].tool_calls[0].function.arguments, '{}')
      assert.equal(
        assistants[0].reasoning_content,
        reasoningReplay === 'all' ? 'Prior reasoning without a call.' : undefined,
      )
      assert.equal(
        assistants[1].reasoning_content,
        reasoningReplay ? 'Inspect the evidence.' : undefined,
      )
      assert.equal(assistants[2].reasoning_content, reasoningReplay ? '' : undefined)
      if ('temperature' in config) assert.equal(body.temperature, config.temperature)
      const [withoutTools] = await captureModelRequests(config, { messages })
      assert.ok(
        withoutTools?.messages.every(
          (message: Record<string, unknown>) => !('reasoning_content' in message),
        ),
      )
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
