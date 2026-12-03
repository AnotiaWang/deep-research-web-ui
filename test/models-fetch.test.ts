import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getModelsUrl, parseAiBaseUrl, parseModelsResponse } from '../app/utils/models-fetch.ts'

describe('AI model list URL', () => {
  it('normalizes trailing slashes and preserves the gateway path and query', () => {
    assert.equal(
      getModelsUrl('https://gateway.test/custom/v1///?tenant=demo#settings', 'openrouter'),
      'https://gateway.test/custom/v1/models?tenant=demo',
    )
    assert.equal(getModelsUrl('http://localhost:11434/', 'ollama'), 'http://localhost:11434/models')
  })

  it('sets provider-specific filters without leaving conflicting query parameters', () => {
    assert.equal(
      getModelsUrl('https://api.siliconflow.cn/v1/?sub_type=embedding', 'siliconflow'),
      'https://api.siliconflow.cn/v1/models?sub_type=chat',
    )
    assert.equal(
      getModelsUrl('https://api.302.ai/v1', '302-ai'),
      'https://api.302.ai/v1/models?llm=1&include_custom_models=1',
    )
  })

  it('requires an HTTP(S) URL without embedded credentials', () => {
    for (const url of ['', '/v1', 'ftp://gateway.test/v1', 'https://user:pass@gateway.test/v1']) {
      assert.equal(getModelsUrl(url, 'openai-compatible'), undefined)
    }
    assert.equal(parseAiBaseUrl('https://API.OPENAI.COM/v1/')?.hostname, 'api.openai.com')
    assert.notEqual(
      parseAiBaseUrl('https://api.openai.com.gateway.test/v1')?.hostname,
      'api.openai.com',
    )
  })
})

describe('AI model list parsing', () => {
  it('accepts all three envelopes, skips invalid entries, and deduplicates model IDs', () => {
    const entries = [
      { id: ' vendor/a ' },
      { model: 'b:latest' },
      { name: 'c' },
      'd',
      'd',
      {},
      null,
      4,
    ]
    for (const payload of [entries, { data: entries }, { models: entries }]) {
      assert.deepEqual(
        parseModelsResponse(payload)?.map(({ id }) => id),
        ['vendor/a', 'b:latest', 'c', 'd'],
      )
    }
  })

  it('distinguishes an empty result from an unrecognized response', () => {
    assert.deepEqual(parseModelsResponse({ data: [] }), [])
    assert.deepEqual(parseModelsResponse([null, { id: '' }]), [])
    assert.equal(parseModelsResponse({ data: { models: [] } }), undefined)
    assert.equal(parseModelsResponse('<html>Not a model list</html>'), undefined)
  })

  it('reads optional OpenRouter metadata and discards invalid values', () => {
    const models = parseModelsResponse({
      data: [
        {
          id: 'vendor/reasoning-model',
          context_length: 100_000,
          top_provider: { max_completion_tokens: 8192 },
          supported_parameters: ['reasoning', 'temperature', null],
        },
        {
          id: 'vendor/other-model',
          context_length: -1,
          top_provider: { max_completion_tokens: '8192' },
          supported_parameters: 'reasoning',
        },
      ],
    })
    assert.deepEqual(models?.[0], {
      id: 'vendor/reasoning-model',
      contextLength: 100_000,
      maxCompletionTokens: 8192,
      supportedParameters: ['reasoning', 'temperature'],
    })
    assert.deepEqual(models?.[1], {
      id: 'vendor/other-model',
      contextLength: undefined,
      maxCompletionTokens: undefined,
      supportedParameters: undefined,
    })
  })
})
