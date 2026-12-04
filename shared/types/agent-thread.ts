import type {
  AiApiProtocol,
  AiReasoningEffort,
  ConfigAiProvider,
  ConfigWebSearchProvider,
  OrchestratorExecutionMode,
} from '~~/shared/types/config'
import type {
  ExtractionReasoningPass,
  ResearchLearning,
  ResearchReadTarget,
} from '~~/shared/types/research-session'
import type { ReportRevisionIssue } from '~~/shared/utils/report-revision'
import type { SearchAssessment } from '~~/shared/utils/search-assessment'
import type { SearchFailureReason } from '~~/shared/utils/search-failure'
import type { SearchConstraints, SearchLimitation, SearchPlan } from '~~/shared/utils/search-plan'

export type AgentBudgetPreset = 'auto' | 'quick' | 'standard' | 'deep' | 'custom'

export const AGENT_BUDGET_PRESETS = {
  auto: { maxSearches: 10, maxReads: 8 },
  quick: { maxSearches: 4, maxReads: 4 },
  standard: { maxSearches: 8, maxReads: 6 },
  deep: { maxSearches: 16, maxReads: 12 },
} as const satisfies Record<
  Exclude<AgentBudgetPreset, 'custom'>,
  { maxSearches: number; maxReads: number }
>

export const FOLLOWUP_BUDGET_TOPUP = {
  minRemainingSearches: 6,
  addSearches: 4,
  minRemainingReads: 4,
  addReads: 4,
} as const

export interface ThreadSettings {
  preset: AgentBudgetPreset
  maxSearches: number
  maxReads: number
  searchLanguage?: string
  orchestratorMode?: OrchestratorExecutionMode
}

export type ThreadStatus =
  'idle' | 'running' | 'awaiting_user' | 'interrupted' | 'completed' | 'error'
export type AgentToolName =
  'update_plan' | 'ask_user' | 'research_search' | 'read_sources' | 'write_report' | 'patch_report'
export type UserMessageKind = 'initial' | 'steering' | 'followup' | 'clarification'
export type ToolRunStatus = 'pending' | 'running' | 'completed' | 'error' | 'interrupted'
export type PlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'skipped'

export interface PlanStep {
  id: string
  title: string
  status: PlanStepStatus
  note?: string
}

export interface ClarificationQuestion {
  id: string
  question: string
  kind: 'single' | 'multi' | 'text'
  options?: string[]
  allowCustom?: boolean
}

export interface ToolProgressState {
  stage:
    'queued' | 'searching' | 'reading_source' | 'extracting' | 'writing_report' | 'patching_report'
  detail?: string
  completedCount?: number
  totalCount?: number
  activeNodeIds?: string[]
}

export interface ToolOutputSummary {
  status: 'ok' | 'no_evidence' | 'error' | 'interrupted' | 'budget_exhausted'
  message: string
  discoveredSourceCount?: number
  verifiedLearningCount?: number
  readPageCount?: number
  reportVersion?: number
  changedBlockCount?: number
  toolResultPayload: Record<string, unknown>
}

type OpenRouterReasoningDetailFields = {
  id?: string | null
  format?: string | null
  index?: number
}

export type OpenRouterReasoningDetail = OpenRouterReasoningDetailFields &
  (
    | { type: 'reasoning.text'; text?: string | null; signature?: string | null }
    | { type: 'reasoning.summary'; summary: string }
    | { type: 'reasoning.encrypted'; data: string }
  )

export type ReasoningProviderMetadata =
  | {
      type: 'responses'
      source: string
      items: {
        itemId?: string
        encryptedContent: string
        summary: string
        beforeToolCallId?: string
      }[]
    }
  | { type: 'openrouter-chat'; source: string; details: OpenRouterReasoningDetail[] }

export type AssistantMessagePart =
  | {
      type: 'reasoning'
      text: string
      streaming?: boolean
      providerMetadata?: ReasoningProviderMetadata
    }
  | { type: 'text'; markdown: string; interrupted?: boolean }
  | { type: 'plan'; goal?: string; steps: PlanStep[]; scopeVersion?: number }
  | {
      type: 'clarification'
      requestId: string
      intro?: string
      questions: ClarificationQuestion[]
      answered?: boolean
      supersededBySteering?: boolean
    }
  | {
      type: 'tool_call'
      callId: string
      toolName: AgentToolName
      input: Record<string, unknown>
      status: ToolRunStatus
      startedAtMs?: number
      durationMs?: number
      progress?: ToolProgressState
      outputSummary?: ToolOutputSummary
      linkedNodeIds?: string[]
    }

export interface UserThreadMessage {
  id: string
  role: 'user'
  content: string
  kind: UserMessageKind
  createdAt: string
  replyToRequestId?: string
}

export interface AssistantThreadMessage {
  id: string
  role: 'assistant'
  parts: AssistantMessagePart[]
  createdAt: string
  transportMode?: 'tools' | 'json'
}

export type ThreadMessage = UserThreadMessage | AssistantThreadMessage

