import { z } from 'zod'
import type {
  AgentErrorCode as CoreAgentErrorCode,
  AgentToolName,
  AgentToolProgressEvent,
  AgentTurnEvent,
  AssistantMessagePart,
  PlanStep,
  ReasoningProviderMetadata,
  ThreadMessage,
  ThreadRunMeta,
} from '~~/shared/types/agent-thread'
import type { ConfigWebSearchProvider } from '~~/shared/types/config'
import { researchInputLimits, researchRequestLimits } from '~~/shared/utils/research-input'
import { researchLearningLimits, researchLearningSchema } from '~~/shared/utils/research-learning'
import { searchConstraintsSchema, searchPlanSchema } from '~~/shared/utils/search-plan'

export const searchLanguageSchema = z
  .string()
  .max(researchRequestLimits.language)
  .transform((value) => value.trim().split(/[-_]/)[0]?.toLowerCase())
  .pipe(z.enum(['en', 'zh', 'nl', 'ko', 'ja']))

export const searchProviderSchema = z.enum([
  'tavily',
  'firecrawl',
  'crw',
  'google-pse',
  'youcom',
  'parallel',
  'serply',
  'keenable',
  'exa',
  'webrouter',
] as const satisfies readonly ConfigWebSearchProvider[])

export const SERVER_TOOL_NAMES = [
  'research_search',
  'read_sources',
  'write_report',
  'patch_report',
] as const satisfies readonly AgentToolName[]
export const AGENT_TOOL_NAMES = [
  'update_plan',
  'ask_user',
  ...SERVER_TOOL_NAMES,
] as const satisfies readonly AgentToolName[]
export const agentToolNameSchema = z.enum(AGENT_TOOL_NAMES)
export const serverToolNameSchema = z.enum(SERVER_TOOL_NAMES)
export type ServerToolName = z.infer<typeof serverToolNameSchema>

export const agentApiLimits = {
  messages: 120,
  userMessageChars: 32_000,
  assistantTextChars: 64_000,
  reasoningChars: 64_000,
  reasoningMetadataBytes: 192 * 1024,
  historyReasoningMetadataBytes: 512 * 1024,
  toolResultChars: 32_000,
  toolCallsPerMessage: 16,
  planSteps: 20,
  unreadCandidates: 100,
  executedTasks: 100,
  attemptedReadUrls: 100,
  reportHeadings: 100,
  reportHeadingChars: 500,
  historicalQuestions: 5,
  questionChars: 400,
  shortDateChars: 64,
  instructionChars: 2_000,
  callIdChars: 128,
  urlChars: researchLearningLimits.url,
} as const

const boundedText = (max: number) => z.string().trim().min(1).max(max)
const language = boundedText(researchRequestLimits.language).regex(/^[\p{L}\p{M}\d _()-]+$/u)
const nodeId = boundedText(researchRequestLimits.nodeId)
const rootQuery = boundedText(researchRequestLimits.originalQuery)
const url = z.string().min(1).max(agentApiLimits.urlChars)
const title = z.string().max(researchLearningLimits.title)
const budgetCount = z.number().int().min(0).max(64)
const shortDate = boundedText(agentApiLimits.shortDateChars)

const constraintsSchema = searchConstraintsSchema.strict().extend({
  includeDomains: searchConstraintsSchema.shape.includeDomains
    .unwrap()
    .element.max(253)
    .array()
    .max(10)
    .optional(),
})
const scopeConstraintsSchema = z.strictObject({
  searchConstraints: constraintsSchema,
  excludeDomains: z.array(boundedText(253)).max(100),
  scopeNotes: z.array(boundedText(300)).max(100),
  version: z.number().int().nonnegative(),
})
const strictLearningSchema = researchLearningSchema.strict().extend({
  evidence: researchLearningSchema.shape.evidence.unwrap().strict().optional(),
})

export const planStepSchema = z.strictObject({
  id: boundedText(64),
  title: boundedText(300),
  status: z.enum(['pending', 'in_progress', 'completed', 'skipped']),
  note: z.string().max(300).optional(),
})
const planFields = {
  goal: boundedText(500).optional(),
  steps: z.array(planStepSchema).max(agentApiLimits.planSteps),
}

