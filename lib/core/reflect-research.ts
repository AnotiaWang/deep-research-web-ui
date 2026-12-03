import type { CoreMessage } from 'ai'
import { z } from 'zod'
import { countTokens, promptTokenBudget, trimPrompt } from '~~/lib/ai/providers'
import {
  createOrchestratorTransport,
  readSourcesSchema,
  type OrchestratorTransportEvent,
  type OrchestratorTurnDecision,
} from '~~/lib/core/orchestrator-transport'
import type { BlackboardSourceCandidate } from '~~/lib/core/research-blackboard'
import {
  languagePrompt,
  researchReflectorSystemPrompt,
  resolveResponseLanguage,
} from '~~/lib/prompt'
import type {
  ConfigAi,
  ConfigWebSearchProvider,
  OrchestratorExecutionMode,
} from '~~/shared/types/config'
import { throwIfAborted } from '~~/shared/utils/abort'
import { getMaxOutputTokens } from '~~/shared/utils/ai-model'
import type { DeepPartial } from '~~/shared/utils/json'
import {
  searchPlanningRules,
  searchPlanSchema,
  searchQueryGuidance,
  type SearchConstraints,
  type SearchPlan,
} from '~~/shared/utils/search-plan'
import { normalizeReadableUrl } from '~~/shared/utils/source-url'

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
  canRead?: boolean
  remainingReads?: number
  unreadSources?: ReadonlyArray<BlackboardSourceCandidate>
}

export const reflectTaskSchema = searchPlanSchema.extend({ parentNodeId: z.string().trim().min(1) })
const searchTaskSchema = reflectTaskSchema.extend({ action: z.literal('search').optional() })
const readTaskSchema = readSourcesSchema.extend({ action: z.literal('read') })

const searchOnlySchema = z.object({
  decision: z.enum(['continue', 'finish']),
  stopReason: z.string().optional(),
  gaps: z.array(z.string()).default([]),
  nextTasks: z.array(searchTaskSchema).default([]),
})
export const reflectResearchSchema = searchOnlySchema.extend({
  nextTasks: z.array(z.union([searchTaskSchema, readTaskSchema])).default([]),
})

export type ReflectResearchResult = z.infer<typeof reflectResearchSchema>
export type PartialReflectResearchResult = DeepPartial<ReflectResearchResult>
type ReflectResearchEvent =
  | Exclude<OrchestratorTransportEvent, { type: 'decision' }>
  | { type: 'object'; value: OrchestratorTurnDecision }

const jsonInstruction = (schema: typeof searchOnlySchema | typeof reflectResearchSchema) =>
  `You MUST respond in JSON matching this JSON schema: ${JSON.stringify(z.toJSONSchema(schema, { target: 'draft-7' }))}`
const searchOnlyInstruction = jsonInstruction(searchOnlySchema)
const searchAndReadInstruction = jsonInstruction(reflectResearchSchema)

function parseJsonTurn(value: unknown): OrchestratorTurnDecision | undefined {
  const parsed = reflectResearchSchema.safeParse(value)
  if (!parsed.success) return
  if (
    parsed.data.decision === 'continue' &&
    !Array.isArray((value as PartialReflectResearchResult).nextTasks)
  ) {
    return
  }
  return {
    ...parsed.data,
    nextTasks: parsed.data.nextTasks.map((task) =>
      task.action === 'read' ? task : { ...task, action: 'search' },
    ),
  }
}

type PromptLearning = { learning: string; sourceNodeId?: string; url?: string }

function buildPrompt(
  render: (learnings: PromptLearning[], sources: BlackboardSourceCandidate[]) => string,
  learnings: PromptLearning[],
  budget: number,
  remainingRounds: number,
  unreadSources: ReadonlyArray<BlackboardSourceCandidate> = [],
) {
  const base = render([], [])
  const available = budget - countTokens(base)
  if (available < 0) throw new Error('Research conversation exceeds the model context budget.')

  // Preserve room for future turns without rewriting any earlier messages.
  let remaining = Math.floor(available / (1 + Math.max(0, remainingRounds)))
  let sourceBudget = learnings.length ? Math.floor(remaining / 2) : remaining
  const sources: BlackboardSourceCandidate[] = []
  for (const source of unreadSources) {
    const cost = countTokens(JSON.stringify(source)) + 1
    if (cost > sourceBudget) continue
    sources.push(source)
    sourceBudget -= cost
    remaining -= cost
  }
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

  const prompt = render(selected, sources)
  return countTokens(prompt) <= budget ? { prompt, sources } : { prompt: base, sources: [] }
}

