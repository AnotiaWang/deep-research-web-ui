import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'
import type { FinishReason, TextStreamPart, ToolSet } from 'ai'
import { parseStreamingJson, structuredOutputError } from '../shared/utils/json.ts'

type StreamPart = TextStreamPart<ToolSet>

function text(text: string): StreamPart {
  return { type: 'text-delta', id: 'text', text }
}

function reasoning(text: string): StreamPart {
  return { type: 'reasoning-delta', id: 'reasoning', text }
}

async function* streamText(parts: string[]): AsyncGenerator<StreamPart> {
  for (const part of parts) {
    yield text(part)
  }
}

async function* finishedStream(
  parts: StreamPart[],
  finishReason: FinishReason,
): AsyncGenerator<StreamPart> {
  yield* parts
  yield {
    type: 'finish',
    finishReason,
    rawFinishReason: finishReason,
    totalUsage: {
      inputTokens: 10,
      outputTokens: 1,
      totalTokens: 11,
      inputTokenDetails: {
        noCacheTokens: 10,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokenDetails: { textTokens: 1, reasoningTokens: undefined },
    },
  }
}

describe('parseStreamingJson', () => {
  const schema = z.object({
    questions: z.array(z.string()),
  })

  it('accepts an explicit empty questions array as valid', async () => {
    const events = []
    for await (const event of parseStreamingJson(
      streamText(['{"questions":[]}']),
      schema,
      (value) => Array.isArray(value.questions) && value.questions.length === 0,
    )) {
      events.push(event)
    }

    assert.deepEqual(events, [{ type: 'object', value: { questions: [] } }])
  })

  it('returns bad-end when JSON parses but never satisfies isValid', async () => {
    const events = []
    for await (const event of parseStreamingJson(streamText(['{}']), schema, (value) =>
      Array.isArray(value.questions),
    )) {
      events.push(event)
    }

    assert.equal(events.length, 1)
    assert.equal(events[0]?.type, 'bad-end')
  })

  it('returns bad-end for invalid JSON', async () => {
    const events = []
    for await (const event of parseStreamingJson(streamText(['not-json']), schema, (value) =>
      Array.isArray(value.questions),
    )) {
      events.push(event)
    }

    assert.equal(events[0]?.type, 'bad-end')
  })

  it('coalesces a burst of small deltas and flushes the complete fenced JSON', async (t) => {
    t.mock.method(performance, 'now', () => 0)
    const value = { questions: ['A long question? '.repeat(100)] }
    const text = '```json\n' + JSON.stringify(value) + '\n```'
    const events = await Array.fromAsync(
      parseStreamingJson(streamText([...text]), schema, (value) => Array.isArray(value.questions)),
    )

    assert.deepEqual(events, [{ type: 'object', value }])
  })

  it('updates during a continuing stream and flushes the tail without waiting', async (t) => {
    let now = 0
    t.mock.method(performance, 'now', () => now)
    async function* chunks(): AsyncGenerator<StreamPart> {
      yield text('{"questions":["first')
      now = 25
      yield text(' second')
      now = 50
      yield text(' third')
      now = 55
      yield text(' fourth"]}')
    }
    const events = await Array.fromAsync(
      parseStreamingJson(chunks(), schema, (value) => Array.isArray(value.questions)),
    )

    assert.deepEqual(events, [
      { type: 'object', value: { questions: ['first'] } },
      { type: 'object', value: { questions: ['first second third'] } },
      { type: 'object', value: { questions: ['first second third fourth'] } },
    ])
  })

  it('passes reasoning and errors through immediately while text is pending', async (t) => {
    t.mock.method(performance, 'now', () => 0)
    async function* chunks(): AsyncGenerator<StreamPart> {
      yield text('{')
      yield text('"questions":[')
      yield reasoning('Thinking')
      yield { type: 'error', error: new Error('upstream failed') }
      assert.fail('The consumer must be able to stop at the error without pulling more data')
    }
    const events = parseStreamingJson(chunks(), schema, (value) => Array.isArray(value.questions))

    assert.deepEqual((await events.next()).value, { type: 'reasoning', delta: 'Thinking' })
    assert.deepEqual((await events.next()).value, { type: 'error', message: 'upstream failed' })
    await events.return()
  })

  it('does not forward an upstream API error body to the client', async () => {
    // The SSE handlers stream this message verbatim, and providers echo the rejected key.
    async function* chunks(): AsyncGenerator<StreamPart> {
      yield {
        type: 'error',
        error: Object.assign(new Error('Incorrect API key provided: Bearer sk-live-SECRET'), {
          url: 'http://gateway.internal/v1/chat/completions',
          statusCode: 401,
          responseBody: '{"error":"Bearer sk-live-SECRET"}',
        }),
      }
      assert.fail('The consumer stops at the error')
    }
    const events = parseStreamingJson(chunks(), schema, () => true)
    const event = (await events.next()).value as { type: string; message: string }
    assert.equal(event.message, 'AI provider authentication failed. Check your API key (HTTP 401).')
    await events.return()
  })

  it('propagates upstream cancellation without flushing buffered text', async (t) => {
    t.mock.method(performance, 'now', () => 0)
    const abort = new DOMException('Cancelled', 'AbortError')
    let closed = false
    async function* chunks(): AsyncGenerator<StreamPart> {
      try {
        yield text('{')
        yield text('"questions":["pending"]}')
        throw abort
      } finally {
        closed = true
      }
    }
    const events = parseStreamingJson(chunks(), schema, (value) => Array.isArray(value.questions))

    await assert.rejects(events.next(), (error) => error === abort)
    assert.equal(closed, true)
  })

  it('closes the upstream iterator when the consumer stops after an update', async () => {
    let closed = false
    async function* chunks(): AsyncGenerator<StreamPart> {
      try {
        yield text('{"questions":[]}')
        assert.fail('Stopped consumers must not pull more data')
      } finally {
        closed = true
      }
    }
    const events = parseStreamingJson(chunks(), schema, (value) => Array.isArray(value.questions))

    assert.equal((await events.next()).value?.type, 'object')
    await events.return()
    assert.equal(closed, true)
  })

  it('reports truncation when reasoning exhausts the output limit before any content', async () => {
    const events = await Array.fromAsync(
      parseStreamingJson(finishedStream([reasoning('Thinking...')], 'length'), schema, (value) =>
        Array.isArray(value.questions),
      ),
    )

    assert.deepEqual(events, [
      { type: 'reasoning', delta: 'Thinking...' },
      { type: 'bad-end', rawText: '', finishReason: 'length' },
    ])
    assert.match(structuredOutputError(events[1] as { finishReason?: string }), /truncated/)
  })

  it('rejects truncated JSON even when the repaired prefix looks valid', async (t) => {
    t.mock.method(performance, 'now', () => 0)
    const events = await Array.fromAsync(
      parseStreamingJson(
        finishedStream([text('{"questions":["cut off')], 'length'),
        schema,
        (value) => Array.isArray(value.questions),
      ),
    )

    assert.deepEqual(events.at(-1), {
      type: 'bad-end',
      rawText: '{"questions":["cut off',
      finishReason: 'length',
    })
  })

  it('accepts valid JSON that finished normally', async () => {
    const events = await Array.fromAsync(
      parseStreamingJson(finishedStream([text('{"questions":["a"]}')], 'stop'), schema, (value) =>
        Array.isArray(value.questions),
      ),
    )

    assert.deepEqual(events, [{ type: 'object', value: { questions: ['a'] } }])
  })

  it('keeps the generic message for invalid output that was not truncated', () => {
    assert.equal(structuredOutputError({ finishReason: 'stop' }), 'Invalid structured output')
    assert.equal(structuredOutputError({}), 'Invalid structured output')
  })
})