export const blackboardContextSchema = z.strictObject({
  rootQuery,
  anchorNodeId: nodeId,
  scopeConstraints: scopeConstraintsSchema,
  budget: z.strictObject({
    maxSearches: budgetCount,
    usedSearches: budgetCount,
    maxReads: budgetCount,
    usedReads: budgetCount,
  }),
  discoveredSources: z
    .array(
      z.strictObject({
        url,
        title: title.optional(),
        publishedAt: shortDate.optional(),
        sourceNodeId: nodeId,
        read: z.boolean(),
      }),
    )
    .max(agentApiLimits.unreadCandidates),
  attemptedReadUrls: z.array(url).max(agentApiLimits.attemptedReadUrls),
  executedTasks: z
    .array(
      z.strictObject({
        nodeId,
        parentNodeId: nodeId,
        action: z.enum(['search', 'read']),
        query: z.string().max(500),
        researchGoal: z.string().max(researchRequestLimits.originalQuery),
        status: z.enum(['verified', 'no_evidence', 'error']),
        learningCount: z.number().int().nonnegative(),
        followUpQuestions: z.array(z.string().max(500)).max(3),
        error: z.string().max(1_000).optional(),
      }),
    )
    .max(agentApiLimits.executedTasks),
  learnings: z
    .array(z.strictObject({ url, title: title.optional(), learning: z.string().max(1_000) }))
    .max(researchInputLimits.learnings),
})

// Historical model arguments/results have arbitrary keys. Bound their shape before JSON.stringify
// in the transport without recursively parsing caller-controlled depth.
const boundedJsonRecord = z.record(z.string().max(64), z.unknown()).refine((record) => {
  const pending: { value: unknown; depth: number }[] = [{ value: record, depth: 0 }]
  let visited = 0
  while (pending.length) {
    const { value, depth } = pending.pop()!
    if (++visited > 2_048 || depth > 12) return false
    if (value === null || typeof value === 'boolean') continue
    if (typeof value === 'number' && Number.isFinite(value)) continue
    if (typeof value === 'string' && value.length <= agentApiLimits.toolResultChars) continue
    if (!value || typeof value !== 'object') return false
    const entries = Object.entries(value)
    if (entries.length > 256 || entries.some(([key]) => key.length > 64)) return false
    for (const [, child] of entries) pending.push({ value: child, depth: depth + 1 })
  }
  return JSON.stringify(record).length <= agentApiLimits.toolResultChars
}, 'Tool data must be a bounded JSON object')

const historicalToolCall = z.strictObject({
  type: z.literal('tool_call'),
  callId: boundedText(agentApiLimits.callIdChars),
  toolName: agentToolNameSchema,
  input: boundedJsonRecord,
  status: z.enum(['pending', 'running', 'completed', 'error', 'interrupted']),
  linkedNodeIds: z.array(nodeId).max(16).optional(),
  progress: z
    .strictObject({
      stage: z.enum([
        'queued',
        'searching',
        'reading_source',
        'extracting',
        'writing_report',
        'patching_report',
      ]),
      detail: z.string().max(1_000).optional(),
      completedCount: z.number().int().nonnegative().optional(),
      totalCount: z.number().int().nonnegative().optional(),
      activeNodeIds: z.array(nodeId).max(16).optional(),
    })
    .optional(),
  outputSummary: z
    .strictObject({
      status: z.enum(['ok', 'no_evidence', 'error', 'interrupted', 'budget_exhausted']),
      message: z.string().max(1_000),
      discoveredSourceCount: z.number().int().nonnegative().optional(),
      verifiedLearningCount: z.number().int().nonnegative().optional(),
      readPageCount: z.number().int().nonnegative().optional(),
      reportVersion: z.number().int().positive().optional(),
      changedBlockCount: z.number().int().nonnegative().optional(),
      toolResultPayload: boundedJsonRecord,
    })
    .optional(),
})

const messageFields = { id: boundedText(128), createdAt: shortDate }
const opaqueReasoning = z.string().min(1).max(agentApiLimits.reasoningMetadataBytes)
const routerDetailFields = {
  id: z.string().max(256).nullish(),
  format: z.string().max(64).nullish(),
  index: z.number().int().nonnegative().optional(),
}
const routerReasoningDetails = z.discriminatedUnion('type', [
  z.object({
    ...routerDetailFields,
    type: z.literal('reasoning.text'),
    text: z.string().max(agentApiLimits.reasoningChars).nullish(),
    signature: opaqueReasoning.nullish(),
  }),
  z.object({
    ...routerDetailFields,
    type: z.literal('reasoning.summary'),
    summary: z.string().max(agentApiLimits.reasoningChars),
  }),
  z.object({
    ...routerDetailFields,
    type: z.literal('reasoning.encrypted'),
    data: opaqueReasoning,
  }),
])
const reasoningSource = z.string().regex(/^[a-f0-9]{64}$/)
const reasoningMetadataEncoder = new TextEncoder()
export function reasoningMetadataBytes(metadata: ReasoningProviderMetadata) {
  return reasoningMetadataEncoder.encode(JSON.stringify(metadata)).byteLength
}

