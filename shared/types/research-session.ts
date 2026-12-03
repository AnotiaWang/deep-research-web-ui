import type { SearchAssessment } from '~~/shared/utils/search-assessment'

export const extractionReasoningPassKinds = ['initial', 'after_read', 'repair', 'rewrite'] as const
export type ExtractionReasoningPassKind = (typeof extractionReasoningPassKinds)[number]

export interface ResearchReadTarget {
  url: string
  title?: string
  question: string
  status: 'reading' | 'ok' | 'failed'
}

export type ExtractionReasoningPass = {
  id: string
  kind: ExtractionReasoningPassKind
  content: string
  truncated?: boolean
  inputCount?: number
  findingsCount?: number
  verifiedCount?: number
  assessmentReason?: SearchAssessment['reason']
  rewriteQuery?: string
  readTargets?: ResearchReadTarget[]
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
