import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createOpenAI } from '@ai-sdk/openai'
import { APICallError, streamText, wrapLanguageModel } from 'ai'
import { createModelRetryMiddleware } from '../lib/ai/model-retry.ts'
import { sleepAbortable } from '../lib/core/rate-limit.ts'
import { MockLanguageModelV3, modelStream, modelText } from './helpers/mock-language-model.ts'

function failedResponse(status: number, headers?: HeadersInit) {
  return Response.json({ error: { message: 'Request failed' } }, { status, headers })
}

function completedResponse() {
  const common = {
    id: 'retry-test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test',
  }
  const chunks = [
    { ...common, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
    { ...common, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
}

function mockModel(
  respond: (attempt: number) => Response,
  options: Parameters<typeof createModelRetryMiddleware>[0] = {},
) {
  let requests = 0
  const delays: number[] = []
  const openai = createOpenAI({
    apiKey: 'test',
    fetch: async (input, init) => {
      assert.equal(String(input), 'https://api.openai.com/v1/chat/completions')
      assert.equal(JSON.parse(String(init?.body)).model, 'test')
      return respond(++requests)
    },
  })
  const model = wrapLanguageModel({
    model: openai.chat('test'),
    middleware: createModelRetryMiddleware({
      sleep: async (delay) => {
        delays.push(delay)
      },
      ...options,
    }),
  })
  return { model, delays, requests: () => requests }
}

async function read(model: ReturnType<typeof wrapLanguageModel>, abortSignal?: AbortSignal) {
  const chunks = []
  const result = streamText({ model, prompt: 'Test retry', abortSignal, onError() {} })
  for await (const chunk of result.fullStream) chunks.push(chunk)
  return chunks
}

describe('model rate-limit retry', () => {
  it('uses the Retry-After seconds and HTTP date before attempting another request', async () => {
    const now = Date.parse('Wed, 05 Dec 2035 10:00:00 GMT')
    const { model, delays, requests } = mockModel(
      (attempt) => {
        if (attempt === 1) {
          return failedResponse(429, { 'Retry-After': '7', 'retry-after-ms': '1000' })
        }
        if (attempt === 2) {
          return failedResponse(429, { 'Retry-After': new Date(now + 12_000).toUTCString() })
        }
        return completedResponse()
      },
      { now: () => now },
    )
    const chunks = await read(model)
    assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'))
    assert.deepEqual(delays, [7_000, 12_000])
    assert.equal(requests(), 3)
  })

  it('uses one bounded exponential-backoff budget for retryable HTTP failures', async () => {
    const { model, delays, requests } = mockModel((attempt) =>
      failedResponse(attempt === 1 ? 503 : 429, { 'Retry-After': 'invalid' }),
    )
    const chunks = await read(model)
    const failure = chunks.find((chunk) => chunk.type === 'error')?.error
    assert.ok(APICallError.isInstance(failure))
    assert.equal(failure.statusCode, 429)
    assert.deepEqual(delays, [2_000, 4_000])
    assert.equal(requests(), 3)
  })

  it('uses retry-after-ms and avoids retrying early when the hint exceeds the timer range', async () => {
    const { model, delays, requests } = mockModel((attempt) =>
      failedResponse(
        429,
        attempt === 1 ? { 'retry-after-ms': '350' } : { 'retry-after': '2147484' },
      ),
    )
    const chunks = await read(model)
    const failure = chunks.find((chunk) => chunk.type === 'error')?.error
    assert.ok(APICallError.isInstance(failure))
    assert.equal(failure.statusCode, 429)
    assert.deepEqual(delays, [350])
    assert.equal(requests(), 2)
  })

  it('cancels a wait and prevents another request', async () => {
    const controller = new AbortController()
    const waiting = Promise.withResolvers<void>()
    const { model, requests } = mockModel(() => failedResponse(429, { 'Retry-After': '15' }), {
      sleep: (delay, signal) => {
        waiting.resolve()
        return sleepAbortable(delay, signal)
      },
    })

    const response = read(model, controller.signal)
    await waiting.promise
    controller.abort()
    await response

    assert.equal(requests(), 1)
  })

  it('does not start a new request after a stream has returned some output', async () => {
    let requests = 0
    const error = new APICallError({
      message: 'Rate limit in stream',
      url: 'https://llm.example.com/v1',
      requestBodyValues: {},
      statusCode: 429,
    })
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({
        async doStream() {
          requests++
          return modelStream([...modelText('partial output'), { type: 'error', error }])
        },
      }),
      middleware: createModelRetryMiddleware(),
    })
    const chunks = await read(model)
    assert.ok(chunks.some((chunk) => chunk.type === 'text-delta'))
    assert.equal(chunks.find((chunk) => chunk.type === 'error')?.error, error)
    assert.equal(requests, 1)
  })
})
