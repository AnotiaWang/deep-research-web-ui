import { z } from 'zod'
import { createLocalAgentTransport } from '~~/lib/agent/transport'
import { assertAccessAuthorized } from '~~/server/utils/access'
import { readApiBody, REQUEST_BODY_LIMITS } from '~~/server/utils/request-body'
import {
  createLimitedAgentSSEStream,
  createServerAiConfig,
  createServerWebSearch,
} from '~~/server/utils/server-runtime'
import { sanitizeAgentStreamError } from '~~/server/utils/sse'
import { SsrfBlockedError } from '~~/server/utils/ssrf-guard'
import {
  agentToolRequestSchema,
  searchLanguageSchema,
  type AgentToolSSEEvent,
} from '~~/shared/utils/agent-api'

export default defineEventHandler(async (event) => {
  assertAccessAuthorized(event)
  const runtimeConfig = useRuntimeConfig(event)
  const body = await readApiBody(event, REQUEST_BODY_LIMITS['/api/agent/tool'])
  const parsed = agentToolRequestSchema.safeParse(body)
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid agent tool request',
      data: z.flattenError(parsed.error),
    })
  }

  const request = parsed.data
  if (request.toolName === 'research_search') {
    request.input.searchLanguage ??= searchLanguageSchema.safeParse(
      runtimeConfig.public.webSearchSearchLanguage,
    ).data
  }
  const isEvidenceTool =
    request.toolName === 'research_search' || request.toolName === 'read_sources'
  const nodeId = isEvidenceTool ? request.input.nodeId : undefined
  const aiConfig = createServerAiConfig(runtimeConfig)
  const search = isEvidenceTool ? createServerWebSearch(runtimeConfig) : undefined
  const transport = createLocalAgentTransport({ aiConfig, webSearchFunction: search })

  const stream = createLimitedAgentSSEStream<AgentToolSSEEvent>(
    event,
    Number(runtimeConfig.public.agentToolTimeoutMs),
    {
      async run(write, signal) {
        if (request.toolName === 'read_sources' && search) {
          // The worker treats unreadable pages as absent evidence. Reject unsafe explicit input
          // before dispatch so the caller gets a structured blocked-URL error.
          await Promise.all(request.input.urls.map((url) => search.validateReadUrl(url, signal)))
        }
        for await (const frame of transport.runTool({ ...request, signal })) {
          if (frame.type === 'worker_error') {
            if (!write({ ...frame, message: sanitizeAgentStreamError(frame.message) })) break
          } else if (frame.type === 'worker_complete' && frame.outcome.error !== undefined) {
            if (
              !write({
                ...frame,
                outcome: { ...frame.outcome, error: sanitizeAgentStreamError(frame.outcome.error) },
              })
            )
              break
          } else if (!write(frame)) {
            break
          }
        }
      },
      timeoutFrame: {
        type: 'error',
        nodeId,
        code: 'timeout',
        message: 'The agent tool timed out.',
        retryable: true,
      },
      errorFrame: (error) => ({
        type: 'error',
        nodeId,
        code: error instanceof SsrfBlockedError ? 'ssrf_blocked' : 'upstream',
        message: sanitizeAgentStreamError(error),
        retryable: !(error instanceof SsrfBlockedError),
      }),
      close: search?.close,
    },
  )
  return sendStream(event, stream)
})
