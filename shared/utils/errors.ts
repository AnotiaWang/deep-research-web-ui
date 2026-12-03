import {
  APICallError,
  InvalidResponseDataError,
  JSONParseError,
  LoadAPIKeyError,
  RetryError,
  TypeValidationError,
} from 'ai'

type UpstreamError = {
  statusCode?: unknown
  status?: unknown
  code?: unknown
  type?: unknown
  message?: unknown
  cause?: unknown
  error?: unknown
  data?: unknown
  response?: unknown
  responseBody?: unknown
}

/** Treat upstream strings as classification input only. Even an unprefixed key may be echoed. */
export function classifyAiProviderError(error: unknown) {
  const pending = [error]
  let status: number | undefined
  let upstream = false
  let contextTooLong = false
  let unsupportedParameter = false
  let modelNotFound = false
  for (let index = 0; index < pending.length && index < 12; index++) {
    const current = pending[index]
    if (typeof current !== 'object' || current === null) continue
    if (RetryError.isInstance(current)) {
      upstream = true
      pending.push(current.lastError)
      continue
    }
    if (LoadAPIKeyError.isInstance(current))
      return { status, message: 'AI provider API key is missing. Configure your API key.' }
    const value: UpstreamError = current
    const code = typeof value.code === 'string' ? value.code.toLowerCase() : ''
    for (const candidate of [value.statusCode, value.status, value.code]) {
      if (
        (typeof candidate === 'number' || typeof candidate === 'string') &&
        /^[45]\d{2}$/.test(String(candidate))
      ) {
        status ??= Number(candidate)
        break
      }
    }
    upstream ||=
      APICallError.isInstance(current) ||
      InvalidResponseDataError.isInstance(current) ||
      JSONParseError.isInstance(current) ||
      TypeValidationError.isInstance(current) ||
      typeof value.responseBody === 'string' ||
      value.type === 'error' ||
      typeof value.error === 'object'
    const message = typeof value.message === 'string' ? value.message.slice(0, 1_000) : ''
    contextTooLong ||=
      /^(?:context_length_exceeded|context_window_exceeded|input_too_long|prompt_too_long)$/.test(
        code,
      ) ||
      /maximum context length|context (?:length|window).{0,40}(?:exceed|too long)|(?:prompt|input) (?:is )?too long/i.test(
        message,
      )
    unsupportedParameter ||=
      /^unsupported_(?:parameter|value)$/.test(code) ||
      /(?:unsupported|unknown|unrecognized) (?:parameter|argument|field)/i.test(message)
    modelNotFound ||= /^(?:model_not_found|invalid_model)$/.test(code)
    if (typeof value.responseBody === 'string' && value.responseBody.length <= 16_384) {
      try {
        pending.push(JSON.parse(value.responseBody))
      } catch {
        // Only structured upstream details can contribute an error code.
      }
    }
    for (const nested of [value.error, value.data, value.cause, value.response])
      if (typeof nested === 'object' && nested !== null && !pending.includes(nested))
        pending.push(nested)
  }
  if (!upstream && status === undefined) return
  const suffix = status === undefined ? '' : ` (HTTP ${status})`
  let message: string
  if (status === 401) message = 'AI provider authentication failed. Check your API key'
  else if (status === 402)
    message = 'AI provider balance is insufficient. Check billing and credits'
  else if (status === 403)
    message = 'AI provider access denied. Check the key and model permissions'
  else if (status === 404 || ((status === 400 || status === undefined) && modelNotFound))
    message = 'AI model or endpoint was not found. Check the model ID, API base and protocol'
  else if (
    status === 413 ||
    ((status === 400 || status === 422 || status === undefined) && contextTooLong)
  )
    message = 'AI request or context is too large. Shorten the input or conversation history'
  else if (status === 429) message = 'AI provider rate limit reached. Retry after a short delay'
  else if (status === 400 || status === 422 || (status === undefined && unsupportedParameter))
    message =
      'AI provider rejected the request parameters. Check model, reasoning and tool settings'
  else message = 'The AI provider request failed'
  return { status, message: `${message}${suffix}.` }
}

/** Log and throw only fixed messages for upstream failures. */
export function throwAiError(operation: string, error: unknown): never {
  const failure = classifyAiProviderError(error)
  if (failure) {
    console.error(`[${operation}] ${failure.message}`)
    throw new Error(failure.message)
  }
  throw error
}
