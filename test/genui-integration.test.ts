import assert from 'node:assert/strict'
import { afterEach, it } from 'node:test'
import {
  MockLanguageModelV3,
  modelFinish,
  modelStream,
  modelText,
  type MockModelCall,
} from './helpers/mock-language-model.ts'
import { buildAgentBlackboardContext, buildAgentSystemPrompt } from '~~/lib/agent/prompts'
import { buildAgentJsonTurnSchema } from '~~/lib/agent/tools'
import {
  buildCoreMessagesFromThread,
  runAgentTurnLocal,
  type AgentTurnRequest,
} from '~~/lib/agent/transport'
import { runPatchReportWorker, runWriteReportWorker } from '~~/lib/agent/workers'
import { countTokens } from '~~/lib/ai/providers'
import { createResearchBlackboard } from '~~/lib/core/research-blackboard'
import {
  buildGenUIPrompt,
  degradeSpecsInMarkdown,
  specToJsonlFence,
  splitMixedMarkdownAndSpecs,
  type GenUISpec,
} from '~~/shared/genui/index'
import { markdownParser } from '~~/shared/utils/markdown-blocks'
import {
  applyReportRevision,
  findCitedReportBlocks,
  findReportBlocksForPatch,
} from '~~/shared/utils/report-revision'
import { appendReportSources, splitMarkdownBlocks } from '~/utils/markdown'

const aiConfig = { provider: 'openai-compatible', model: 'test' } as const
const goal = 'Compare project costs'
const request: AgentTurnRequest = {
  messages: [{ id: 'user', role: 'user', kind: 'initial', content: goal, createdAt: '' }],
  blackboard: buildAgentBlackboardContext(
    createResearchBlackboard({ rootQuery: goal }).serialize(),
  ),
  availability: {
    canSearch: false,
    canRead: false,
    canWriteReport: true,
    canPatchReport: false,
    canAskUser: false,
    canUpdatePlan: false,
  },
  language: 'en',
  mode: 'json',
}

function costSpec(price = 900, citations = [3]): GenUISpec {
  return {
    root: 'costs',
    elements: {
      costs: {
        type: 'DataTable',
        props: {
          title: 'Project costs',
          columns: [
            { key: 'project', label: 'Project' },
            { key: 'cost', label: 'Cost', align: 'right' },
          ],
          rows: [{ cells: { project: 'A | B', cost: price }, citations }],
        },
      },
    },
  }
}

const visual = specToJsonlFence(costSpec())
const report = `# Results\n\nOpening [1].\n\n## Costs\n\n${visual}\n\n## Outlook\n\nTail.`
const learnings = [1, 2, 3].map((index) => ({
  url: `https://example.com/finding-${index}`,
  title: `Finding ${index}`,
  learning: `Verified cost finding ${index}`,
}))

const globals = globalThis as typeof globalThis & { getLanguageModel?: () => MockLanguageModelV3 }
const originalModel = globals.getLanguageModel
afterEach(() => {
  globals.getLanguageModel = originalModel
})

function stubModel(output: string) {
  const model = new MockLanguageModelV3({
    async doStream() {
      return modelStream([...modelText(output), modelFinish()])
    },
  })
  return { model, requests: model.doStreamCalls }
}

async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = []
  for await (const event of stream) events.push(event)
  return events
}

