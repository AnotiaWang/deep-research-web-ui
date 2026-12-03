import { streamText, type CoreMessage } from 'ai'
import { z } from 'zod'
import { countTokens, promptTokenBudget, trimPrompt } from '~~/lib/ai/providers'
import {
  languagePrompt,
  researchReflectorSystemPrompt,
  resolveResponseLanguage,
} from '~~/lib/prompt'
import type { ConfigAi, ConfigWebSearchProvider } from '~~/shared/types/config'
import { throwIfAborted } from '~~/shared/utils/abort'
import { getMaxOutputTokens } from '~~/shared/utils/ai-model'
import {
  parseStreamingJson,
  removeJsonMarkdown,
  type DeepPartial,
  type ParseStreamingJsonEvent,
} from '~~/shared/utils/json'
import {
  searchPlanningRules,
  searchPlanSchema,
  searchQueryGuidance,
  type SearchConstraints,
  type SearchPlan,
} from '~~/shared/utils/search-plan'
import { getStreamErrorMessage } from '~~/shared/utils/stream-error'

export type ReflectTaskSummary = {
  nodeId: string
  parentNodeId: string
  query: string
  researchGoal: string
  status: 'verified' | 'no_evidence' | 'error'
  learningCount: number
  followUpQuestions: string[]
  error?: string
}

export type ReflectLearningSummary = {
  sourceNodeId: string
  url: string
  learning: string
}

export type OrchestratorRoundSummary = {
  round: number
  remainingRounds: number
  remainingSearches: number
  maxNextTasks: number
  anchorNodeId: string
  validParentNodeIds: string[]
  roundTasks: ReflectTaskSummary[]
  newLearnings: ReflectLearningSummary[]
  totalLearningsCount: number
}

export const reflectTaskSchema = searchPlanSchema.extend({ parentNodeId: z.string().trim().min(1) })

export const reflectResearchSchema = z.object({
  decision: z.enum(['continue', 'finish']),
  stopReason: z.string().optional(),
  gaps: z.array(z.string()).default([]),
  nextTasks: z.array(reflectTaskSchema).default([]),
})

export type ReflectResearchResult = z.infer<typeof reflectResearchSchema>
export type PartialReflectResearchResult = DeepPartial<ReflectResearchResult>

const jsonSchema = JSON.stringify(z.toJSONSchema(reflectResearchSchema, { target: 'draft-7' }))

function isValidReflectResult(value: PartialReflectResearchResult) {
  return (
    value?.decision === 'finish' ||
    (value?.decision === 'continue' && Array.isArray(value.nextTasks))
  )
}

function parseFinalResult(rawText: string) {
  let value: unknown
  try {
    value = JSON.parse(removeJsonMarkdown(rawText))
  } catch {
    return
  }
  const parsed = reflectResearchSchema.safeParse(value)
  if (parsed.success && isValidReflectResult(value as PartialReflectResearchResult)) {
    return parsed.data
  }
}

type TextMessage = Extract<CoreMessage, { role: 'user' | 'assistant' }> & { content: string }
type PromptLearning = { learning: string; sourceNodeId?: string; url?: string }

function buildPrompt(
  render: (learnings: PromptLearning[]) => string,
  learnings: PromptLearning[],
  budget: number,
  remainingRounds: number,
) {
  const base = render([])
  const available = budget - countTokens(base)
  if (available < 0) throw new Error('Research conversation exceeds the model context budget.')

  // Preserve room for future turns without rewriting any earlier messages.
  let remaining = Math.floor(available / (1 + Math.max(0, remainingRounds)))
  const perLearning = Math.max(128, Math.floor(remaining / Math.max(1, learnings.length)))
  const selected: PromptLearning[] = []
  for (const { learning, ...source } of learnings) {
    if (remaining <= 0) break
    const limit = Math.min(remaining, perLearning)
    const overhead = countTokens(JSON.stringify({ ...source, learning: '' })) + 1
    for (let size = limit - overhead; size > 0; size = Math.floor(size / 2)) {
      const item = { ...source, learning: trimPrompt(learning, size) }
      const cost = countTokens(JSON.stringify(item)) + 1
      if (cost > limit) continue
      selected.push(item)
      remaining -= cost
      break
    }
  }

  const prompt = render(selected)
  return countTokens(prompt) <= budget ? prompt : base
}

