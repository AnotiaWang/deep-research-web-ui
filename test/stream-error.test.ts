import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { APICallError, RetryError } from 'ai'
import { throwAiError } from '../shared/utils/errors.ts'
import { getStreamErrorMessage } from '../shared/utils/stream-error.ts'

/** Shaped like the AI SDK's APICallError, which carries the key and gateway URL. */
function upstreamError(message: string, statusCode = 401) {
  return Object.assign(new Error(message), {
    url: 'http://gateway.internal/v1/chat/completions',
    statusCode,
    responseBody: JSON.stringify({ error: { message } }),
  })
}

describe('stream error messages', () => {
  it('reads client and server error payloads', () => {
    assert.equal(getStreamErrorMessage({ error: new Error('client failed') }), 'client failed')
    assert.equal(getStreamErrorMessage({ error: 'server failed' }), 'server failed')
    assert.equal(getStreamErrorMessage({ message: 'legacy server failed' }), 'legacy server failed')
    assert.equal(
      getStreamErrorMessage({ error: { message: 'serialized failed' } }),
      'serialized failed',
    )
  })

  it('replaces upstream API errors with their status instead of forwarding the body', () => {
    // Providers echo the rejected credential, and the gateway URL is internal.
    const error = upstreamError('Incorrect API key provided: Bearer sk-live-SECRET-9f3a')
    assert.equal(
      getStreamErrorMessage({ error }),
      'AI provider authentication failed. Check your API key (HTTP 401).',
    )
    assert.equal(
      getStreamErrorMessage({ error: upstreamError('boom', 503) }),
      'The AI provider request failed (HTTP 503).',
    )
  })

  it('keeps messages this project writes itself', () => {
    const truncated = 'Model output was truncated at the output token limit before valid JSON'
    assert.equal(getStreamErrorMessage({ error: new Error(truncated) }), truncated)
  })

  it('classifies nested HTTP statuses and never emits provider messages, params or credentials', (t) => {
    const key = 'arbitraryCredentialWithNoRecognisedPrefix'
    for (const [statusCode, code, label] of [
      [401, 'invalid_api_key', /authentication failed/i],
      [402, 'payment_required', /balance/i],
      [404, 'model_not_found', /model or endpoint/i],
      [413, 'large_body', /too large/i],
      [400, 'context_length_exceeded', /context is too large/i],
      [429, 'rate_limit', /rate limit/i],
      [400, 'unsupported_parameter', /request parameters/i],
    ] as const) {
      const api = new APICallError({
        message: `provider echoed ${key}`,
        statusCode,
        url: `https://private.example/?key=${key}`,
        requestBodyValues: { password: key },
        responseBody: JSON.stringify({ error: { code, param: key } }),
      })
      const retry = new RetryError({ message: key, reason: 'maxRetriesExceeded', errors: [api] })
      const message = getStreamErrorMessage({ error: new Error(key, { cause: retry }) })
      assert.match(message, label)
      assert.doesNotMatch(message, new RegExp(`${key}|private\\.example`))
      assert.match(
        getStreamErrorMessage({ error: { error: { code: statusCode, message: key } } }),
        new RegExp(`HTTP ${statusCode}`),
      )
    }
    const log = t.mock.method(console, 'error', () => {})
    assert.throws(() => throwAiError('test', upstreamError(key, 402)), /balance/i)
    assert.doesNotMatch(
      JSON.stringify(log.mock.calls.map(({ arguments: args }) => args)),
      new RegExp(`${key}|gateway\\.internal`),
    )
  })

  it('scrubs secrets that survive in ordinary text', () => {
    assert.ok(!getStreamErrorMessage({ error: 'token sk-abcdefghijklmnop leaked' }).includes('sk-'))
  })
})
