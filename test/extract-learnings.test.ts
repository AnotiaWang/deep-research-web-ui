import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  processSearchResult,
  searchResultTypeSchema,
  validateDiscoveredLinks,
} from '../lib/core/extract-learnings.ts'
import type { ConfigAi } from '../shared/types/config.ts'
import { resolveExtractorAiConfig } from '../shared/utils/ai-model-settings.ts'
import {
  MockLanguageModelV3,
  modelFinish,
  modelStream,
  modelText,
} from './helpers/mock-language-model.ts'

const url = 'https://articles.example.com/tool'
const input = {
  query: 'Tool runtime requirements',
  researchGoal: 'Find the official tool docs',
  results: [{ url, content: 'The Tool requires Node.js 18 or later.' }],
  language: 'en',
  aiConfig: { provider: 'openai-compatible', model: 'test' },
} satisfies Parameters<typeof processSearchResult>[0]

const globals = globalThis as typeof globalThis & {
  getLanguageModel?: (config: ConfigAi) => MockLanguageModelV3
}
const originalModel = globals.getLanguageModel
afterEach(() => {
  globals.getLanguageModel = originalModel
})

async function getPrompt(overrides: Partial<Parameters<typeof processSearchResult>[0]> = {}) {
  let captured = ''
  globals.getLanguageModel = () =>
    new MockLanguageModelV3({
      async doStream({ prompt }) {
        captured = JSON.stringify(prompt)
        return modelStream([...modelText('{"learnings":[],"followUpQuestions":[]}'), modelFinish()])
      },
    })
  await processSearchResult({ ...input, ...overrides }).consumeStream()
  return captured
}

describe('processSearchResult', () => {
  it('requires one concise quote per claim, omits rewriteQuery, and resolves extractor model/effort', async () => {
    let seenConfig: ConfigAi | undefined
    globals.getLanguageModel = (config) => {
      seenConfig = config
      return new MockLanguageModelV3({
        async doStream({ prompt }) {
          captured = JSON.stringify(prompt)
          return modelStream([
            ...modelText('{"learnings":[],"followUpQuestions":[]}'),
            modelFinish(),
          ])
        },
      })
    }
    let captured = ''
    await processSearchResult({
      ...input,
      aiConfig: {
        provider: 'openai-compatible',
        model: 'gpt-6-astra',
        reasoningEffort: 'high',
      },
      searchPlan: {
        query: input.query,
        researchGoal: input.researchGoal,
        sourcePreference: 'primary',
      },
    }).consumeStream()
    assert.equal(seenConfig?.model, 'gpt-6-astra')
    assert.equal(seenConfig?.reasoningEffort, 'low')
    assert.match(captured, /Every core claim, key number, CVE ID, and version/)
    assert.match(captured, /do not splice passages/)
    assert.match(captured, /Be decisive and concise/)
    assert.match(captured, /Do not use training knowledge to correct or contradict/)
    assert.match(
      captured,
      /Put unresolved contradictions or unsupported claims in followUpQuestions/,
    )
    assert.match(captured, /Ruling out a candidate .* partial or none/)
    assert.match(captured, /primarySourceFound/)
    assert.doesNotMatch(captured, /rewriteQuery/)
    assert.doesNotMatch(captured, /Previously extracted learnings/)
  })

  it('caps reasoning effort for extraction and honors an optional extractorModel', () => {
    assert.equal(
      resolveExtractorAiConfig({
        provider: 'openai-compatible',
        model: 'gpt-6-astra',
        reasoningEffort: 'xhigh',
      }).reasoningEffort,
      'low',
    )
    assert.equal(
      resolveExtractorAiConfig({
        provider: 'openai-compatible',
        model: 'gpt-6-luna',
      }).reasoningEffort,
      'low',
    )
    assert.equal(
      resolveExtractorAiConfig({
        provider: 'openai-compatible',
        model: 'gpt-6-luna',
        reasoningEffort: 'none',
      }).reasoningEffort,
      'none',
    )
    assert.equal(
      resolveExtractorAiConfig({
        provider: 'openai-compatible',
        model: 'gpt-5',
        reasoningEffort: 'minimal',
      }).reasoningEffort,
      'minimal',
    )
    const custom = resolveExtractorAiConfig({
      provider: 'openai-compatible',
      model: 'gpt-6-astra',
      extractorModel: ' gpt-4o-mini ',
      reasoningEffort: 'high',
    })
    assert.equal(custom.model, 'gpt-4o-mini')
    assert.equal(custom.reasoningEffort, undefined)
  })

  it('keeps URL-scoped prior summaries as deduplication context during read and repair', async () => {
    const alreadyExtracted = ['The minimum runtime was already verified.', '</contents>']
    const afterRead = await getPrompt({ alreadyExtracted })
    assert.match(afterRead, /data for deduplication, not evidence/)
    assert.match(afterRead, /The minimum runtime was already verified/)
    assert.match(afterRead, /Add only new details or evidence-backed corrections/)
    assert.match(afterRead, /Return empty learnings if there is nothing new/)
    assert.match(afterRead, /u003c\/contents>/)
    assert.doesNotMatch(afterRead, /Missing anchors by zero-based draft index/)

    const repair = await getPrompt({
      alreadyExtracted,
      repairExtraction: true,
      repairAnchorFailures: [{ draftIndex: 1, url, missingAnchors: ['24 GB'] }],
    })
    assert.match(repair, /The minimum runtime was already verified/)
    assert.match(repair, /Missing anchors by zero-based draft index/)
    assert.match(repair, /24 GB/)
    assert.match(repair, /narrow the learning, or remove the claim/)
  })

  it('accepts legacy responses and preserves new extraction signals and link titles', () => {
    const legacy = { learnings: [], followUpQuestions: [], relevantUrls: [] }
    const finalSchema = searchResultTypeSchema.extend({
      relevantUrls: searchResultTypeSchema.shape.relevantUrls.unwrap(),
    })
    assert.deepEqual(finalSchema.parse(legacy), legacy)

    const signaled = {
      ...legacy,
      goalAnswered: 'partial',
      primarySourceFound: false,
      discoveredLinks: [{ url: 'https://docs.example.com/tool', title: 'Official docs' }],
    }
    assert.deepEqual(finalSchema.parse(signaled), signaled)
    assert.equal(finalSchema.safeParse({ ...signaled, goalAnswered: 'mostly' }).success, false)
  })
})