export function createResearchOrchestrator({
  rootQuery,
  language,
  searchLanguage,
  searchConstraints,
  searchProvider,
  aiConfig,
  anchorNodeId,
}: {
  rootQuery: string
  language: string
  searchLanguage?: string
  searchConstraints?: SearchConstraints
  searchProvider?: ConfigWebSearchProvider
  aiConfig: ConfigAi
  anchorNodeId?: string
}) {
  const messages: TextMessage[] = []
  const system = researchReflectorSystemPrompt()
  const maxTokens = getMaxOutputTokens(aiConfig)
  const budget = promptTokenBudget({
    contextSize: aiConfig.contextSize,
    maxOutputTokens: maxTokens,
    system,
  })
  let reflecting = false

  const responseLanguage = resolveResponseLanguage(language)
  const queryLanguage = searchLanguage && resolveResponseLanguage(searchLanguage)
  const languageRules = [
    languagePrompt(language),
    queryLanguage && queryLanguage !== responseLanguage
      ? `Write each "query" field in ${queryLanguage}. Keep "researchGoal", "gaps", and "stopReason" in the response language.`
      : '',
  ]
    .filter(Boolean)
    .join(' ')
  const researchContext = [
    `Original user research goal: ${rootQuery}`,
    searchPlanningRules,
    searchQueryGuidance(searchProvider),
    searchConstraints && `Inherited search constraints: ${JSON.stringify(searchConstraints)}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  function seedInitialTurn({
    query,
    initialLearnings = [],
    plannedTasks,
  }: {
    query: string
    initialLearnings?: string[]
    plannedTasks: Array<{
      nodeId: string
      query: string
      researchGoal: string
      searchPlan?: SearchPlan
    }>
  }): void {
    if (messages.length || reflecting) throw new Error('Research conversation has already started.')
    const assistantContent = JSON.stringify({
      anchorNodeId,
      plannedTasks: plannedTasks.map(({ nodeId, query, researchGoal, searchPlan }) => ({
        ...searchPlan,
        nodeId,
        query,
        researchGoal,
      })),
    })
    const content = buildPrompt(
      (learnings) =>
        `Record the initial search plan.\n\n${researchContext}\n\nCurrent research focus: ${query}\nInitial learnings (excerpts): ${JSON.stringify(learnings)}\n\n${languageRules}`,
      initialLearnings.map((learning) => ({ learning })),
      budget - countTokens(assistantContent),
      1,
    )
    messages.push({ role: 'user', content }, { role: 'assistant', content: assistantContent })
  }

  async function* reflectAndPlan(
    { newLearnings, ...round }: OrchestratorRoundSummary,
    { signal }: { signal?: AbortSignal } = {},
  ): AsyncGenerator<ParseStreamingJsonEvent<ReflectResearchResult>> {
    throwIfAborted(signal)
    if (reflecting) throw new Error('A research reflection is already in progress.')
    reflecting = true
    try {
      const roundData = { ...round, anchorNodeId: round.anchorNodeId || anchorNodeId }
      const roundInstructions = [
        !messages.length && researchContext,
        `Assess the latest round against the research goal and decide the next step.\nRound summary: ${JSON.stringify(roundData)}`,
      ]
        .filter(Boolean)
        .join('\n\n')
      const userMsg = {
        role: 'user' as const,
        content: buildPrompt(
          (learnings) =>
            `${roundInstructions}\nNew learnings (excerpts): ${JSON.stringify(learnings)}\n\nYou MUST respond in JSON matching this JSON schema: ${jsonSchema}\n${languageRules}`,
          newLearnings,
          budget - messages.reduce((total, message) => total + countTokens(message.content), 0),
          round.remainingRounds,
        ),
      }
      throwIfAborted(signal)
      const stream = streamText({
        model: getLanguageModel(aiConfig),
        system,
        messages: [...messages, userMsg],
        maxTokens,
        abortSignal: signal,
        onError({ error }) {
          // Leave the error on the stream so the shared parser can emit its sanitized event.
          if (!signal?.aborted) console.error('[reflectAndPlan]', getStreamErrorMessage({ error }))
        },
      })

      let rawText = ''
      let finishReason: string | undefined
      async function* captureOutput() {
        for await (const part of stream.fullStream) {
          if (part.type === 'text-delta') rawText += part.textDelta
          if (part.type === 'finish') finishReason = part.finishReason
          yield part
        }
      }

      for await (const event of parseStreamingJson(
        captureOutput(),
        reflectResearchSchema,
        isValidReflectResult,
      )) {
        throwIfAborted(signal)
        yield event
        if (event.type === 'error' || event.type === 'bad-end') return
      }
      throwIfAborted(signal)
      // Streaming objects may be repaired from incomplete JSON. Commit only the final, valid reply.
      const finalValue = parseFinalResult(rawText)
      if (finalValue) {
        messages.push(userMsg, { role: 'assistant', content: JSON.stringify(finalValue) })
      } else {
        yield { type: 'bad-end', rawText, finishReason }
      }
    } finally {
      reflecting = false
    }
  }

  function getMessages(): ReadonlyArray<CoreMessage> {
    return messages.map((message) => ({ ...message }))
  }

  return { seedInitialTurn, reflectAndPlan, getMessages }
}
