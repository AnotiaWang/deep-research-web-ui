export interface ReasoningPreviewOptions {
  maxChars?: number
  maxLines?: number
}

const DEFAULT_MAX_CHARS = 600
const DEFAULT_MAX_LINES = 8

/**
 * Extracts a bounded tail slice of streaming reasoning text so collapsed
 * previews do O(1) DOM work even when models emit tens of thousands of chars.
 */
export function extractReasoningPreview(
  text: string | undefined,
  options: ReasoningPreviewOptions = {},
): string {
  if (!text) return ''
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_MAX_CHARS)
  const maxLines = Math.max(1, options.maxLines ?? DEFAULT_MAX_LINES)

  let slice = text.length > maxChars ? text.slice(-maxChars) : text
  if (text.length > maxChars) {
    // Drop a partial leading line or word when mid-stream truncation occurred.
    const firstNewline = slice.indexOf('\n')
    if (firstNewline >= 0 && firstNewline < Math.floor(maxChars * 0.4)) {
      slice = slice.slice(firstNewline + 1)
    } else {
      const firstSpace = slice.indexOf(' ')
      if (firstSpace >= 0 && firstSpace < 32) {
        slice = slice.slice(firstSpace + 1)
      }
    }
  }

  const lines = slice.split('\n')
  const tailLines = lines.length > maxLines ? lines.slice(-maxLines) : lines
  return tailLines.join('\n').trimStart()
}
