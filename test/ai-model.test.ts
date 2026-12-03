import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { generateFeedback } from '../lib/core/feedback.ts'
import { getAiProviderError, getApiBase, isAiApiKeyRequired } from '../shared/utils/ai-model.ts'

it('resolves Zod 3 inside legacy AI SDK packages and Zod 4 in current consumers', () => {
  const require = createRequire(import.meta.url)
  assert.match(require('zod/package.json').version, /^4\./)
  const zodVersionFor = (name: string): string =>
    createRequire(require.resolve(name))('zod/package.json').version

  for (const name of [
    'ai',
    '@ai-sdk/openai',
    '@ai-sdk/deepseek',
    '@ai-sdk/ui-utils',
    '@openrouter/ai-sdk-provider',
  ]) {
    assert.match(zodVersionFor(name), /^3\./, name)
  }
  for (const name of ['@modelcontextprotocol/sdk/client/index.js', '@tavily/core']) {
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

describe('feedback streaming through AI SDK providers', () => {
  const reasoning = 'Check the research scope.'
  const questions = ['Which year should the research cover?']
  const completion = JSON.stringify({ questions })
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
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      deltas: [{ reasoning }, { content: completion }],
    },
  ] as const

  for (const { provider, model, url, deltas } of providers) {
    it(`validates and streams reasoning and feedback through ${provider}`, async () => {
      const chunk = (delta: object, finishReason: 'stop' | null = null) =>
        `data: ${JSON.stringify({
          id: 'feedback',
          created: 0,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`

      let requests = 0
      const events = []
      for await (const event of generateFeedback({
        query: 'Compare renewable energy adoption',
        language: 'en',
        aiConfig: {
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
      })) {
        events.push(event)
      }

      assert.equal(requests, 1)
      assert.deepEqual(
        events.filter((event) => event.type === 'error' || event.type === 'bad-end'),
        [],
      )
      assert.equal(
        events
          .flatMap((event) => (event.type === 'reasoning' ? [event.delta] : []))
          .join('')
          .trim(),
        reasoning,
      )
      assert.deepEqual(events.at(-1), { type: 'object', value: { questions } })
    })
  }
})
