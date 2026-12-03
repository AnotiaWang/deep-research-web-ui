import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createResearchBlackboard } from '~~/lib/core/research-blackboard'
import type {
  AssistantMessagePart,
  ReportVersion,
  UserThreadMessage,
} from '~~/shared/types/agent-thread'
import { readClarificationReply } from '~/composables/useAgentHarness'
import { createThreadSearchIndex, normalizeThreadSearch } from '~/stores/threads'

const createdAt = '2026-06-01T09:00:00.000Z'
const user = (content: string): UserThreadMessage => ({
  id: 'user',
  role: 'user',
  kind: 'initial',
  content,
  createdAt,
})

it('searches the title, opening sentence, and report version titles without indexing the bodies', () => {
  const report: ReportVersion = {
    id: 'report',
    version: 1,
    title: '배터리 動向',
    markdown: 'Private unindexed report body',
    headings: [],
    citationCount: 0,
    citedIndices: [],
    createdAt,
  }
  const index = createThreadSearchIndex({
    title: '  Ｓｏｌａｒ Overzicht ',
    messages: [{ id: 'intro', role: 'assistant', createdAt, parts: [] }, user('储能回收！第二句')],
    blackboard: createResearchBlackboard({ rootQuery: 'Unused fallback' }).serialize(),
    reports: [report, { ...report, id: 'revised', version: 2, title: 'Updated market report' }],
  })
  for (const query of [' SOLAR ', 'overzicht', '储能回收', '배터리', 'updated market'])
    assert.ok(index.includes(normalizeThreadSearch(query)), query)
  for (const excluded of ['unused fallback', 'unindexed report body', '第二句'])
    assert.ok(!index.includes(excluded), excluded)
})

it('uses the saved root query for legacy threads without a first user message', () => {
  const index = createThreadSearchIndex({
    title: '',
    messages: [],
    blackboard: createResearchBlackboard({ rootQuery: 'EU regelgeving. Tweede zin' }).serialize(),
    reports: [],
  })
  assert.equal(index, 'eu regelgeving')
})

const clarification: Extract<AssistantMessagePart, { type: 'clarification' }> = {
  type: 'clarification',
  requestId: 'question',
  answered: true,
  questions: [
    { id: 'scope', question: 'What scope?', kind: 'single', options: ['Europe', 'Asia'] },
    { id: 'period', question: 'Which periods?', kind: 'multi', options: ['2010', '2025; Q1'] },
    { id: 'notes', question: 'Any constraints?', kind: 'text' },
  ],
}
const reply = (content: string): UserThreadMessage => ({
  ...user(content),
  kind: 'clarification',
  replyToRequestId: 'question',
})

it('reconstructs selected options, custom text and skip from the existing reply format', () => {
  const answers = reply(
    'Q: What scope?\nA: Europe\n\nQ: Which periods?\nA: 2025; Q1; 2010; caveat; detail\n\nQ: Any constraints?\nA: Public sources',
  )
  assert.deepEqual(readClarificationReply(clarification, answers), {
    answers: [
      { questionId: 'scope', selectedOptions: ['Europe'], customText: '' },
      { questionId: 'period', selectedOptions: ['2025; Q1', '2010'], customText: 'caveat; detail' },
      { questionId: 'notes', selectedOptions: [], customText: 'Public sources' },
    ],
    skipped: false,
  })
  assert.deepEqual(
    readClarificationReply(
      clarification,
      reply('Skip clarification and continue with the existing research request.'),
    ),
    { answers: [], skipped: true },
  )
  assert.ok(readClarificationReply(clarification, { ...answers, replyToRequestId: undefined }))
  assert.equal(
    readClarificationReply(clarification, { ...answers, replyToRequestId: 'other' }),
    undefined,
  )
  assert.equal(readClarificationReply(clarification, reply('An unstructured response')), undefined)
})
