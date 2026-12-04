import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { countTokens } from '../lib/ai/providers.ts'
import { buildReportRevisionRepairPrompt, writeFinalReport } from '../lib/core/report.ts'
import type { FailedReportRevisionBlock } from '../shared/utils/report-revision.ts'
import {
  MockLanguageModelV3,
  modelFinish,
  modelStream,
  modelText,
} from './helpers/mock-language-model.ts'

const globals = globalThis as typeof globalThis & { getLanguageModel?: () => MockLanguageModelV3 }
const originalModel = globals.getLanguageModel

afterEach(() => {
  globals.getLanguageModel = originalModel
})

async function capturePrompt(params: Parameters<typeof writeFinalReport>[0]) {
  const model = new MockLanguageModelV3({
    doStream: async () => modelStream([...modelText('Report'), modelFinish()]),
  })
  globals.getLanguageModel = () => model
  await writeFinalReport(params).consumeStream()
  const request = model.doStreamCalls[0]
  assert.ok(request)
  const text = (role: string) =>
    request.prompt
      .filter((message) => message.role === role)
      .map((message) =>
        typeof message.content === 'string'
          ? message.content
          : message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
      )
      .join('\n')
  return { system: text('system'), prompt: text('user'), maxTokens: request.maxOutputTokens }
}

const learnings = Array.from({ length: 60 }, (_, index) => ({
  url: `https://example.com/${index + 1}`,
  learning: `Finding ${index + 1}: ${'detailed evidence '.repeat(150)}`,
}))
const aiConfig = { provider: 'openai-compatible' as const, model: 'test', contextSize: 16_000 }

describe('writeFinalReport context budget', () => {
  it('fits learnings, instructions and the output reserve into the context', async () => {
    const { system, prompt, maxTokens } = await capturePrompt({
      prompt: 'Research goal',
      learnings,
      language: 'English',
      aiConfig,
    })
    assert.equal(maxTokens, undefined)
    assert.match(prompt, /<learning index="1"/)
    assert.doesNotMatch(prompt, /<learning index="60"/)
    assert.match(prompt, /independent numbered citation tags/)
    assert.match(prompt, /Never use citation ranges such as \[1\]–\[5\] or \[1-5\]/)
    assert.match(prompt, /align the measurement scope and as-of dates/)
    assert.match(prompt, /changes over time from conflicts/)
    // 4k output reserve and a 10% tokenizer margin
    assert.ok(countTokens(system) + countTokens(prompt) <= 16_000 - 4_000)
  })

  it('keeps new and block-cited evidence when revision evidence must be trimmed', async () => {
    const { system, prompt, maxTokens } = await capturePrompt({
      prompt: 'Research goal',
      learnings,
      language: 'English',
      aiConfig: { ...aiConfig, maxOutputTokens: 2_000 },
      revision: {
        instruction: 'Check the claim',
        targetLearning: learnings[39]!.learning,
        firstNewCitation: 59,
        blocks: [{ id: 0, markdown: 'A claim [40].' }],
      },
    })
    assert.equal(maxTokens, 2_000)
    const citations = [...prompt.matchAll(/"citation":(\d+)/g)].map((match) => Number(match[1]))
    assert.ok(citations.includes(40) && citations.includes(59) && citations.includes(60))
    assert.ok(citations.includes(1))
    assert.ok(citations.length < learnings.length)
    assert.match(prompt, /single heading at the same level/)
    assert.match(prompt, /selected headings, introduction, and closing paragraphs/)
    assert.match(prompt, /Never use citation ranges/)
    assert.match(prompt, /align the measurement scope and as-of dates/)
    assert.ok(countTokens(system) + countTokens(prompt) <= 16_000 - 2_000)
  })

  it('streams a repair prompt for failed blocks only and keeps their evidence numbering', async () => {
    const revision = {
      instruction: 'Compare adoption over time.',
      firstNewCitation: 59,
      blocks: [
        { id: 8, markdown: 'Successful block [51].' },
        { id: 100, markdown: 'Original failed block [50].' },
      ],
    }
    const failedBlocks: FailedReportRevisionBlock[] = [
      {
        blockId: 100,
        rejectedMarkdown: 'Rejected attempt [50]–[58].',
        issues: [
          { reason: 'citation_range', invalidCitationNumbers: [], excerpt: 'Rejected [50]–[58]' },
        ],
      },
    ]
    const { system, prompt } = await capturePrompt({
      prompt: 'Adoption comparison',
      language: 'English',
      learnings,
      aiConfig: { ...aiConfig, maxOutputTokens: 2_000 },
      revision,
      repairFailedBlocks: failedBlocks,
    })
    assert.match(prompt, /Original blocks to repair: \[{"id":100,"markdown":"Original failed block/)
    assert.match(prompt, /"blockId":100.*"reason":"citation_range"/)
    assert.match(prompt, /Rejected attempt \[50\]–\[58\]/)
    assert.match(prompt, /only the supplied failed block IDs/)
    assert.match(prompt, /Never use citation ranges/)
    assert.doesNotMatch(prompt, /Successful block/)
    for (const index of [50, 58, 59, 60]) assert.ok(prompt.includes(`"citation":${index},`))
    assert.ok(countTokens(system) + countTokens(prompt) <= 16_000 - 2_000)

    assert.throws(
      () =>
        buildReportRevisionRepairPrompt({
          prompt: 'Adoption comparison',
          language: 'English',
          learnings,
          revision,
          failedBlocks: [{ ...failedBlocks[0]!, blockId: 999 }],
          promptBudget: 10_000,
        }),
      /blocks from the original revision/,
    )
  })

  it('fails clearly when required revision evidence cannot fit', () => {
    assert.throws(
      () =>
        writeFinalReport({
          prompt: 'Research goal',
          learnings,
          language: 'English',
          aiConfig: { ...aiConfig, contextSize: 4_000 },
          revision: {
            instruction: 'Check the claim',
            targetLearning: learnings[0]!.learning,
            firstNewCitation: 2,
            blocks: [{ id: 0, markdown: 'A claim [1].' }],
          },
        }),
      /context budget/,
    )
  })
})
