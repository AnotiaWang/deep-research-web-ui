type LearningDraft = {
  url?: string
  learning?: string
  title?: string
  quote?: string
}

export type FinalizedLearning = {
  url: string
  learning: string
  title?: string
  evidence?: import('../types/research-session').ResearchLearning['evidence']
}

export type LearningAnchorFailure = {
  draftIndex: number
  url: string
  missingAnchors: string[]
}

const quantityUnits = {
  '%': '%|percent|百分之',
  pp: 'percentage points?|个百分点',
  USD: 'us\\$|\\$|usd|美元|dollars?',
  CNY: 'cn[¥￥]|[¥￥]|cny|rmb|人民币|元(?![素件旦组宇数])',
  EUR: '€|eur|euros?|欧元',
  GBP: '£|gbp|pounds sterling|英镑',
  GB: 'gb|gigabytes?|吉字节|千兆字节',
  GiB: 'gib|gibibytes?',
  MB: 'mb|megabytes?|兆字节',
  TB: 'tb|terabytes?|太字节',
  'tok/s': '(?:tokens?|tok)\\s*(?:/|per\\s+)\\s*(?:seconds?|sec|s)|(?:词元|令牌)\\s*/\\s*秒',
  tokens: '(?:个\\s*)?(?:tokens?|词元|令牌)',
}
const units = Object.entries(quantityUnits).map(([unit, pattern]) => ({
  unit,
  pattern: new RegExp(`^(?:${pattern})$`, 'iu'),
}))
const numericValue = String.raw`[+-]?(?:(?:\d{1,3}(?:[ ,]\d{3})+|\d+)(?:\.\d+)?|\.\d+)`
const scale = '(?:trillion|billion|million|thousand|[kmb]|[亿万千])(?![a-z])'
const quantityPattern = new RegExp(
  String.raw`(?<![a-z\d.])(?:(?<prefix>us\$|cn[¥￥]|[$¥€£]|usd|cny|rmb|eur|gbp|人民币|百分之|每秒)\s*)?` +
    String.raw`(?<amount>${numericValue})(?:\s*(?<scale>${scale}))?` +
    String.raw`(?:\s*(?:-|~|to|至|到)\s*(?<end>${numericValue})(?:\s*(?<endScale>${scale}))?)?` +
    String.raw`(?:\s*(?<unit>${Object.values(quantityUnits).join('|')}))?(?![a-z\d]|\.\d)`,
  'giu',
)
const scaleExponents = new Map([
  ['k', 3],
  ['thousand', 3],
  ['千', 3],
  ['万', 4],
  ['m', 6],
  ['million', 6],
  ['亿', 8],
  ['b', 9],
  ['billion', 9],
  ['trillion', 12],
])
const versionPattern =
  /(?<![a-z\d.])(?:(?<prefix>(?:node(?:\.js)?|python)\s+v?|v(?:ersion\s+)?|ver\.?\s*|版本\s*))?(?<minimum>>=\s*|≥\s*)?(?<version>\d+(?:\.\d+){0,3}(?:-(?:alpha|beta|rc|dev|preview)(?:\.?\d+)?)?)(?<later>\s*(?:\+|or\s+(?:later|newer|higher)|(?:及|或)?以上))?(?![a-z\d]|\.\d)/giu

function scaledAmount(value: string, scale: string | undefined) {
  // Canonicalize decimal digits without rounding the values used for equality.
  const [whole, fraction = ''] = value.replace(/[ +,-]/g, '').split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  if (!digits) return '0'
  const significant = digits.replace(/0+$/, '')
  const exponent =
    (scaleExponents.get(scale?.toLowerCase() ?? '') ?? 0) +
    digits.length -
    significant.length -
    fraction.length
  return `${value.startsWith('-') ? '-' : ''}${significant}e${exponent}`
}