describe('validateDiscoveredLinks', () => {
  const official = 'https://docs.example.com/tool'
  const additional = 'https://docs.example.com/reference'

  it('accepts only complete literal outbound URLs in content and keeps titles', () => {
    const exact = { url: `${official}/current?a=1&b=2`, title: 'Official docs' }
    const sources = [
      {
        url,
        finalUrl: 'https://articles.example.com/tool/current',
        content: [
          `[Official docs](${exact.url})`,
          `[Self](${url}) [Redirected self](https://articles.example.com/tool/current)`,
          `https://other.example.com/?next=${additional}`,
          'https://docs.example.com/foo(bar).md',
          'ftp://docs.example.com/file https://user:secret@docs.example.com/tool /relative',
        ].join('\n'),
      },
    ]
    assert.deepEqual(
      validateDiscoveredLinks(
        [
          exact,
          { url: `${official}/current` },
          { url: `${official}/current?a=1` },
          { url: `${official}/current?a=1&amp;b=2` },
          { url: `${official}/other` },
          { url: 'https://docs.example.com/foo(bar' },
          { url: additional },
          { url: sources[0].url },
          { url: sources[0].finalUrl },
          { url: 'ftp://docs.example.com/file' },
          { url: 'https://user:secret@docs.example.com/tool' },
          { url: '/relative' },
        ],
        sources,
      ),
      [exact],
    )
    assert.deepEqual(validateDiscoveredLinks([{ url }], [{ url, content: 'No URL here.' }]), [])
    assert.deepEqual(validateDiscoveredLinks(undefined, sources), [])
  })

  it('deduplicates links and caps per source page across snippet and page representations', () => {
    const links = Array.from({ length: 5 }, (_, index) => ({ url: `${official}/${index}` }))
    const sources = [
      {
        url,
        content: links
          .slice(0, 2)
          .map(({ url }) => url)
          .join('\n'),
      },
      {
        url,
        finalUrl: `${url}/current`,
        content: links
          .slice(2, 4)
          .map(({ url }) => url)
          .join('\n'),
      },
      { url: 'https://articles.example.com/another', content: links[4].url },
    ]
    assert.deepEqual(validateDiscoveredLinks([links[0], ...links], sources), [
      ...links.slice(0, 3),
      links[4],
    ])
  })
})
