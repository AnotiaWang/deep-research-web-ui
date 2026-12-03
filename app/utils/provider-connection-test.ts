import { EXA_API_BASE } from '~~/lib/core/exa-search'
import { KEENABLE_API_BASE } from '~~/lib/core/keenable-search'
import { resolveWebSearchApiBase, TAVILY_API_BASE } from '~~/lib/core/web-search'
import type { ConfigAi, ConfigWebSearch } from '~~/shared/types/config'
import { abortable, isTimeoutError, throwIfAborted } from '~~/shared/utils/abort'
import { getApiBase, isAiApiKeyRequired } from '~~/shared/utils/ai-model'
import { getModelsUrl, parseAiBaseUrl, parseModelsResponse } from '~/utils/models-fetch'

const HTTP_ERRORS = {
  401: 'unauthorized',
  402: 'paymentRequired',
  403: 'forbidden',
  429: 'rateLimited',
} as const

export type ConnectionTestFailure = {
  code:
    | (typeof HTTP_ERRORS)[keyof typeof HTTP_ERRORS]
    | 'missingFields'
    | 'invalidBase'
    | 'cancelled'
    | 'timeout'
    | 'unsupported'
    | 'networkOrCors'
    | 'invalidResponse'
    | 'httpError'
  status?: number
}

const fail = (code: ConnectionTestFailure['code'], status?: number) =>
  ({ ok: false, code, status }) as const

async function probe<T>(
  url: string,
  init: RequestInit,
  parse: (payload: unknown) => T | undefined,
  signal: AbortSignal,
  request: typeof fetch,
) {
  try {
    throwIfAborted(signal)
    const response = await abortable(request(url, { ...init, signal }), signal)
    if (!response.ok) {
      const code = HTTP_ERRORS[response.status as keyof typeof HTTP_ERRORS] ?? 'httpError'
      return fail(code, response.status)
    }

    const value = parse(await abortable(response.json(), signal))
    throwIfAborted(signal)
    return value === undefined ? fail('invalidResponse') : ({ ok: true, value } as const)
  } catch (error) {
    if (signal.aborted) return fail(isTimeoutError(signal.reason) ? 'timeout' : 'cancelled')
    return fail(error instanceof SyntaxError ? 'invalidResponse' : 'networkOrCors')
  }
}

function bearer(apiKey?: string) {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined
}

export function listAiModels(
  url: string,
  apiKey: string | undefined,
  signal: AbortSignal,
  request = fetch,
) {
  return probe(url, { headers: bearer(apiKey) }, parseModelsResponse, signal, request)
}

export async function testAiConnection(ai: ConfigAi, signal: AbortSignal, request = fetch) {
  const url = getModelsUrl(getApiBase(ai), ai.provider)
  if (!url) return fail('invalidBase')
  const apiKey = ai.apiKey?.trim()
  if (!apiKey && isAiApiKeyRequired(ai.provider)) return fail('missingFields')
  return listAiModels(url, apiKey, signal, request)
}

const TEST_QUERY = 'example.com'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export async function testSearchConnection(
  { provider, apiKey, apiBase, googlePseId }: ConfigWebSearch,
  signal: AbortSignal,
  request = fetch,
) {
  const key = apiKey?.trim()
  const run = (
    url: string,
    init: RequestInit,
    isResponse: (data: Record<string, unknown>) => boolean = (data) => Array.isArray(data.results),
  ) =>
    probe(
      url,
      { ...init, redirect: 'error' },
      (payload) => {
        const data = asRecord(payload)
        if (data && !data.error && data.success !== false && isResponse(data)) return true
      },
      signal,
      request,
    )
  const post = (body: object, headers?: Record<string, string>): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ query: TEST_QUERY, ...body }),
  })

  switch (provider) {
    case 'tavily':
      if (!key) return fail('missingFields')
      return run(
        `${TAVILY_API_BASE}/search`,
        post({ max_results: 1, search_depth: 'basic' }, bearer(key)),
      )
    case 'firecrawl':
    case 'crw': {
      const customBase = apiBase?.trim()
      if (!customBase && !key) return fail('missingFields')
      const url = parseAiBaseUrl(resolveWebSearchApiBase(provider, customBase) ?? '')
      if (!url) return fail('invalidBase')
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/v2/search`
      url.hash = ''
      return run(
        url.href,
        post({ limit: 1 }, bearer(key)),
        (data) => data.success === true && !!asRecord(data.data),
      )
    }
    case 'google-pse': {
      const cx = googlePseId?.trim()
      if (!key || !cx) return fail('missingFields')
      const params = new URLSearchParams({ key, cx, q: TEST_QUERY, num: '1' })
      return run(
        `https://www.googleapis.com/customsearch/v1?${params}`,
        {},
        (data) => Array.isArray(data.items) || data.kind === 'customsearch#search',
      )
    }
    case 'youcom': {
      const url = key ? 'https://ydc-index.io/v1/search' : 'https://api.you.com/v1/agents/search'
      const params = new URLSearchParams({ query: TEST_QUERY, count: '1' })
      return run(
        `${url}?${params}`,
        { headers: { Accept: 'application/json', ...(key && { 'X-API-Key': key }) } },
        (data) => !!asRecord(data.results),
      )
    }
    case 'serply': {
      if (!key) return fail('missingFields')
      const params = new URLSearchParams({ q: TEST_QUERY, num: '1' })
      return run(`https://api.serply.io/v1/search?${params}`, {
        headers: { 'X-Api-Key': key, Accept: 'application/json' },
      })
    }
    case 'keenable':
      return run(
        `${KEENABLE_API_BASE}/search${key ? '' : '/public'}`,
        post({ max_results: 1 }, key ? { 'X-API-Key': key } : { 'X-Keenable-Title': 'deepfolio' }),
      )
    case 'exa':
      if (!key) return fail('missingFields')
      return run(`${EXA_API_BASE}/search`, post({ numResults: 1 }, { 'x-api-key': key }))
    case 'parallel':
      return fail('unsupported')
  }
}