function learningAnchors(text: string): Map<string, string> {
  const anchors = new Map<string, string>()
  // URLs and dates contain digits that are not standalone quantities or versions.
  const normalized = text
    .normalize('NFKC')
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/https?:\/\/[^\s<>"'）)\]]+/giu, ' ')
    .replace(/(?<![\d-])\d{4}-\d{2}-\d{2}(?![\d-])/gu, ' ')
    .replace(/(?<![\d/])(?:\d{4}\/\d{1,2}\/\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})(?![\d/])/gu, ' ')
    .replace(/(?<![零一二三四五六七八九十百千万亿])十(?=[万亿])/gu, '10')
    .replace(/\s+/g, ' ')
    .replace(/(?<![a-z\d-])CVE-\d{4}-\d{4,}(?![a-z\d]|-\d)/giu, (cve) => {
      anchors.set(cve.toUpperCase(), cve)
      return ' '
    })
    .replaceAll(versionPattern, (token, prefix, minimum, version, later) => {
      if (!prefix && version.split('.').length < 3) return token
      anchors.set(`v:${version.toLowerCase()}${minimum || later ? '+' : ''}`, token)
      return ' '
    })

  const quantities = [...normalized.matchAll(quantityPattern)]
  function formsBareFraction(left?: RegExpExecArray, right?: RegExpExecArray) {
    return (
      left &&
      right &&
      left[0] === left.groups!.amount &&
      right[0] === right.groups!.amount &&
      /^\s*\/\s*$/.test(normalized.slice(left.index + left[0].length, right.index))
    )
  }
  for (const [index, match] of quantities.entries()) {
    if (
      formsBareFraction(quantities[index - 1], match) ||
      formsBareFraction(match, quantities[index + 1])
    )
      continue
    const { prefix, amount, scale, end, endScale, unit } = match.groups!
    let name = units.find(({ pattern }) =>
      pattern.test((prefix === '每秒' ? unit : (prefix ?? unit)) ?? ''),
    )?.unit
    if (prefix === '每秒' && name === 'tokens') name = 'tok/s'
    let token = match[0]
    // A storage transfer rate is distinct from the same number used as capacity.
    if (name === 'GB' || name === 'GiB' || name === 'MB' || name === 'TB') {
      const perSecond = /^\s*(?:\/\s*|per\s+)(?:seconds?|sec|s)(?![a-z\d])/i.exec(
        normalized.slice(match.index + token.length),
      )
      if (perSecond || prefix === '每秒') {
        name += '/s'
        token += perSecond?.[0] ?? ''
      }
    }
    // Unqualified lowercase m/b can be a unit or abbreviation, rather than a multiplier.
    if (!name && [scale, endScale].some((suffix) => suffix === 'm' || suffix === 'b')) continue
    const start = scaledAmount(amount!, scale ?? endScale)
    const finish = end === undefined ? undefined : scaledAmount(end, endScale ?? scale)
    if (
      !name &&
      !scale &&
      !endScale &&
      Math.abs(Number(start)) < 1000 &&
      Math.abs(Number(finish ?? 0)) < 1000
    )
      continue
    anchors.set(['quantity', name ?? '', start, finish ?? ''].join(':'), token.trim())
  }
  return anchors
}

/**
 * Keep only learnings whose URL appears in the search results, and attach titles.
 */
export function finalizeLearningsFromSearchResults(
  learnings: LearningDraft[] | undefined,
  results: Array<{
    url: string
    title?: string
    content?: string
    sourceType?: 'page' | 'search-result'
  }>,
  retrievedAt = new Date().toISOString(),
  onMissingAnchors?: (failure: LearningAnchorFailure) => void,
): FinalizedLearning[] {
  if (!learnings?.length) return []

  const allowed = new Map(results.map((result) => [result.url, result.title]))

  return learnings.flatMap((learning, draftIndex) => {
    if (typeof learning.url !== 'string' || typeof learning.learning !== 'string') return []
    if (!allowed.has(learning.url)) return []
    const text = learning.learning.trim()
    if (!text) return []

    const quote =
      typeof learning.quote === 'string' ? learning.quote.trim().replace(/\s+/g, ' ') : undefined
    // Prefer the full page only when it independently contains the exact excerpt.
    const sources =
      quote && quote.length >= 8 && quote.length <= 1500
        ? results.filter(
            (result) =>
              result.url === learning.url && result.content?.replace(/\s+/g, ' ').includes(quote),
          )
        : []
    const source = sources.find(({ sourceType }) => sourceType === 'page') ?? sources[0]
    const missingAnchors: string[] = []
    if (quote && source) {
      const quoteAnchors = learningAnchors(quote)
      for (const [key, token] of learningAnchors(text)) {
        if (!quoteAnchors.has(key)) missingAnchors.push(token)
      }
      if (missingAnchors.length)
        onMissingAnchors?.({ draftIndex, url: learning.url, missingAnchors })
    }
    // An exact excerpt must also contain the learning's high-confidence anchors.
    const evidence =
      quote && source && !missingAnchors.length
        ? {
            excerpt: quote,
            retrievedAt,
            sourceType: source.sourceType ?? ('search-result' as const),
          }
        : undefined
    return [
      {
        url: learning.url,
        learning: text,
        title: source?.title ?? allowed.get(learning.url),
        ...(evidence ? { evidence } : {}),
      },
    ]
  })
}

export function escapePromptAttribute(value: string) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}
