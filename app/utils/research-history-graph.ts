import { z } from 'zod'
import { extractionReasoningPassKinds } from '~~/shared/types/research-session'
import { researchInputLimits } from '~~/shared/utils/research-input'
import { researchLearningSchema } from '~~/shared/utils/research-learning'
import { searchAssessmentSchema } from '~~/shared/utils/search-assessment'
import { searchFailureReasonSchema } from '~~/shared/utils/search-failure'
import { searchPlanSchema } from '~~/shared/utils/search-plan'

const researchHistoryNodeStatusSchema = z.enum([
  'generating_query',
  'generating_query_reasoning',
  'generated_query',
  'reading_source',
  'searching',
  'search_complete',
  'processing_search_result',
  'processing_search_result_reasoning',
  'node_complete',
  'no_evidence',
  'error',
])

const researchHistorySearchResultSchema = z.object({
  url: z.string(),
  title: z.string().optional(),
  publishedAt: z.string().optional(),
  score: z.number().optional(),
})

const extractionReasoningPassSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(extractionReasoningPassKinds),
  content: z.string(),
})

const researchHistoryGraphNodeSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  researchGoal: z.string().optional(),
  researchRound: z
    .number()
    .int()
    .min(researchInputLimits.depth.min)
    .max(researchInputLimits.depth.max)
    .optional(),
  searchPlan: searchPlanSchema.optional(),
  searchAssessment: searchAssessmentSchema.optional(),
  searchAttempt: z.number().int().min(1).max(2).optional(),
  searchLimitations: z.array(z.enum(['news', 'time', 'domains', 'language'])).optional(),
  generateQueriesReasoning: z.string().optional(),
  generateLearningsReasoning: z.string().optional(),
  generateLearningsReasoningPasses: z.array(extractionReasoningPassSchema).optional(),
  searchResults: z.array(researchHistorySearchResultSchema).optional(),
  learnings: z.array(researchLearningSchema).optional(),
  status: researchHistoryNodeStatusSchema.optional(),
  error: z.string().optional(),
  searchFailureReason: searchFailureReasonSchema.optional(),
})

export const researchHistoryGraphSchema = z.object({
  nodes: z.array(researchHistoryGraphNodeSchema).min(1),
  selectedNodeId: z.string().optional(),
})