export interface QueuedSteeringMessage {
  id: string
  content: string
  createdAt: string
  updatedAt?: string
}

export type BlackboardTaskStatus = 'verified' | 'no_evidence' | 'error'

export interface BlackboardLearning extends ResearchLearning {
  sourceNodeId: string
}

export interface BlackboardExecutedTask {
  nodeId: string
  parentNodeId: string
  action: 'search' | 'read'
  query: string
  researchGoal: string
  status: BlackboardTaskStatus
  learningCount: number
  followUpQuestions: string[]
  error?: string
}

export interface BlackboardSourceCandidate {
  url: string
  title?: string
  publishedAt?: string
  sourceNodeId: string
  read: boolean
}

export interface BlackboardScopeConstraints {
  searchConstraints: SearchConstraints
  excludeDomains: string[]
  scopeNotes: string[]
  version: number
}

export interface BlackboardBudget {
  maxSearches: number
  usedSearches: number
  maxReads: number
  usedReads: number
}

export interface BlackboardSnapshot extends BlackboardBudget {
  schemaVersion: 2
  rootQuery: string
  anchorNodeId: string
  scopeConstraints: BlackboardScopeConstraints
  /** Flat search constraints and steering fields for persistence/migration consumers. */
  baseConstraints: SearchConstraints &
    Pick<BlackboardScopeConstraints, 'excludeDomains' | 'scopeNotes'>
  /** Workspace budget group; serialized from the same counters as the flat migration fields. */
  budget: BlackboardBudget
  validNodeIds: string[]
  childCounters: Record<string, number>
  seenSearches: string[]
  extractedSourceHashes: Record<string, string[]>
  discoveredSources: BlackboardSourceCandidate[]
  attemptedReadUrls: string[]
  /** 1-based position is the permanent citation number. */
  learnings: BlackboardLearning[]
  executedTasks: BlackboardExecutedTask[]
}

export type ResearchGraphNodeKind = 'root' | 'search' | 'read' | 'followup'
export type ResearchGraphNodeStatus =
  | 'queued'
  | 'searching'
  | 'reading'
  | 'extracting'
  | 'completed'
  | 'no_evidence'
  | 'error'
  | 'interrupted'

export interface GraphSourceRef {
  url: string
  title?: string
  publishedAt?: string
  score?: number
  sourceType?: 'page' | 'search-result'
}

export interface ResearchGraphNode {
  id: string
  parentId?: string
  kind: ResearchGraphNodeKind
  label: string
  researchGoal?: string
  toolCallId?: string
  status: ResearchGraphNodeStatus
  searchPlan?: SearchPlan
  readUrls?: string[]
  searchAttempt?: number
  searchQueries?: string[]
  retrievedCount?: number
  workerVerifiedCount?: number
  readTargets?: ResearchReadTarget[]
  searchLimitations?: SearchLimitation[]
  searchAssessment?: SearchAssessment
  reasoningPasses?: ExtractionReasoningPass[]
  discoveredSources?: GraphSourceRef[]
  learningIndices: number[]
  verifiedCount: number
  error?: string
  searchFailureReason?: SearchFailureReason
  /** Epoch milliseconds for the start and completion; elapsed milliseconds for durations. */
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
  timings?: { searchMs?: number; readMs?: number; extractMs?: number }
  createdAt: string
  updatedAt: string
}

export interface ResearchGraphEdge {
  id: string
  source: string
  target: string
  kind: 'plan' | 'read' | 'followup'
}

export interface ResearchGraphSnapshot {
  nodes: ResearchGraphNode[]
  edges: ResearchGraphEdge[]
  selectedNodeId?: string
}

export interface ReportVersion {
  id: string
  version: number
  title: string
  markdown: string
  headings: string[]
  citationCount: number
  citedIndices: number[]
  /** Number of distinct evidence indices cited by this report. */
  citedCount?: number
  /** Number of evidence entries available when generating this report. */
  learningPoolCount?: number
  parentVersionId?: string
  patchSummary?: string
  changedBlockIds?: number[]
  sourceToolCallId?: string
  createdAt: string
}

/** Public identifiers and counts only; omit private model labels, endpoints, and raw errors. */
export interface ThreadRunMeta {
  mode?: 'server' | 'client'
  aiProvider?: ConfigAiProvider
  aiModel?: string
  extractorModel?: string
  apiProtocol?: Exclude<AiApiProtocol, 'auto'>
  reasoningEffort?: AiReasoningEffort
  searchProvider?: ConfigWebSearchProvider
  searchLanguage?: string
  transportFallbackReason?: 'native_tools_unsupported'
  tokenUsage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
}

export type ThreadDiagnosticEvent =
  | {
      type: 'turn_retry'
      occurredAt?: string
      turn?: number
      code?: 'validation' | 'truncated' | 'empty_turn'
      durationMs?: number
    }
  | {
      type: 'transport_fallback'
      occurredAt?: string
      turn?: number
      reason?: ThreadRunMeta['transportFallbackReason']
    }