export const reasoningProviderMetadataSchema = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('responses'),
      source: reasoningSource,
      items: z
        .array(
          z.strictObject({
            itemId: z.string().min(1).max(256).optional(),
            encryptedContent: opaqueReasoning,
            summary: z.string().max(agentApiLimits.reasoningChars),
            beforeToolCallId: z.string().min(1).max(agentApiLimits.callIdChars).optional(),
          }),
        )
        .min(1)
        .max(32),
    }),
    z.strictObject({
      type: z.literal('openrouter-chat'),
      source: reasoningSource,
      details: z.array(routerReasoningDetails).min(1).max(32),
    }),
  ])
  .refine(
    (metadata) => reasoningMetadataBytes(metadata) <= agentApiLimits.reasoningMetadataBytes,
    'Reasoning metadata exceeds the message limit',
  )

function partsReasoningMetadataBytes(parts: AssistantMessagePart[]) {
  return parts.reduce(
    (total, part) =>
      part.type === 'reasoning' && part.providerMetadata
        ? total + reasoningMetadataBytes(part.providerMetadata)
        : total,
    0,
  )
}

export const agentThreadMessageSchema = z.discriminatedUnion('role', [
  z.strictObject({
    ...messageFields,
    role: z.literal('user'),
    kind: z.enum(['initial', 'steering', 'followup', 'clarification']),
    content: z.string().min(1).max(agentApiLimits.userMessageChars),
    replyToRequestId: boundedText(agentApiLimits.callIdChars).optional(),
  }),
  z.strictObject({
    ...messageFields,
    role: z.literal('assistant'),
    transportMode: z.enum(['tools', 'json']).optional(),
    parts: z
      .array(
        z.discriminatedUnion('type', [
          z.strictObject({
            type: z.literal('text'),
            markdown: z.string().max(agentApiLimits.assistantTextChars),
            interrupted: z.boolean().optional(),
          }),
          z.strictObject({
            type: z.literal('reasoning'),
            text: z.string().max(agentApiLimits.reasoningChars),
            streaming: z.boolean().optional(),
            providerMetadata: reasoningProviderMetadataSchema.optional(),
          }),
          z.strictObject({
            type: z.literal('plan'),
            ...planFields,
            scopeVersion: z.number().int().nonnegative().optional(),
          }),
          z.strictObject({
            type: z.literal('clarification'),
            requestId: boundedText(agentApiLimits.callIdChars),
            intro: z.string().max(400).optional(),
            questions: z
              .array(
                z.strictObject({
                  id: boundedText(64),
                  question: boundedText(agentApiLimits.questionChars),
                  kind: z.enum(['single', 'multi', 'text']),
                  options: z.array(z.string().max(120)).max(6).optional(),
                  allowCustom: z.boolean().optional(),
                }),
              )
              .max(agentApiLimits.historicalQuestions),
            answered: z.boolean().optional(),
            supersededBySteering: z.boolean().optional(),
          }),
          historicalToolCall,
        ]),
      )
      .max(32)
      .refine(
        (parts) =>
          parts.filter((part) => part.type === 'tool_call').length <=
          agentApiLimits.toolCallsPerMessage,
        'Too many historical tool calls in one message',
      )
      .refine(
        (parts) => partsReasoningMetadataBytes(parts) <= agentApiLimits.reasoningMetadataBytes,
        'Reasoning metadata exceeds the message limit',
      ),
  }),
])

/** The wire format is the local transport request with its runtime AbortSignal omitted. */
export const agentTurnRequestSchema = z.strictObject({
  messages: z
    .array(agentThreadMessageSchema)
    .min(1)
    .max(agentApiLimits.messages)
    .refine(
      (messages) =>
        messages.reduce(
          (bytes, message) =>
            message.role === 'assistant'
              ? bytes + partsReasoningMetadataBytes(message.parts)
              : bytes,
          0,
        ) <= agentApiLimits.historyReasoningMetadataBytes,
      'Reasoning metadata exceeds the history limit',
    ),
  blackboard: blackboardContextSchema,
  currentPlan: z.strictObject({ ...planFields, updatedAt: shortDate }).optional(),
  activeReportSummary: z
    .strictObject({
      version: z.number().int().positive(),
      title,
      headings: z
        .array(z.string().max(agentApiLimits.reportHeadingChars))
        .max(agentApiLimits.reportHeadings),
      citationCount: z.number().int().min(0).max(researchInputLimits.learnings),
    })
    .optional(),
  availability: z.strictObject({
    canSearch: z.boolean(),
    canRead: z.boolean(),
    canWriteReport: z.boolean(),
    canPatchReport: z.boolean(),
    canAskUser: z.boolean(),
    canUpdatePlan: z.boolean(),
  }),
  language,
  searchLanguage: searchLanguageSchema.optional(),
  searchProvider: searchProviderSchema.optional(),
  mode: z.enum(['auto', 'tools', 'json']).default('auto'),
})

