import { classifyAiProviderError } from '~~/shared/utils/errors'
import { toClientErrorMessage } from '~~/shared/utils/redact'

export function getStreamErrorMessage(chunk: { error?: unknown; message?: unknown }) {
  const error = chunk.error ?? chunk.message ?? 'Unknown stream error'
  const failure = classifyAiProviderError(error)
  if (failure) return failure.message
  const message =
    typeof error === 'object' && error !== null && 'message' in error ? error.message : error
  return toClientErrorMessage(String(message))
}
