import { z } from 'zod'
import {
  publicAgentRunMeta,
  resolveOrchestratorMode,
  runAgentTurnLocal,
} from '~~/lib/agent/transport'
import { assertAccessAuthorized } from '~~/server/utils/access'
import { readApiBody, REQUEST_BODY_LIMITS } from '~~/server/utils/request-body'
import {
  createLimitedAgentSSEStream,
  createServerAiConfig,
  createServerWebSearch,
} from '~~/server/utils/server-runtime'
import { sanitizeAgentStreamError } from '~~/server/utils/sse'
import {
  agentTurnRequestSchema,
  searchLanguageSchema,
  type AgentTurnSSEEvent,
} from '~~/shared/utils/agent-api'

export default defineEventHandler(async (event) => {
  assertAccessAuthorized(event)
  const runtimeConfig = useRuntimeConfig(event)
  const body = await readApiBody(event, REQUEST_BODY_LIMITS['/api/agent/turn'])
  const parsed = agentTurnRequestSchema.safeParse(body)
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid agent turn request',
      data: z.flattenError(parsed.error),
    })
  }

  const aiConfig = createServerAiConfig(runtimeConfig)
  const search = createServerWebSearch(runtimeConfig)
  const request = {
    ...parsed.data,
    searchLanguage:
      parsed.data.searchLanguage ??
      searchLanguageSchema.safeParse(runtimeConfig.public.webSearchSearchLanguage).data,
    searchProvider: search.provider,
    availability: {
      ...parsed.data.availability,
      canRead: parsed.data.availability.canRead && Boolean(search.readSource),
    },
  }

  const stream = createLimitedAgentSSEStream<AgentTurnSSEEvent>(
    event,
    Number(runtimeConfig.public.agentTurnTimeoutMs),
    {
      async run(write, signal) {
        const {
          aiModel,
          extractorModel,
          aiProvider,
          apiProtocol,
          reasoningEffort,
          searchProvider,
          searchLanguage,
        } = publicAgentRunMeta('server', aiConfig, search.provider, request.searchLanguage)
        const writeMeta = (resolvedMode: 'tools' | 'json') =>
          write({
            type: 'meta',
            resolvedMode,
            model: aiModel,
            ...(extractorModel && { extractorModel }),
            provider: aiProvider,
            apiProtocol,
            ...(reasoningEffort && { reasoningEffort }),
            searchProvider,
            ...(searchLanguage && { searchLanguage }),
          })
        writeMeta(resolveOrchestratorMode(aiConfig, request.mode))
        // The same transport used in Client Mode generates the system prompt and workspace context
        // from the validated structure. The server never accepts a system message or prompt string.
        for await (const frame of runAgentTurnLocal({ ...request, signal }, aiConfig)) {
          if (frame.type === 'mode-fallback') {
            if (!write({ ...frame, reason: sanitizeAgentStreamError(frame.reason) })) break
            if (!writeMeta(frame.to)) break
          } else if (frame.type === 'error') {
            if (!write({ ...frame, message: sanitizeAgentStreamError(frame.message) })) break
          } else if (!write(frame)) {
            break
          }
        }
      },
      timeoutFrame: {
        type: 'error',
        code: 'timeout',
        message: 'The agent turn timed out.',
        retryable: true,
      },
      errorFrame: (error) => ({
        type: 'error',
        code: 'upstream',
        message: sanitizeAgentStreamError(error),
        retryable: true,
      }),
      close: search.close,
    },
  )
  return sendStream(event, stream)
})