const evidenceWorkerFields = {
  nodeId,
  parentNodeId: nodeId,
  rootQuery,
  language,
  scopeConstraints: scopeConstraintsSchema,
  coveredSourceHashes: z
    .record(url, z.array(z.string().min(1).max(64)).max(32))
    .refine((hashes) => Object.keys(hashes).length <= researchInputLimits.learnings),
  attemptedReadUrls: z.array(url).max(200),
  numFollowUpQuestions: z.number().int().min(0).max(5).optional(),
}
export const researchSearchToolInputSchema = z.strictObject({
  ...evidenceWorkerFields,
  plan: searchPlanSchema.strict().extend({
    ...constraintsSchema.shape,
    query: searchPlanSchema.shape.query.max(researchRequestLimits.query),
    researchGoal: searchPlanSchema.shape.researchGoal.max(researchRequestLimits.query),
  }),
  searchLanguage: searchLanguageSchema.optional(),
  remainingReads: budgetCount,
})
export const readSourcesToolInputSchema = z.strictObject({
  ...evidenceWorkerFields,
  urls: z.array(url).min(1).max(2),
  researchGoal: boundedText(researchRequestLimits.query),
})

const reportWorkerFields = {
  rootQuery,
  language,
  learnings: z.array(strictLearningSchema).min(1).max(researchInputLimits.learnings),
}
export const writeReportToolInputSchema = z.strictObject({
  ...reportWorkerFields,
  title: boundedText(200).optional(),
  focusInstruction: z.string().max(agentApiLimits.instructionChars).optional(),
  sections: z.array(boundedText(120)).max(12).optional(),
})
export const patchReportToolInputSchema = z
  .strictObject({
    ...reportWorkerFields,
    currentReport: z
      .string()
      .min(1)
      .max(40 * 20_000),
    currentCitationCount: z.number().int().min(0).max(researchInputLimits.learnings),
    instruction: boundedText(agentApiLimits.instructionChars),
    targetCitations: z.array(z.number().int().positive()).max(10).optional(),
    targetHeadings: z.array(boundedText(200)).max(6).optional(),
    targetLearning: boundedText(researchLearningLimits.learning).optional(),
    includeDocumentIntro: z.boolean().optional(),
  })
  .refine(
    (input) => Boolean(input.targetCitations?.length || input.targetHeadings?.length),
    'At least one target citation or heading is required',
  )

export const agentToolRequestSchema = z.discriminatedUnion('toolName', [
  z.strictObject({ toolName: z.literal('research_search'), input: researchSearchToolInputSchema }),
  z.strictObject({ toolName: z.literal('read_sources'), input: readSourcesToolInputSchema }),
  z.strictObject({ toolName: z.literal('write_report'), input: writeReportToolInputSchema }),
  z.strictObject({ toolName: z.literal('patch_report'), input: patchReportToolInputSchema }),
])
export type AgentTurnRequest = z.infer<typeof agentTurnRequestSchema>
export type AgentToolRequest = z.infer<typeof agentToolRequestSchema>

export function projectAgentPlan({ goal, steps }: { goal?: string; steps: PlanStep[] }) {
  return {
    goal: goal?.trim().slice(0, 500) || undefined,
    steps: steps.slice(0, agentApiLimits.planSteps).map(({ id, title, status, note }) => ({
      id: id.trim().slice(0, 64),
      title: title.trim().slice(0, 300),
      status,
      note: note?.slice(0, 300),
    })),
  }
}

function projectHistoricalRecord(record: Record<string, unknown>) {
  const parsed = boundedJsonRecord.safeParse(record)
  return parsed.success ? parsed.data : { truncated: true }
}

