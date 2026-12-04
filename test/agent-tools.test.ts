import assert from 'node:assert/strict'
import { it } from 'node:test'
import { z } from 'zod'
import {
  agentToolInputSchemas,
  buildAgentJsonTurnSchema,
  buildAvailableTools,
  patchReportInputSchema,
  toolParameters,
  type ToolAvailability,
} from '~~/lib/agent/tools'
import { findReportBlocksForPatch, listReportHeadings } from '~~/shared/utils/report-revision'
import { searchPlanningRules, searchQueryGuidance } from '~~/shared/utils/search-plan'

const enabled: ToolAvailability = {
  canSearch: true,
  canRead: true,
  canWriteReport: true,
  canPatchReport: true,
  canAskUser: true,
  canUpdatePlan: true,
}

it('exposes six nonempty AI SDK input schemas with the expected properties and required fields', async () => {
  const tools = buildAvailableTools(enabled)
  const expected = {
    update_plan: ['steps'],
    ask_user: ['questions'],
    research_search: ['tasks'],
    read_sources: ['urls', 'researchGoal'],
    write_report: [],
    patch_report: ['instruction'],
  }
  for (const name of Object.keys(expected) as (keyof typeof expected)[]) {
    const jsonSchema = await toolParameters(agentToolInputSchemas[name]).jsonSchema
    const inputSchema = tools[name]!.inputSchema
    assert.ok('jsonSchema' in inputSchema)
    assert.deepEqual(await inputSchema.jsonSchema, jsonSchema)
    assert.equal(jsonSchema.type, 'object')
    assert.ok(Object.keys(jsonSchema.properties ?? {}).length > 0, name)
    assert.deepEqual(jsonSchema.required ?? [], expected[name], name)
  }
  assert.equal(
    patchReportInputSchema.safeParse({
      instruction: 'revise',
      targetCitations: [],
      targetHeadings: [],
    }).success,
    false,
  )
  assert.equal(
    patchReportInputSchema.safeParse({ instruction: 'revise', targetHeadings: ['Methods'] })
      .success,
    true,
  )
})

it('uses the same capability cuts for native tools and JSON fallback', () => {
  assert.deepEqual(Object.keys(buildAvailableTools(enabled)), Object.keys(agentToolInputSchemas))
  const withoutReaderOrReport = { ...enabled, canRead: false, canPatchReport: false }
  assert.deepEqual(Object.keys(buildAvailableTools(withoutReaderOrReport)), [
    'update_plan',
    'ask_user',
    'research_search',
    'write_report',
  ])
  const exhausted = { ...enabled, canSearch: false, canRead: false }
  assert.deepEqual(Object.keys(buildAvailableTools(exhausted)), [
    'update_plan',
    'ask_user',
    'write_report',
    'patch_report',
  ])
  const finalize = { ...exhausted, canAskUser: false, canUpdatePlan: false, canPatchReport: false }
  assert.deepEqual(Object.keys(buildAvailableTools(finalize)), ['write_report'])
  const schema = buildAgentJsonTurnSchema(finalize)
  assert.equal(
    schema.safeParse({
      toolCalls: [
        { toolName: 'research_search', args: { tasks: [{ query: 'q', researchGoal: 'g' }] } },
      ],
    }).success,
    false,
  )
  assert.equal(
    schema.safeParse({ toolCalls: [{ toolName: 'write_report', args: {} }] }).success,
    true,
  )
  assert.equal(schema.safeParse({ reply: '   ' }).success, false)
})

it('shares search and patch guidance across tool modes without adding input restrictions', () => {
  const tools = buildAvailableTools(enabled)
  const fallback = buildAgentJsonTurnSchema(enabled)
  const json = JSON.stringify(z.toJSONSchema(fallback, { target: 'draft-7', io: 'input' }))
  for (const name of ['research_search', 'read_sources', 'patch_report']) {
    assert.ok(json.includes(JSON.stringify(tools[name]!.description)))
  }
  assert.match(tools.research_search!.description!, /4–8.*sourcePreference=primary.*github\.com/)
  assert.match(
    tools.patch_report!.description!,
    /targetHeadings.*title and lead.*Matching headings/,
  )
  for (const prompt of [searchPlanningRules, searchQueryGuidance('firecrawl')]) {
    assert.match(prompt, /4–8.*Avoid "OpenClaw agent skill.*use "OpenClaw repository license"/)
    assert.match(prompt, /Preserve exact error messages, standards, paper titles/)
  }

  const tasks = [
    {
      query: 'OpenClaw repository license',
      researchGoal: 'Verify the project license',
      sourcePreference: 'primary',
      includeDomains: ['github.com'],
    },
    {
      query: 'A full paper title where the exact wording is longer than eight words',
      researchGoal: 'Find the exact paper',
      sourcePreference: 'primary',
      includeDomains: ['arxiv.org'],
    },
  ]
  assert.deepEqual(agentToolInputSchemas.research_search.parse({ tasks }), { tasks })
  assert.equal(
    fallback.safeParse({ toolCalls: [{ toolName: 'research_search', args: { tasks } }] }).success,
    true,
  )
})

it('selects blocks by citation or nested heading, preserving order and CRLF offsets', () => {
  const report = [
    '# Summary',
    '',
    'Summary [2].',
    '',
    '## Methods',
    '',
    'Outline [1].',
    '',
    '### Detail [2]',
    '',
    'Sampling.',
    '',
    '```text',
    'ignore [2]',
    '```',
    '',
    '## Findings',
    '',
    'Result [2].',
    '',
  ].join('\r\n')
  assert.deepEqual(listReportHeadings(report), ['Summary', 'Methods', 'Detail [2]', 'Findings'])
  const selected = findReportBlocksForPatch(report, {
    citationNumbers: [1, 2],
    headingQueries: ['## METHODS'],
  })
  assert.deepEqual(
    selected.map(({ markdown }) => markdown.trim()),
    ['Summary [2].', '## Methods', 'Outline [1].', 'Sampling.', 'Result [2].'],
  )
  for (const block of selected) assert.equal(report.slice(block.id, block.end), block.markdown)
  assert.deepEqual(findReportBlocksForPatch(report, { headingQueries: ['missing'] }), [])
})
