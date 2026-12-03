import { countTokens, promptTokenBudget } from '~~/lib/ai/providers'

const omitted = '\n[... source text omitted ...]\n'

function queryTerms(query: string): string[] {
  const lower = query.toLowerCase()
  return typeof Intl.Segmenter === 'function'
    ? [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(lower)]
        .filter((part) => part.isWordLike && part.segment.length > 1)
        .map((part) => part.segment)
    : (lower.match(/[\p{L}\p{N}]{2,}/gu) ?? [])
}

/** Select original passages, never generated summaries, within one shared prompt budget. */
export function selectSourcePassages(
  content: string,
  query: string,
  budget: number,
  focusQuery?: string,
): string {
  if (budget <= 0) return ''
  if (countTokens(content) <= budget) return content
  const terms = new Map(queryTerms(query).map((term) => [term, 1]))
  if (focusQuery) {
    for (const term of queryTerms(focusQuery)) terms.set(term, 2)
  }
  // Bounded passages also handle a page with no paragraph breaks.
  const passages = [...content.matchAll(/[^\n]{1,1200}(?:\n|$)?/g)].map((match, index) => {
    const text = match[0]!
    const lower = text.toLowerCase()
    let score = 0
    for (const [term, weight] of terms) {
      if (lower.includes(term)) score += weight
    }
    return { text, index, score }
  })
  const selected: typeof passages = []
  let remaining = budget - countTokens(omitted) * 2
  for (const passage of passages.sort((a, b) => b.score - a.score || a.index - b.index)) {
    const cost = countTokens(passage.text) + countTokens(omitted)
    if (cost <= remaining) {
      selected.push(passage)
      remaining -= cost
    }
  }
  if (!selected.length && passages.length && remaining > 0) {
    const text = passages[0]!.text
    let low = 0,
      high = text.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (countTokens(text.slice(0, mid)) <= remaining) low = mid
      else high = mid - 1
    }
    if (low) selected.push({ ...passages[0]!, text: text.slice(0, low) })
  }
  const result =
    omitted +
    selected
      .sort((a, b) => a.index - b.index)
      .map((p) => p.text)
      .join(omitted) +
    omitted
  return countTokens(result) <= budget ? result : ''
}

export function buildSourcePrompt(options: {
  contents: string[]
  query: string
  focusQuery?: string
  contextSize?: number
  /** Configured output cap; reserved exactly when set */
  maxOutputTokens?: number
  system: string
  render: (contents: string[]) => string
}) {
  // Account for ALL instructions/metadata first.
  const limit = promptTokenBudget(options)
  const overhead = countTokens(options.render(options.contents.map(() => '')))
  if (overhead >= limit) throw new Error('Research instructions exceed the model context budget.')
  let perSource = Math.floor((limit - overhead) / Math.max(1, options.contents.length))
  let prompt = ''
  do {
    prompt = options.render(
      options.contents.map((content) =>
        selectSourcePassages(content, options.query, perSource, options.focusQuery),
      ),
    )
    if (countTokens(prompt) <= limit) return prompt
    perSource = Math.floor(perSource * 0.8)
  } while (perSource > 0)
  return options.render(options.contents.map(() => ''))
}