function projectAssistantPart(
  part: AssistantMessagePart,
  keepReasoningMetadata: (
    metadata: ReasoningProviderMetadata,
  ) => ReasoningProviderMetadata | undefined,
): AssistantMessagePart {
  switch (part.type) {
    case 'reasoning':
      return {
        type: part.type,
        text: part.text.slice(0, agentApiLimits.reasoningChars),
        streaming: part.streaming,
        providerMetadata: part.providerMetadata && keepReasoningMetadata(part.providerMetadata),
      }
    case 'text':
      return {
        type: part.type,
        markdown: part.markdown.slice(0, agentApiLimits.assistantTextChars),
        interrupted: part.interrupted,
      }
    case 'plan':
      return { type: part.type, ...projectAgentPlan(part), scopeVersion: part.scopeVersion }
    case 'clarification':
      return {
        type: part.type,
        requestId: part.requestId.trim().slice(0, agentApiLimits.callIdChars),
        intro: part.intro?.slice(0, 400),
        questions: part.questions
          .filter(({ question }) => question.trim())
          .slice(0, agentApiLimits.historicalQuestions)
          .map(({ id, question, kind, options, allowCustom }) => ({
            id: id.trim().slice(0, 64),
            question: question.trim().slice(0, agentApiLimits.questionChars),
            kind,
            options: options?.slice(0, 6).map((option) => option.slice(0, 120)),
            allowCustom,
          })),
        answered: part.answered,
        supersededBySteering: part.supersededBySteering,
      }
    case 'tool_call': {
      const { type, callId, toolName, input, status, linkedNodeIds, progress, outputSummary } = part
      const projectNodeIds = (ids?: string[]) =>
        ids?.slice(0, 16).map((id) => id.trim().slice(0, researchRequestLimits.nodeId))
      return {
        type,
        callId: callId.trim().slice(0, agentApiLimits.callIdChars),
        toolName,
        input: projectHistoricalRecord(input),
        status,
        linkedNodeIds: projectNodeIds(linkedNodeIds),
        progress: progress && {
          stage: progress.stage,
          detail: progress.detail?.slice(0, 1_000),
          completedCount: progress.completedCount,
          totalCount: progress.totalCount,
          activeNodeIds: projectNodeIds(progress.activeNodeIds),
        },
        outputSummary: outputSummary && {
          status: outputSummary.status,
          message: outputSummary.message.slice(0, 1_000),
          discoveredSourceCount: outputSummary.discoveredSourceCount,
          verifiedLearningCount: outputSummary.verifiedLearningCount,
          readPageCount: outputSummary.readPageCount,
          reportVersion: outputSummary.reportVersion,
          changedBlockCount: outputSummary.changedBlockCount,
          toolResultPayload: projectHistoricalRecord(outputSummary.toolResultPayload),
        },
      }
    }
  }
}

export function projectAgentHistory(messages: readonly ThreadMessage[]): ThreadMessage[] {
  let historyBudget = agentApiLimits.historyReasoningMetadataBytes
  const newestFirst = messages.slice(-agentApiLimits.messages).reverse()
  const history = newestFirst.map((message): ThreadMessage => {
    const id = message.id.trim().slice(0, 128)
    const createdAt = message.createdAt.trim().slice(0, agentApiLimits.shortDateChars)
    if (message.role === 'user') {
      return {
        id,
        createdAt,
        role: message.role,
        kind: message.kind,
        content: message.content.slice(0, agentApiLimits.userMessageChars),
        replyToRequestId: message.replyToRequestId?.trim().slice(0, agentApiLimits.callIdChars),
      }
    }
    let toolCalls = 0
    let messageBudget: number = agentApiLimits.reasoningMetadataBytes
    return {
      id,
      createdAt,
      role: message.role,
      transportMode: message.transportMode,
      parts: message.parts
        .slice(-32)
        .filter(
          (part) => part.type !== 'tool_call' || ++toolCalls <= agentApiLimits.toolCallsPerMessage,
        )
        .map((part) =>
          projectAssistantPart(part, (metadata) => {
            const parsed = reasoningProviderMetadataSchema.safeParse(metadata)
            if (!parsed.success) return
            const size = reasoningMetadataBytes(parsed.data)
            if (size > messageBudget || size > historyBudget) return
            messageBudget -= size
            historyBudget -= size
            return parsed.data
          }),
        ),
    }
  })
  return history.reverse()
}

export type AgentServerErrorCode = CoreAgentErrorCode | 'ssrf_blocked'
export type AgentToolServerError = {
  type: 'error'
  code: AgentServerErrorCode
  message: string
  retryable: boolean
  nodeId?: string
}
export type AgentTurnSSEEvent =
  | AgentTurnEvent
  | {
      type: 'meta'
      resolvedMode: 'tools' | 'json'
      provider?: ThreadRunMeta['aiProvider']
      model?: string
      extractorModel?: string
      apiProtocol?: ThreadRunMeta['apiProtocol']
      reasoningEffort?: ThreadRunMeta['reasoningEffort']
      searchProvider?: ThreadRunMeta['searchProvider']
      searchLanguage?: string
    }
export type AgentToolSSEEvent = AgentToolProgressEvent | AgentToolServerError
