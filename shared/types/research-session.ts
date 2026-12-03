export const extractionReasoningPassKinds = ['initial', 'after_read', 'repair', 'rewrite'] as const
export type ExtractionReasoningPassKind = (typeof extractionReasoningPassKinds)[number]
export type ExtractionReasoningPass = {
  id: string
  kind: ExtractionReasoningPassKind
  content: string
}

export interface ResearchLearning {
  url: string
  title?: string
  learning: string
  evidence?: {
    excerpt: string
    retrievedAt: string
    sourceType: 'page' | 'search-result'
  }
}