export interface ResearchThread {
  schemaVersion: 2
  id: string
  title: string
  createdAt: string
  updatedAt: string
  status: ThreadStatus
  settings: ThreadSettings
  resolvedTransportMode?: 'tools' | 'json'
  runMeta?: ThreadRunMeta
  diagnosticEvents?: ThreadDiagnosticEvent[]
  currentPlan?: { goal?: string; steps: PlanStep[]; updatedAt: string }
  messages: ThreadMessage[]
  steeringQueue: QueuedSteeringMessage[]
  blackboard: BlackboardSnapshot
  graph: ResearchGraphSnapshot
  reports: ReportVersion[]
  activeReportId?: string
  lastError?: { message: string; code?: AgentErrorCode; retryable?: boolean; occurredAt: string }
  /** Local diagnostic for the most recent silent lead retry; not sent on agent requests. */
  lastRetry?: {
    turn: number
    code: 'validation' | 'truncated' | 'empty_turn'
    durationMs: number
    occurredAt: string
  }
}

export type AgentErrorCode =
  | 'network'
  | 'http'
  | 'upstream'
  | 'validation'
  | 'truncated'
  | 'empty_turn'
  | 'budget_exhausted'
  | 'timeout'
  | 'aborted'
  | 'unknown'

export interface AgentToolCall {
  callId: string
  toolName: AgentToolName
  args: Record<string, unknown>
}

export interface AgentTurnResult {
  finishReason?: string
  text: string
  reasoning: string
  reasoningProviderMetadata?: ReasoningProviderMetadata
  toolCalls: AgentToolCall[]
  resolvedMode: 'tools' | 'json'
  tokenUsage?: ThreadRunMeta['tokenUsage']
}

export type AgentTurnEvent =
  | { type: 'reasoning-delta'; delta: string }
  | { type: 'text-delta'; delta: string }
  | { type: 'tool-call'; toolCall: AgentToolCall }
  | { type: 'mode-fallback'; from: 'tools'; to: 'json'; reason: string }
  | { type: 'turn-complete'; result: AgentTurnResult }
  | {
      type: 'error'
      message: string
      code: AgentErrorCode
      retryable: boolean
      tokenUsage?: ThreadRunMeta['tokenUsage']
    }

export type AgentToolProgressEvent =
  | { type: 'searching'; nodeId: string; query: string; searchPlan: SearchPlan; attempt: number }
  | {
      type: 'search_complete'
      nodeId: string
      results: GraphSourceRef[]
      limitations: SearchLimitation[]
      retrievedCount?: number
    }
  | {
      type: 'reading_source'
      nodeId: string
      urls: string[]
      passId?: string
      targets?: ResearchReadTarget[]
    }
  | { type: 'read_target_complete'; nodeId: string; passId?: string; target: ResearchReadTarget }
  | {
      type: 'extracting'
      nodeId: string
      passId: string
      learningCount: number
      pass?: Omit<ExtractionReasoningPass, 'id' | 'content' | 'truncated' | 'readTargets'>
    }
  | {
      type: 'extracting_reasoning'
      nodeId: string
      passId: string
      passKind: ExtractionReasoningPass['kind']
      delta: string
    }
  | { type: 'report_reasoning'; delta: string }
  | { type: 'report_delta'; delta: string }
  | { type: 'worker_complete'; nodeId: string; outcome: WorkerNodeOutcome }
  | { type: 'report_complete'; outcome: WriteReportOutcome | PatchReportOutcome }
  | {
      type: 'worker_error'
      nodeId?: string
      message: string
      searchFailureReason?: SearchFailureReason
      revisionIssues?: Array<{
        blockId: number
        reason: ReportRevisionIssue['reason']
        invalidCitationNumbers: string[]
      }>
    }

export interface WorkerNodeOutcome {
  nodeId: string
  parentNodeId: string
  action: 'search' | 'read'
  status: BlackboardTaskStatus
  query: string
  researchGoal: string
  plan?: SearchPlan
  readUrls?: string[]
  attemptedSearches: SearchPlan[]
  discoveredSources: GraphSourceRef[]
  discoveredLinks?: Array<{ url: string; title?: string }>
  learnings: ResearchLearning[]
  followUpQuestions: string[]
  assessment?: SearchAssessment
  limitations: SearchLimitation[]
  readUrlsAttempted: string[]
  extractedSourceHashes: Record<string, string[]>
  error?: string
  searchFailureReason?: SearchFailureReason
  timings?: ResearchGraphNode['timings']
  tokenUsage?: ThreadRunMeta['tokenUsage']
}

export interface WriteReportOutcome {
  kind: 'write_report'
  title: string
  markdown: string
  headings: string[]
  citationCount: number
  citedIndices: number[]
  citedCount?: number
  learningPoolCount?: number
  tokenUsage?: ThreadRunMeta['tokenUsage']
}

export interface PatchReportOutcome {
  kind: 'patch_report'
  markdown: string
  headings: string[]
  citationCount: number
  citedIndices: number[]
  citedCount?: number
  learningPoolCount?: number
  tokenUsage?: ThreadRunMeta['tokenUsage']
  changedBlockIds: number[]
}
