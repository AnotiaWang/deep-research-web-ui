import { AsyncLocalStorage } from 'node:async_hooks'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import project from '../../public/version.json' with { type: 'json' }
import { buildSearchFilters, type WebSearchFunction } from '~~/lib/core/web-search'
import { searchConstraintsSchema, resolveSearchPlan } from '~~/shared/utils/search-plan'
import { abortable, throwIfAborted } from '~~/shared/utils/abort'
import type { WebSearchResult } from '~~/shared/types/types'

/**
 * WebRouter search and page reading through a WebRouter MCP server the operator runs,
 * e.g. `uvx --from "webrouter[mcp]" web-router-mcp --transport http`.
 *
 * The server routes each call to a backend it holds a key for, or to its keyless
 * backends when it holds none. Keys live in the server's own environment; this
 * adapter only sends the optional bearer token (`WEB_ROUTER_MCP_TOKEN` on the server).
 * Ref: https://docs.webrouter.net/mcp-server
 */
export const WEBROUTER_DEFAULT_MCP_URL = 'http://127.0.0.1:8000/mcp'
const timeoutMs = 60_000
const maxResponseBytes = 2 * 1024 * 1024
const documentSchema = z.object({
  url: z.string(),
  title: z.string().nullish(),
  content: z.string().nullish(),
})
const searchPayloadSchema = z.object({ results: z.array(documentSchema).default([]) })
const extractPayloadSchema = z.object({ documents: z.array(documentSchema).default([]) })

function payload<T extends z.ZodTypeAny>(value: unknown, schema: T): z.infer<T> {
  const result = CallToolResultSchema.parse(value)
  const text = result.content.find((item) => item.type === 'text')
  if (result.isError) {
    const detail = text?.type === 'text' ? `: ${text.text.slice(0, 300)}` : '.'
    throw new Error(`WebRouter MCP returned a tool error${detail}`)
  }
  return schema.parse(
    result.structuredContent ?? (text?.type === 'text' ? JSON.parse(text.text) : undefined),
  )
}

export type WebRouterSearchConfig = {
  /** Streamable HTTP endpoint of the WebRouter MCP server. */
  apiBase?: string
  /** Bearer token the server was started with, if any. */
  apiKey?: string
  fetch?: typeof fetch
}

export function resolveWebRouterMcpUrl(apiBase?: string) {
  return apiBase?.trim() || WEBROUTER_DEFAULT_MCP_URL
}

/** Each factory belongs to one research operation, including its recursive branches. */
export function createWebRouterWebSearch(config: WebRouterSearchConfig = {}): WebSearchFunction {
  const endpoint = new URL(resolveWebRouterMcpUrl(config.apiBase))
  const token = config.apiKey?.trim()
  const callSignals = new AsyncLocalStorage<AbortSignal>()

  type Connection = {
    client: Client
    transport: StreamableHTTPClientTransport
    abort: AbortController
    ready: Promise<void>
  }
  let connection: Connection | undefined
  let closed = false

  async function closeConnection(current: Connection) {
    current.abort.abort(new Error('WebRouter MCP connection closed.'))
    try {
      await current.transport.terminateSession()
    } catch {
      // Cleanup must not hide the research result or original error.
    }
    await current.client.close().catch(() => {})
  }

  function connect(): Connection {
    if (connection) return connection
    const abort = new AbortController()
    const doFetch = config.fetch ?? fetch
    const boundedFetch: typeof fetch = async (input, init) => {
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const callSignal = callSignals.getStore()
      const response = await doFetch(input, {
        ...init,
        redirect: 'error',
        signal:
          init?.method === 'DELETE'
            ? AbortSignal.timeout(1_000)
            : AbortSignal.any([
                abort.signal,
                ...(requestSignal ? [requestSignal] : []),
                ...(callSignal ? [callSignal] : []),
              ]),
      })
      if (!response.body) return response
      let bytes = 0
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength
            if (bytes > maxResponseBytes) {
              controller.error(new Error('WebRouter MCP response exceeded 2 MiB.'))
            } else controller.enqueue(chunk)
          },
        }),
      )
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }
    const transport = new StreamableHTTPClientTransport(endpoint, {
      fetch: boundedFetch,
      requestInit: {
        headers: {
          'User-Agent': `deepfolio/${project.version}`,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        redirect: 'error',
      },
    })
    const client = new Client({ name: 'deepfolio', version: project.version })
    // Unmatched protocol errors must fail active calls instead of waiting for timeout.
    client.onerror = (error) => {
      if (!callSignals.getStore()?.aborted) abort.abort(error)
    }
    const current: Connection = { client, transport, abort, ready: Promise.resolve() }
    connection = current
    current.ready = abortable(
      client.connect(transport),
      AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]),
    ).catch(async (error) => {
      if (connection === current) connection = undefined
      await closeConnection(current)
      throw error
    })
    return current
  }

  async function call(
    name: 'search' | 'extract',
    args: Record<string, unknown>,
    callerSignal?: AbortSignal,
  ) {
    throwIfAborted(callerSignal)
    if (closed) throw new Error('WebRouter MCP research operation is closed.')
    const current = connect()
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([
      timeout,
      current.abort.signal,
      ...(callerSignal ? [callerSignal] : []),
    ])
    try {
      await abortable(current.ready, signal)
      return await callSignals.run(signal, () =>
        current.client.callTool({ name, arguments: args }, undefined, {
          signal,
          timeout: timeoutMs,
        }),
      )
    } catch (error) {
      if (signal.aborted) error = signal.reason
      // Only transport/session failures drop the shared connection; the next call reconnects.
      const callOnly = callerSignal?.aborted || timeout.aborted || error instanceof McpError
      if (!callOnly && connection === current) {
        connection = undefined
        await closeConnection(current)
      }
      if (error instanceof StreamableHTTPError && error.code) {
        throw Object.assign(
          new Error(`WebRouter MCP HTTP ${error.code}: ${error.message}`, { cause: error }),
          { status: error.code },
        )
      }
      throw error
    }
  }

  const search: WebSearchFunction = async (query, options = {}) => {
    const constraints = searchConstraintsSchema.parse(options)
    const plan = resolveSearchPlan({
      ...constraints,
      query,
      researchGoal: options.researchGoal ?? '',
    })
    options.onNotice?.(buildSearchFilters('webrouter', { ...options, ...plan }).limitations)
    const maxResults = options.maxResults ?? 5
    const data = payload(
      await call(
        'search',
        { query, max_results: maxResults, search_depth: 'lite', data_apis: false },
        options.signal,
      ),
      searchPayloadSchema,
    )
    return data.results
      .flatMap<WebSearchResult>((result) => {
        const content = result.content?.trim()
        if (!content || !URL.canParse(result.url)) return []
        return [
          {
            url: result.url,
            title: result.title ?? undefined,
            content,
            sourceType: 'search-result',
          },
        ]
      })
      .slice(0, maxResults)
  }
  search.provider = 'webrouter'
  search.readSource = async (url, { signal }) => {
    const data = payload(
      await call('extract', { urls: [url], format: 'markdown', data_apis: false }, signal),
      extractPayloadSchema,
    )
    const document = data.documents[0]
    if (!document?.content?.trim()) return undefined
    return {
      url,
      finalUrl: document.url || url,
      title: document.title ?? undefined,
      content: document.content,
      sourceType: 'page',
    }
  }
  search.close = async () => {
    closed = true
    const current = connection
    connection = undefined
    if (current) await closeConnection(current)
  }
  return search
}