function userPrompt(request: MockModelCall) {
  return request.prompt
    .filter(({ role }) => role === 'user')
    .flatMap(({ content }) => content.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
    .join('\n')
}

it('caps both GenUI prompts and adds the chat instructions after the existing search rules', () => {
  const chat = buildGenUIPrompt('chat')
  const report = buildGenUIPrompt('report')
  for (const prompt of [chat, report]) assert.ok(countTokens(prompt) <= 450)
  assert.match(chat, /Max 1 per reply.*Never for greetings, clarification, short facts or progress/)
  assert.match(chat, /Do not repeat the new report’s MetricGrid/)
  assert.match(report, /Max 1–3 per report/)
  assert.doesNotMatch(report, /Do not repeat the new report/)
  for (const prompt of [chat, report]) {
    assert.match(
      prompt,
      /ChartBlock for comparable numbers, MetricGrid for key specs, ProsCons for tradeoffs/,
    )
    assert.match(
      prompt,
      /MetricCard\.unit only for numeric-only value strings; omit for "2 核 \/ 4 GB"/,
    )
  }
  const system = buildAgentSystemPrompt()
  assert.ok(system.endsWith(chat))
  assert.match(system, /Simple factual or current single-point lookups/)
  assert.match(system, /Choose search query languages according to the topic/)
})

it('advertises optional uiSpec with or without reply and streams it as one normalized fence', async () => {
  const schema = buildAgentJsonTurnSchema(request.availability)
  for (const reply of ['  Costs from verified evidence.  ', undefined]) {
    const payload = { reply, uiSpec: costSpec() }
    assert.ok(schema.safeParse(payload).success)
    const { model, requests } = stubModel(JSON.stringify(payload))
    const events = await collect(runAgentTurnLocal(request, aiConfig, () => model))
    assert.deepEqual(
      events.map(({ type }) => type),
      ['text-delta', 'turn-complete'],
    )
    const [delta, done] = events
    assert.ok(delta?.type === 'text-delta' && done?.type === 'turn-complete')
    assert.equal(delta.delta, done.result.text)
    assert.equal(done.result.resolvedMode, 'json')
    assert.equal(delta.delta.startsWith(reply ? `${reply.trim()}\n\n` : '```spec'), true)
    const [spec, duplicate] = splitMixedMarkdownAndSpecs(delta.delta).filter(
      ({ type }) => type === 'spec',
    )
    assert.ok(spec?.spec && spec.closed)
    assert.equal(duplicate, undefined)
    assert.deepEqual(spec.spec.elements.costs?.props.rows, costSpec().elements.costs?.props.rows)
    const instruction = userPrompt(requests[0]!)
    assert.match(instruction, /Optional uiSpec may carry one structured visual spec/)
    assert.match(instruction, /"uiSpec":\{"type":"object"/)
  }
  assert.equal(schema.safeParse({ uiSpec: 'not an object' }).success, false)
})

it('drops invalid JSON mode visuals while preserving valid prose and tool calls', async () => {
  const oversized = costSpec()
  oversized.elements.costs!.props.rows = Array.from({ length: 50 }, () => ({
    cells: { project: '測'.repeat(300), cost: 900 },
    citations: [3],
  }))
  const toolCalls = [{ toolName: 'write_report', args: { title: 'Costs' } }]
  for (const uiSpec of ['bad shape', { ...costSpec(), root: 'missing' }, oversized]) {
    const { model } = stubModel(JSON.stringify({ reply: 'Still useful', uiSpec, toolCalls }))
    const events = await collect(runAgentTurnLocal(request, aiConfig, () => model))
    assert.deepEqual(
      events.map(({ type }) => type),
      ['text-delta', 'tool-call', 'turn-complete'],
    )
    assert.deepEqual(events[0], { type: 'text-delta', delta: 'Still useful' })
    const complete = events.find(({ type }) => type === 'turn-complete')
    assert.deepEqual(
      complete?.result.toolCalls.map(({ toolName, args }) => ({ toolName, args })),
      toolCalls,
    )
  }
  for (const uiSpec of [null, { ...costSpec(), root: 'missing' }]) {
    const { model } = stubModel(JSON.stringify({ uiSpec }))
    const [event] = await collect(runAgentTurnLocal(request, aiConfig, () => model))
    assert.equal(event?.type === 'error' && event.code, 'empty_turn')
  }
})

it('compacts historical assistant visuals for both transport modes while preserving stored text', () => {
  const examples = '```md\nA normal code example.\n```'
  const text = `Historical answer.\n\n${visual}\n\n${examples}`
  const messages: AgentTurnRequest['messages'] = [
    ...request.messages,
    { id: 'reply', role: 'assistant', createdAt: '', parts: [{ type: 'text', markdown: text }] },
    {
      id: 'next',
      role: 'user',
      kind: 'initial',
      content: `Review this example:\n${visual}`,
      createdAt: '',
    },
  ]
  for (const mode of ['tools', 'json'] as const) {
    const projected = buildCoreMessagesFromThread({
      messages,
      mode,
      dynamicContext: '',
    })
    const assistant = projected.find(({ role }) => role === 'assistant')
    assert.equal(typeof assistant?.content, 'string')
    const reply =
      mode === 'json' ? JSON.parse(assistant!.content as string).reply : assistant?.content
    assert.match(reply, /Historical answer\./)
    assert.match(reply, /\| A \\\| B \| 900 \[3\] \|/)
    assert.ok(reply.includes(examples))
    assert.doesNotMatch(reply, /```spec|\/elements\/costs/)
    assert.ok(countTokens(reply) < countTokens(text))
    assert.equal(projected.at(-1)?.content, `Review this example:\n${visual}`)
  }
  assert.deepEqual(messages[1] && 'parts' in messages[1] && messages[1].parts[0], {
    type: 'text',
    markdown: text,
  })
})

it('streams report visuals and retains their evidence in GFM Markdown and printable HTML', async () => {
  const { model, requests } = stubModel(`${report}\n\n## Sources\n\nModel-generated appendix.`)
  globals.getLanguageModel = () => model
  const events = await collect(
    runWriteReportWorker(
      { rootQuery: goal, language: 'zh', title: 'Results', learnings },
      { aiConfig },
    ),
  )
  const prompt = userPrompt(requests[0]!)
  assert.ok(prompt.includes(buildGenUIPrompt('report')))
  assert.match(prompt, /Requested title: Results/)
  assert.match(prompt, /Respond in 中文/)
  assert.ok(events.some((event) => event.type === 'report_delta' && event.delta.includes(visual)))
  const outcome = events.find(({ type }) => type === 'report_complete')?.outcome
  assert.ok(outcome)
  assert.equal(outcome.markdown, report)
  assert.deepEqual(outcome.citedIndices, [1, 3])
  const copied = degradeSpecsInMarkdown(outcome.markdown)
  const exported = appendReportSources(
    copied,
    outcome.citedIndices.map((citationNumber) => ({
      ...learnings[citationNumber - 1]!,
      citationNumber,
    })),
  )
  assert.match(copied, /\| A \\\| B \| 900 \[3\] \|/)
  assert.match(exported, /## Sources\n\n.*Finding 1.*\n.*\\\[3\\\] Finding 3/)
  assert.doesNotMatch(exported, /```spec|\/elements\/costs|Finding 2/)
  assert.match(markdownParser.parse(exported), /<table>[\s\S]*<td>A \| B<\/td>/)
})

it('patches a spec by source or heading and preserves its final top-level highlight ID', async () => {
  const unrelated = '~~~spec\n[3] in a regular code example\n~~~'
  const currentReport = `${report}\n\n${unrelated}`.replaceAll('\n', '\r\n')
  const blocks = findCitedReportBlocks(currentReport, 3)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.markdown.trim().replaceAll('\r\n', '\n'), visual)
  assert.deepEqual(findReportBlocksForPatch(currentReport, { citationNumbers: [3] }), blocks)
  const [heading, ...section] = findReportBlocksForPatch(currentReport, {
    headingQueries: ['Costs'],
  })
  assert.equal(heading?.markdown.trim(), '## Costs')
  assert.deepEqual(section, blocks)
  const replacement = specToJsonlFence(costSpec(940))
  const patches = (markdown: string) => ({ patches: [{ id: blocks[0]!.id, markdown }] })
  for (const invalid of [costSpec(940, []), costSpec(940, [4])]) {
    assert.throws(
      () =>
        applyReportRevision(currentReport, blocks, patches(specToJsonlFence(invalid)), 3, {
          allowUncitedBlocks: true,
        }),
      /missing or invalid citations/,
    )
  }
  const { model, requests } = stubModel(JSON.stringify(patches(replacement)))
  globals.getLanguageModel = () => model
  const events = await collect(
    runPatchReportWorker(
      {
        rootQuery: goal,
        language: 'en',
        currentReport,
        currentCitationCount: 3,
        learnings,
        instruction: 'Use the corrected cost.',
        targetCitations: [3],
      },
      { aiConfig },
    ),
  )
  const outcome = events.find(({ type }) => type === 'report_complete')?.outcome
  assert.ok(outcome?.kind === 'patch_report')
  assert.deepEqual(outcome.citedIndices, [1, 3])
  assert.deepEqual(outcome.changedBlockIds, [3])
  const revised = splitMarkdownBlocks(outcome.markdown)[outcome.changedBlockIds[0]!]
  assert.equal(revised?.token.type, 'code')
  assert.equal(revised?.markdown.trim(), replacement)
  assert.equal(
    outcome.markdown.replaceAll('\r\n', '\n'),
    `${report.replace(visual, replacement)}\n\n${unrelated}`,
  )
  const prompt = userPrompt(requests[0]!)
  assert.match(prompt, /If a selected block is a ```spec block/)
  assert.ok(!prompt.includes(buildGenUIPrompt('report')))
})

it('prioritizes an existing spec-only citation when the revision prompt must trim evidence', async () => {
  const oldSpec = specToJsonlFence(costSpec(900, [39]))
  const currentReport = `# Costs\n\n${oldSpec}`
  const [block] = findCitedReportBlocks(currentReport, 39)
  assert.ok(block)
  const { model, requests } = stubModel(
    JSON.stringify({
      patches: [{ id: block.id, markdown: specToJsonlFence(costSpec(940, [39])) }],
    }),
  )
  globals.getLanguageModel = () => model
  const events = await collect(
    runPatchReportWorker(
      {
        rootQuery: goal,
        language: 'en',
        currentReport,
        currentCitationCount: 39,
        learnings: Array.from({ length: 40 }, (_, index) => ({
          url: `https://example.com/finding-${index + 1}`,
          learning: `Verified finding ${index + 1}: ${'cost evidence '.repeat(150)}`,
        })),
        instruction: 'Use the corrected cost.',
        targetCitations: [39],
      },
      { aiConfig: { ...aiConfig, contextSize: 8_000, maxOutputTokens: 2_000 } },
    ),
  )
  assert.equal(events.at(-1)?.type, 'report_complete')
  const prompt = userPrompt(requests[0]!)
  assert.match(prompt, /"citation":39,/)
  assert.match(prompt, /"citation":40,/)
  assert.doesNotMatch(prompt, /"citation":38,/)
})

it('keeps a streamed report spec in its own block until the matching fence closes', () => {
  const opening = '# Results\n\n````SPEC\n'
  const pending = splitMarkdownBlocks(opening)[1]
  assert.ok(pending?.token.type === 'code')
  assert.equal(pending.token.lang?.toLowerCase(), 'spec')
  const [skeleton] = splitMixedMarkdownAndSpecs(pending.token.raw, { streaming: true })
  assert.ok(skeleton?.type === 'spec' && skeleton.pending && !skeleton.closed)

  const body = visual.split('\n').slice(1, -1).join('\n')
  const ready = splitMarkdownBlocks(`${opening}${body}\n`)[1]
  assert.ok(ready && ready.id === pending.id)
  const [preview] = splitMixedMarkdownAndSpecs(ready.token.raw, { streaming: true })
  assert.ok(preview?.type === 'spec' && preview.spec && !preview.closed && !preview.pending)

  const closed = splitMarkdownBlocks(`${opening}${body}\n\`\`\`\`\n\nBody after the visual.`)
  assert.equal(closed[1]?.id, pending.id)
  const [final] = splitMixedMarkdownAndSpecs(closed[1]!.token.raw, { streaming: true })
  assert.ok(final?.type === 'spec' && final.closed && final.spec)
  assert.deepEqual(final.spec, preview.spec)
  assert.equal(closed[2]?.token.type, 'paragraph')
})
