const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  zh: '中文',
  ja: '日本語',
  nl: 'Nederlands',
  ko: '한국어',
  english: 'English',
  japanese: '日本語',
  nederlands: 'Nederlands',
  korean: '한국어',
}

const today = () => new Date().toISOString().slice(0, 10)

/** Normalize locale codes (`zh`) or display names (`中文`) to a stable language name. */
export function resolveResponseLanguage(languageOrLocale: string) {
  const key = languageOrLocale.trim()
  return LANGUAGE_NAMES[key.toLowerCase().split(/[-_]/)[0]!] ?? key
}

function requestedResponseLanguage(text: string): string | undefined {
  if (/用(?:英文|英语)(?:来)?(?:回答|回复|撰写|写)/u.test(text)) return 'en'
  if (
    /\b(?:answer|reply|respond|write(?: the report)?) in (?:simplified |traditional )?chinese\b/i.test(
      text,
    )
  )
    return 'zh'
}

function isLatinLocale(locale: string): boolean {
  try {
    return new Intl.Locale(locale.replaceAll('_', '-')).maximize().script === 'Latn'
  } catch {
    return false
  }
}

/** Use script first, then a few word cues for Latin-script languages supported by the UI. */
export function detectTextLanguage(text: string): string | undefined {
  const prose = text.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/[^\s<>"`]+/gi, ' ')
  if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(prose)) return 'ja'
  if (/\p{Script=Hangul}/u.test(prose)) return 'ko'
  if (/\p{Script=Han}/u.test(prose)) return 'zh'
  if (
    /\b(?:wat|wanneer|waarom|welk(?:e)?|hoe|zijn|heeft|kun(?:nen)?|graag|nieuwste|laatste|hernieuwbare)\b/i.test(
      prose,
    )
  )
    return 'nl'
  if (
    /\b(?:what|which|when|where|who|why|how|please|tell me|show me|can you|could you|would you|explain|summarize|compare|research|report|find|describe|analyze|latest|evidence|overview|the|this|these|should|and)\b/i.test(
      prose,
    )
  )
    return 'en'
}

export function resolveConversationLanguage(
  userTexts: string[],
  fallbackLocale: string,
  explicitLanguage?: string,
): string {
  if (explicitLanguage?.trim()) return explicitLanguage.trim()
  const fallback = fallbackLocale.trim() || 'en'
  for (let index = userTexts.length - 1; index >= 0; index--) {
    const text = userTexts[index]!
    const requested = requestedResponseLanguage(text)
    if (requested) return requested
    const detected = detectTextLanguage(text)
    // Prefer a configured Latin-script locale over a heuristic that cannot reliably
    // distinguish related languages such as English and Dutch.
    if (detected)
      return (detected === 'en' || detected === 'nl') && isLatinLocale(fallback)
        ? fallback
        : detected
  }
  return fallback
}

function isChinese(languageOrLocale: string) {
  const resolved = resolveResponseLanguage(languageOrLocale)
  return resolved === '中文' || languageOrLocale.trim().toLowerCase() === 'zh'
}

/**
 * Construct the language requirement prompt for LLMs.
 * Placing this at the end of the prompt makes it easier for the LLM to pay attention to.
 */
export const languagePrompt = (languageOrLocale: string) => {
  const language = resolveResponseLanguage(languageOrLocale)
  let prompt = `Respond in ${language}.`

  if (isChinese(languageOrLocale)) {
    prompt += ' 在中文和英文之间添加适当的空格来提升可读性。'
  }
  return prompt
}

const sharedResearcherTraits = () =>
  `Today is ${today()}. You are an expert researcher.
- Be organized, accurate, and thorough.
- Prefer precise, verifiable detail over vague summary.
- When information may be outdated relative to your knowledge cutoff, treat user-provided facts and retrieved sources as authoritative.
- Flag uncertainty, speculation, and conflicting evidence explicitly.`

/** System prompt for extracting learnings from search results. */
export const learningExtractorSystemPrompt = () =>
  `${sharedResearcherTraits()}
- Your job is to extract grounded insights strictly from the provided search contents.
- Never invent URLs, metrics, quotes, or claims that are not supported by the contents.
- Prefer primary facts (entities, numbers, dates, named sources) over generic commentary.
- If evidence is weak or conflicting, say so in the learning instead of smoothing it over.`

/** System prompt for writing the final research report. */
export const reportSystemPrompt = () =>
  `${sharedResearcherTraits()}
- Your job is to synthesize a factual research report from provided learnings only.
- Do not speculate beyond the learnings; if evidence is missing, state the gap.
- Value source-backed evidence; cite learnings by index when making non-obvious claims.
- Prefer expert-level depth without unnecessary filler.`