export function createResearchOrchestrator({
  rootQuery,
  language,
  searchLanguage,
  searchConstraints,
  searchProvider,
  aiConfig,
  anchorNodeId,
  orchestratorMode,
  canRead = false,
}: {
  rootQuery: string
  language: string
  searchLanguage?: string
  searchConstraints?: SearchConstraints
  searchProvider?: ConfigWebSearchProvider
  aiConfig: ConfigAi
  anchorNodeId?: string
  orchestratorMode?: OrchestratorExecutionMode
  canRead?: boolean
}) {
  const messages: CoreMessage[] = []
  const system = researchReflectorSystemPrompt({ canRead })
  const transport = createOrchestratorTransport(
    { aiConfig, system, mode: orchestratorMode, canRead },
    getLanguageModel,
  )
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
    const { prompt: content } = buildPrompt(
      (learnings) =>
        `Record the initial search plan.\n\n${researchContext}\n\nCurrent research focus: ${query}\nInitial learnings (excerpts): ${JSON.stringify(learnings)}\n\n${languageRules}`,
      initialLearnings.map((learning) => ({ learning })),
      budget - countTokens(assistantContent),
      1,
    )
    messages.push({ role: 'user', content }, { role: 'assistant', content: assistantContent })
  }

  async function* reflectAndPlan(
    { newLearnings, unreadSources, ...round }: OrchestratorRoundSummary,
    { signal }: { signal?: AbortSignal } = {},
  ): AsyncGenerator<ReflectResearchEvent> {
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
      const eligibleSources =
        canRead && round.canRead !== false && (round.remainingReads ?? 0) > 0
          ? unreadSources?.filter(({ read }) => !read)
          : undefined
      // Reserve the JSON instructions even in tools mode, since auto mode can retry as JSON.
      const instruction = eligibleSources?.length ? searchAndReadInstruction : searchOnlyInstruction
      const historyTokens = messages.reduce(
        (total, { content }) =>
          total + countTokens(typeof content === 'string' ? content : JSON.stringify(content)),
        0,
      )
      const { prompt: userContent, sources } = buildPrompt(
        (learnings, sources) =>
          [
            roundInstructions,
            `New learnings (excerpts): ${JSON.stringify(learnings)}`,
            sources.length && `Unread discovered sources: ${JSON.stringify(sources)}`,
            languageRules,
          ]
            .filter(Boolean)
            .join('\n'),
        newLearnings,
        budget - historyTokens - countTokens(`\n\n${instruction}`),
        round.remainingRounds,
        eligibleSources,
      )
      const turn = transport.runTurn({
        messages,
        userContent,
        jsonSchemaInstruction: sources.length ? searchAndReadInstruction : searchOnlyInstruction,
        canRead: sources.length > 0,
        parseJsonTurn,
        signal,
      })

      for await (const event of turn.events) {
        throwIfAborted(signal)
        if (event.type === 'decision') {
          const visibleUrls = new Set(sources.map(({ url }) => url))
          const nextTasks = event.value.nextTasks.flatMap(
            (task): OrchestratorTurnDecision['nextTasks'] => {
              if (task.action === 'search') return [task]
              const urls = task.urls.filter((url) => {
                const normalized = normalizeReadableUrl(url)
                return normalized !== undefined && visibleUrls.has(normalized)
              })
              return urls.length ? [{ ...task, urls }] : []
            },
          )
          yield { type: 'object', value: { ...event.value, nextTasks } }
        } else {
          yield event
        }
      }
      throwIfAborted(signal)
      messages.push(...turn.getMessagesToAppend('Review the next round summary for task outcomes.'))
    } finally {
      reflecting = false
    }
  }

  function getMessages(): ReadonlyArray<CoreMessage> {
    return structuredClone(messages)
  }

  return { seedInitialTurn, reflectAndPlan, getMessages }
}
