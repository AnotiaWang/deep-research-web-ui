import type { ConfigAiProvider } from '~~/shared/types/config'

export interface ListedAiModel {
  id: string
  contextLength?: number
  maxCompletionTokens?: number
  supportedParameters?: string[]
}

export function parseAiBaseUrl(base: string): URL | undefined {
  try {
    const url = new URL(base)
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return url
    }
  } catch {
    // The user may still be typing the API base.
  }
}

export function getModelsUrl(base: string, provider: ConfigAiProvider): string | undefined {
  const url = parseAiBaseUrl(base)
  if (!url) return

  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`
  url.hash = ''
  if (provider === 'siliconflow') url.searchParams.set('sub_type', 'chat')
  if (provider === '302-ai') {
    url.searchParams.set('llm', '1')
    url.searchParams.set('include_custom_models', '1')
  }
  return url.href
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
}

function positiveTokenCount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
}

export function parseModelsResponse(payload: unknown): ListedAiModel[] | undefined {
  const envelope = asRecord(payload)
  const entries = [payload, envelope?.data, envelope?.models].find((value): value is unknown[] =>
    Array.isArray(value),
  )
  if (!entries) return

  const models = new Map<string, ListedAiModel>()
  for (const entry of entries) {
    const model = asRecord(entry)
    const id = [entry, model?.id, model?.model, model?.name]
      .find((value): value is string => typeof value === 'string' && value.trim() !== '')
      ?.trim()
    if (!id || models.has(id)) continue

    models.set(id, {
      id,
      contextLength: positiveTokenCount(model?.context_length),
      maxCompletionTokens: positiveTokenCount(asRecord(model?.top_provider)?.max_completion_tokens),
      supportedParameters: Array.isArray(model?.supported_parameters)
        ? model.supported_parameters.filter((value): value is string => typeof value === 'string')
        : undefined,
    })
  }

  return [...models.values()]
}
