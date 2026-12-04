import { jsonSchema, tool } from 'ai'
import { z } from 'zod'
import { GENUI_COMPONENT_NAMES, GENUI_LIMITS } from '~~/shared/genui/index'
import type { AgentToolName } from '~~/shared/types/agent-thread'
import { searchConstraintsSchema, searchPlanSchema } from '~~/shared/utils/search-plan'

export function toolParameters<T extends z.ZodType>(schema: T) {
  const inputSchema = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
  return jsonSchema<z.output<T>>(inputSchema as Parameters<typeof jsonSchema>[0], {
    validate(value) {
      const parsed = schema.safeParse(value)
      return parsed.success
        ? { success: true, value: parsed.data }
        : { success: false, error: parsed.error }
    },
  })
}

const domainSchema = z
  .string()
  .max(253)
  .regex(/^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$/)
const parentNodeId = z.string().trim().min(1).max(128).optional()

export const planStepSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  status: z.enum(['pending', 'in_progress', 'completed', 'skipped']),
  note: z.string().trim().max(300).optional(),
})

export const scopeUpdateSchema = searchConstraintsSchema.extend({
  includeDomains: z.array(domainSchema).max(10).optional(),
  clearTimeWindow: z.boolean().optional(),
  includeDomainsMode: z.enum(['merge', 'replace']).optional(),
  excludeDomains: z.array(domainSchema).max(10).optional(),
  excludeDomainsMode: z.enum(['merge', 'replace']).optional(),
  scopeNotes: z.array(z.string().trim().min(1).max(300)).max(10).optional(),
  scopeNotesMode: z.enum(['append', 'replace']).optional(),
})

export const updatePlanInputSchema = z.object({
  goal: z.string().trim().min(1).max(500).optional(),
  steps: z.array(planStepSchema).min(1).max(12),
  scopeUpdate: scopeUpdateSchema.optional(),
})

export const clarificationQuestionSchema = z.object({
  id: z.string().trim().min(1).max(64),
  question: z.string().trim().min(1).max(400),
  kind: z.enum(['single', 'multi', 'text']).default('single'),
  options: z.array(z.string().trim().min(1).max(120)).max(6).optional(),
  allowCustom: z.boolean().default(true),
})

export const askUserInputSchema = z.object({
  intro: z.string().trim().max(400).optional(),
  questions: z.array(clarificationQuestionSchema).min(1).max(4),
})

export const searchTaskInputSchema = searchPlanSchema.extend({
  query: searchPlanSchema.shape.query.max(500),
  researchGoal: searchPlanSchema.shape.researchGoal.trim().max(500),
  includeDomains: scopeUpdateSchema.shape.includeDomains,
  parentNodeId,
})

export const researchSearchInputSchema = z.object({
  tasks: z.array(searchTaskInputSchema).min(1).max(4),
})

export const readSourcesInputSchema = z.object({
  urls: z
    .array(
      z
        .string()
        .max(2048)
        .url({ protocol: /^https?$/ }),
    )
    .min(1)
    .max(2),
  researchGoal: z.string().trim().min(1).max(500),
  parentNodeId,
})

export const writeReportInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  focusInstruction: z.string().trim().max(1000).optional(),
  sections: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
})

export const patchReportInputSchema = z
  .object({
    instruction: z.string().trim().min(1).max(2000),
    targetCitations: z.array(z.number().int().positive()).max(10).optional(),
    targetHeadings: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
    targetLearning: z.string().trim().min(1).max(2000).optional(),
  })
  .refine(
    (data) => Boolean(data.targetCitations?.length || data.targetHeadings?.length),
    'At least one of targetCitations or targetHeadings must be provided.',
  )

export interface ToolAvailability {
  canSearch: boolean
  canRead: boolean
  canWriteReport: boolean
  canPatchReport: boolean
  canAskUser: boolean
  canUpdatePlan: boolean
}

export const agentToolInputSchemas = {
  update_plan: updatePlanInputSchema,
  ask_user: askUserInputSchema,
  research_search: researchSearchInputSchema,
  read_sources: readSourcesInputSchema,
  write_report: writeReportInputSchema,
  patch_report: patchReportInputSchema,
} satisfies Record<AgentToolName, z.ZodType>

const definitions = {
  update_plan: {
    capability: 'canUpdatePlan',
    description:
      'Update the research plan and optionally apply the latest user scope constraints. When an entity needs verification, run a focused research_search first and wait for the result before calling this tool in a later batch.',
  },
  ask_user: {
    capability: 'canAskUser',
    description: 'Ask focused questions when a material ambiguity prevents reliable progress.',
  },
  research_search: {
    capability: 'canSearch',
    description:
      'Run 1 to 4 targeted searches, one evidence gap per query. Aim for 4–8 English words or a short phrase; keep exact titles and identifiers intact. For sourcePreference=primary, includeDomains may target a known authoritative host (github.com for repositories, arxiv.org for preprints, or a verified official site), within the user’s scope.',
  },
  read_sources: {
    capability: 'canRead',
    description:
      'Read one or two discovered or user-provided URLs to verify a specific research goal. Discovered URLs include registered links from the body of an already-read page.',
  },
  write_report: {
    capability: 'canWriteReport',
    description: 'Write a complete report using the verified evidence.',
  },
  patch_report: {
    capability: 'canPatchReport',
    description:
      'Revise selected sections or citations in the active report. Use targetHeadings to cover all affected sections, including the title and lead when adding or removing a comparison subject or changing the overall conclusion. Matching headings can be revised along with their text.',
  },
} as const satisfies Record<
  AgentToolName,
  { capability: keyof ToolAvailability; description: string }
>

function enabledToolNames(availability: ToolAvailability): AgentToolName[] {
  return (Object.keys(definitions) as AgentToolName[]).filter(
    (name) => availability[definitions[name].capability],
  )
}

const nativeTools = Object.fromEntries(
  (Object.keys(definitions) as AgentToolName[]).map((name) => [
    name,
    tool({
      description: definitions[name].description,
      inputSchema: toolParameters(agentToolInputSchemas[name]),
    }),
  ]),
)

export function buildAvailableTools(availability: ToolAvailability) {
  return Object.fromEntries(
    enabledToolNames(availability).map((name) => [name, nativeTools[name]!]),
  )
}

const uiSpecIdSchema = z.string().trim().min(1).max(64)
const jsonTurnUiSpecSchema = z.object({
  root: uiSpecIdSchema,
  elements: z.record(
    uiSpecIdSchema,
    z.object({
      type: z.enum(GENUI_COMPONENT_NAMES),
      props: z.record(z.string(), z.unknown()),
      children: z.array(z.string().max(64)).max(GENUI_LIMITS.maxChildrenPerNode).default([]),
    }),
  ),
})

export function buildAgentJsonTurnSchema(availability: ToolAvailability) {
  const variants = enabledToolNames(availability).map((name) =>
    z
      .object({ toolName: z.literal(name), args: agentToolInputSchemas[name] })
      .describe(definitions[name].description),
  )
  const [first, ...rest] = variants
  const entries = first ? z.discriminatedUnion('toolName', [first, ...rest]) : z.never()
  return z
    .object({
      reply: z.string().optional(),
      uiSpec: jsonTurnUiSpecSchema.optional(),
      toolCalls: z
        .array(entries)
        .max(variants.length ? 8 : 0)
        .optional(),
    })
    .refine(
      (data) => Boolean(data.reply?.trim() || data.uiSpec || data.toolCalls?.length),
      'Response must provide non-empty reply, a uiSpec, or at least one toolCall.',
    )
}
