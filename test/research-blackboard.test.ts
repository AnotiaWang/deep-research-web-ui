import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createSourceReader } from '~~/lib/core/read-source'
import {
  createResearchBlackboard,
  hashSourceContent,
  hydrateResearchBlackboard,
  normalizeQueryKey,
  normalizeSourceContent,
} from '~~/lib/core/research-blackboard'
import { InvalidSearchDateRangeError } from '~~/shared/utils/search-plan'
import type { ResearchLearning } from '~~/shared/types/research-session'

function makeBlackboard(overrides: Partial<Parameters<typeof createResearchBlackboard>[0]> = {}) {
  return createResearchBlackboard({
    rootQuery: 'Research the topic',
    breadth: 4,
    maxDepth: 3,
    ...overrides,
  })
}

function searchPlan(query: string) {
  return { query, researchGoal: 'Find evidence about the topic' }
}

describe('V2 blackboard checkpoints', () => {
  const url = 'https://example.com/verified'
  const evidence: ResearchLearning = {
    url,
    learning: 'Evidence stays at citation 1',
    evidence: {
      excerpt: 'The source gives a verified result.',
      sourceType: 'page',
      retrievedAt: '2026-01-01',
    },
  }
  it('round trips budget, evidence, ordered sources, node IDs and fingerprints without saving pending reservations', () => {
    const board = makeBlackboard({ maxSearches: 2, maxReads: 2 })
    const [first] = board.planTasks([searchPlan('Completed')], 1)
    const [pending] = board.planTasks([searchPlan('Pending')], 1)
    board.recordTaskOutcome({ ...first!, status: 'verified', learnings: [evidence] })
    board.recordDiscoveredSources(first!.nodeId, [
      { url, sourceType: 'page' },
      { url: `${url}/other` },
    ])
    board.recordReadAttempts([url, `${url}#part`])
    const content = `  ${evidence.evidence!.excerpt}\n A large irrelevant page body.  `
    board.recordExtractedSources([{ url, content, sourceType: 'page' }], [evidence])
    const snapshot = board.serialize()
    assert.deepEqual(snapshot.budget, {
      maxSearches: 2,
      usedSearches: 1,
      maxReads: 2,
      usedReads: 1,
    })
    assert.deepEqual(
      [snapshot.maxSearches, snapshot.usedSearches, snapshot.maxReads, snapshot.usedReads],
      [2, 1, 2, 1],
    )
    assert.deepEqual(snapshot.extractedSourceHashes[url], [
      hashSourceContent(normalizeSourceContent(content)),
    ])
    assert.ok(!JSON.stringify(snapshot).includes('large irrelevant page body'))
    const resumed = hydrateResearchBlackboard(snapshot)
    assert.deepEqual(resumed.serialize(), snapshot)
    snapshot.learnings[0]!.evidence!.excerpt = 'changed externally'
    assert.equal(resumed.getLearnings()[0]?.evidence?.excerpt, evidence.evidence!.excerpt)
    assert.equal(
      resumed.isSourceCovered({ url: `${url}#part`, content: normalizeSourceContent(content) }),
      true,
    )
    assert.equal(resumed.isSourceCovered({ url, content: 'Changed source' }), false)
    const [retried] = resumed.planTasks([searchPlan('Pending')], 1)
    assert.ok(retried)
    assert.notEqual(retried.nodeId, pending!.nodeId)
    resumed.releasePendingNode(retried.nodeId)
    assert.ok(resumed.planTasks([searchPlan('Pending')], 1).length)
    assert.equal(resumed.serialize().budget.usedSearches, 1)
    const toppedUp = { maxSearches: 7, maxReads: 6 }
    assert.deepEqual(resumed.grantFollowUpBudget(), toppedUp)
    assert.deepEqual(resumed.grantFollowUpBudget(), toppedUp)
  })

  it('restores tracked URL aliases without changing historical evidence or budget', () => {
    const tracked = `${url}?ref=explainx`
    const trackedEvidence = { ...evidence, url: tracked }
    const snapshot = makeBlackboard({
      maxReads: 4,
      initialLearnings: [trackedEvidence],
    }).serialize()
    snapshot.discoveredSources = [
      { url: tracked, sourceNodeId: '0-0', read: false },
      { url, title: 'Verified source', sourceNodeId: '0-1', read: true },
      { url: `${url}/new?utm_source=provider`, sourceNodeId: '0-1', read: false },
    ]
    snapshot.budget.usedReads = snapshot.usedReads = 2
    snapshot.attemptedReadUrls = [tracked, `${url}?utm_medium=search`]
    snapshot.extractedSourceHashes = {
      [tracked]: [hashSourceContent('first evidence')],
      [url]: [hashSourceContent('second evidence')],
    }

    const resumed = hydrateResearchBlackboard(snapshot)
    assert.equal(resumed.hasReadAttempt(url), true)
    assert.equal(resumed.isSourceCovered({ url, content: 'first evidence' }), true)
    assert.equal(resumed.isSourceCovered({ url: tracked, content: 'second evidence' }), true)
    assert.deepEqual(resumed.getFinalLearnings(), [trackedEvidence])
    const restored = resumed.serialize()
    assert.equal(restored.schemaVersion, 2)
    assert.deepEqual(restored.budget, snapshot.budget)
    assert.deepEqual(restored.attemptedReadUrls, [url])
    assert.deepEqual(restored.discoveredSources, [
      { url, title: 'Verified source', sourceNodeId: '0-0', read: true },
      { url: `${url}/new`, sourceNodeId: '0-1', read: false },
    ])
    const [task] = resumed.planReadTasks(
      [{ urls: [`${url}/new?ref=explainx`], researchGoal: 'Read the new source' }],
      { maxCount: 1, remainingReads: 1, independentReadBudget: true },
    )
    assert.deepEqual(task?.urls, [`${url}/new`])
  })

  it('applies Steering atomically and allows the same query in a newly scoped search', () => {
    const board = makeBlackboard({
      maxReads: 3,
      initialLearnings: [evidence],
      baseConstraints: { timeRange: 'year' },
    })
    const before = board.serialize().learnings
    const [task] = board.planTasks([searchPlan('Repeat')], 1)
    board.recordTaskOutcome({ ...task!, status: 'verified' })
    board.updateScopeConstraints({
      startDate: '2026-01-01',
      endDate: '2026-02-01',
      excludeDomains: ['EXAMPLE.COM'],
      scopeNotes: ['Primary documents'],
    })
    assert.equal(board.getScopeConstraints().searchConstraints.timeRange, undefined)
    const scoped = board.serialize()
    assert.throws(
      () => board.updateScopeConstraints({ startDate: '2026-03-01', scopeNotes: ['bad'] }),
      InvalidSearchDateRangeError,
    )
    assert.deepEqual(board.serialize(), scoped)
    assert.deepEqual(scoped.baseConstraints.excludeDomains, ['example.com'])
    assert.deepEqual(scoped.learnings, before)
    assert.equal(board.planTasks([searchPlan('Repeat')], 1).length, 1)
    board.updateScopeConstraints({
      excludeDomains: [],
      excludeDomainsMode: 'replace',
      scopeNotes: ['New direction'],
      scopeNotesMode: 'replace',
      timeRange: 'week',
    })
    assert.deepEqual(board.getScopeConstraints(), {
      searchConstraints: { timeRange: 'week', includeDomains: undefined },
      excludeDomains: [],
      scopeNotes: ['New direction'],
      version: 2,
    })
  })

  it('skips previously attempted pages and returns only newly issued requests', async () => {
    const called: string[] = []
    const reader = createSourceReader(
      async (address) => {
        called.push(address)
        return undefined
      },
      undefined,
      { maxReads: 2, initialUsedReads: 1, initialAttemptedUrls: [`${url}#past`] },
    )
    assert.equal(reader.hasReadAttempt(url), true)
    await reader.read({ url })
    await reader.read({ url: `${url}/new` })
    await reader.read({ url: `${url}/another` })
    assert.deepEqual(called, [`${url}/new`])
    assert.deepEqual(reader.getAttemptedUrls(), [`${url}/new`])
    assert.equal(reader.remainingReads(), 0)
  })
})

describe('query planning', () => {
  it('normalizes case and whitespace while preserving meaningful punctuation', () => {
    assert.equal(normalizeQueryKey(' \t "Prompt  Caching"\nV2.0 \u00a0'), '"prompt caching" v2.0')
    assert.equal(normalizeQueryKey('\n \t'), '')
  })

  it('skips empty and duplicate queries in the same batch and in later rounds', () => {
    const board = makeBlackboard()
    const first = searchPlan(' Prompt\nCaching ')
    const second = searchPlan('Benchmark results')
    assert.deepEqual(
      board.planTasks([searchPlan(' \t'), first, searchPlan('prompt caching'), second], 4),
      [
        { ...first, nodeId: '0-0', parentNodeId: '0' },
        { ...second, nodeId: '0-1', parentNodeId: '0' },
      ],
    )

    const firstFollowUp = searchPlan('Prompt caching costs')
    board.advanceRound()
    assert.deepEqual(board.planTasks([searchPlan('BENCHMARK\tRESULTS'), firstFollowUp], 4), [
      { ...firstFollowUp, nodeId: '0-2', parentNodeId: '0' },
    ])
  })

  it('skips the same effective search attempted by a retry node', () => {
    const board = makeBlackboard({ anchorNodeId: '0-2' })
    board.recordAttemptedSearch(searchPlan('  Existing\tquery  '))
    const followUp = searchPlan('Follow-up query')
    assert.deepEqual(board.planTasks([searchPlan('existing query'), followUp], 2), [
      { ...followUp, nodeId: '0-2-0', parentNodeId: '0-2' },
    ])
  })

  it('allows comparison searches and deduplicates equivalent effective filters', () => {
    const board = makeBlackboard()
    const current = {
      ...searchPlan('Product releases'),
      timeRange: 'week' as const,
      includeDomains: ['docs.example.com', 'example.com'],
    }
    const previous = { ...current, timeRange: 'month' as const }
    const elsewhere = { ...current, includeDomains: ['elsewhere.example'] }
    board.recordAttemptedSearch(current)
    assert.deepEqual(
      board.planTasks(
        [
          {
            ...current,
            query: 'PRODUCT RELEASES',
            intent: 'general',
            sourcePreference: 'primary',
            includeDomains: ['EXAMPLE.COM', 'docs.example.com', 'example.com'],
          },
          previous,
          elsewhere,
        ],
        4,
      ),
      [
        { ...previous, nodeId: '0-0', parentNodeId: '0' },
        { ...elsewhere, nodeId: '0-1', parentNodeId: '0' },
      ],
    )
    assert.deepEqual(board.planTasks([elsewhere], 1), [])
  })

  it('applies the inherited domain and date window to every accepted plan', () => {
    const includeDomains = ['example.com']
    const board = makeBlackboard({
      baseConstraints: { includeDomains, startDate: '2026-03-01', endDate: '2026-03-31' },
    })
    const candidate = {
      ...searchPlan('Product releases'),
      includeDomains: ['elsewhere.example'],
      startDate: '2026-02-01',
      endDate: '2026-04-30',
      timeRange: 'year' as const,
      intent: 'news' as const,
      sourcePreference: 'primary' as const,
    }

    const [task, nextTask] = board.planTasks([candidate, searchPlan('Vendor announcements')], 2)
    assert.deepEqual(task, {
      ...candidate,
      includeDomains: ['example.com'],
      startDate: '2026-03-01',
      endDate: '2026-03-31',
      timeRange: undefined,
      nodeId: '0-0',
      parentNodeId: '0',
    })
    assert.ok(nextTask)
    assert.deepEqual(nextTask.includeDomains, includeDomains)
    assert.deepEqual(candidate.includeDomains, ['elsewhere.example'])
  })

  it('skips a reversed date range without reserving a node ID or search slot', () => {
    const board = makeBlackboard()
    const good = searchPlan('Product releases')
    const bad = { ...searchPlan('Invalid dates'), startDate: '2026-03-31', endDate: '2026-03-01' }

    assert.deepEqual(board.planTasks([bad, good], 1), [
      { ...good, nodeId: '0-0', parentNodeId: '0' },
    ])
    assert.deepEqual(board.getValidParentNodeIds(), ['0', '0-0'])
    const corrected = {
      ...bad,
      startDate: bad.endDate,
      endDate: bad.startDate,
      timeRange: undefined,
    }
    assert.deepEqual(board.planTasks([corrected], 1), [
      { ...corrected, nodeId: '0-1', parentNodeId: '0' },
    ])
  })
})

describe('rounds and search budget', () => {
  it('tops up only the deficient follow-up budgets and always reaches the explicit floors', () => {
    const options = {
      minRemainingSearches: 6,
      minRemainingReads: 4,
      addSearches: 4,
      addReads: 4,
    }
    for (const [maxSearches, maxReads, searchCap, readCap] of [
      [4, 4, 8, 4],
      [0, 0, 6, 4],
      [6, 4, 6, 4],
      [8, 5, 8, 5],
      [6, 3, 6, 7],
    ]) {
      const board = makeBlackboard({ maxSearches, maxReads })
      const expected = { maxSearches: searchCap, maxReads: readCap }
      assert.deepEqual(board.grantFollowUpBudget(options), expected)
      assert.deepEqual(board.grantFollowUpBudget(options), expected)
    }

    const snapshot = makeBlackboard({ maxSearches: 2, maxReads: 2 }).serialize()
    snapshot.usedSearches = snapshot.budget.usedSearches = 5
    snapshot.usedReads = snapshot.budget.usedReads = 3
    const resumed = hydrateResearchBlackboard(snapshot)
    assert.deepEqual(resumed.grantFollowUpBudget(options), { maxSearches: 11, maxReads: 7 })
    assert.deepEqual(resumed.serialize().budget, {
      maxSearches: 11,
      usedSearches: 5,
      maxReads: 7,
      usedReads: 3,
    })
  })

  it('estimates the starting budget and reduces it for a retry at a later depth', () => {
    const root = makeBlackboard()
    const retry = makeBlackboard({ currentDepth: 2 })
    const finalDepth = makeBlackboard({ maxDepth: 1, currentDepth: 2 })
    assert.equal(root.rootQuery, 'Research the topic')
    assert.equal(root.anchorNodeId, '0')
    assert.equal(root.maxRounds, 3)
    assert.deepEqual(root.budget, { maxSearches: 20, usedSearches: 0 })
    assert.equal(retry.maxRounds, 2)
    assert.deepEqual(retry.budget, { maxSearches: 12, usedSearches: 0 })
    assert.equal(finalDepth.maxRounds, 1)
    assert.deepEqual(finalDepth.budget, { maxSearches: 4, usedSearches: 0 })
  })

  it('counts the active round and reaches zero after the last round', () => {
    const board = makeBlackboard({ currentDepth: 2 })
    assert.equal(board.round, 1)
    assert.equal(board.remainingRounds(), 2)
    assert.equal(board.advanceRound(), 2)
    assert.equal(board.round, 2)
    assert.equal(board.remainingRounds(), 1)
    assert.equal(board.advanceRound(), 3)
    assert.equal(board.remainingRounds(), 0)
    board.advanceRound()
    assert.equal(board.remainingRounds(), 0)
  })

  it('limits each batch and stops planning once all outcomes consume the search budget', () => {
    const board = makeBlackboard({ maxSearches: 2 })
    const candidates = [searchPlan('Query A'), searchPlan('Query B'), searchPlan('Query C')]

    const first = board.planTasks(candidates, 1)
    assert.deepEqual(
      first.map(({ query }) => query),
      ['Query A'],
    )
    assert.deepEqual(board.budget, { maxSearches: 2, usedSearches: 0 })
    assert.ok(first[0])
    board.recordTaskOutcome({ ...first[0], status: 'no_evidence' })
    assert.equal(board.remainingSearches(), 1)

    const second = board.planTasks(candidates, 5)
    assert.deepEqual(
      second.map(({ query }) => query),
      ['Query B'],
    )
    assert.ok(second[0])
    board.recordTaskOutcome({ ...second[0], status: 'no_evidence' })
    assert.equal(board.remainingSearches(), 0)
    assert.deepEqual(board.budget, { maxSearches: 2, usedSearches: 2 })
    assert.deepEqual(board.planTasks(candidates, 5), [])
    assert.deepEqual(board.getValidParentNodeIds(), ['0', '0-0', '0-1'])
  })

  it('allows retrying a failed or timed-out search while still charging search budget', () => {
    const board = makeBlackboard({ maxSearches: 2 })
    const query = searchPlan('Timed out query')

    const first = board.planTasks([query], 1)
    assert.equal(first.length, 1)
    board.recordTaskOutcome({ ...first[0]!, status: 'error', error: 'Timed out' })
    assert.equal(board.remainingSearches(), 1)

    const retry = board.planTasks([query], 1)
    assert.equal(retry.length, 1)
    assert.equal(retry[0]?.query, 'Timed out query')
    assert.equal(retry[0]?.nodeId, '0-1')
  })

  it('honors an explicit zero budget or zero requested tasks', () => {
    const candidate = searchPlan('Example query')
    const noBudget = makeBlackboard({ maxSearches: 0 })
    assert.equal(noBudget.remainingSearches(), 0)
    assert.deepEqual(noBudget.planTasks([candidate], 1), [])
    assert.deepEqual(noBudget.getValidParentNodeIds(), ['0'])

    const board = makeBlackboard()
    assert.deepEqual(board.planTasks([candidate], 0), [])
    assert.deepEqual(board.planTasks([candidate], 1), [
      { ...candidate, nodeId: '0-0', parentNodeId: '0' },
    ])
  })

  it('reserves slots across batches while planned tasks are still pending', () => {
    const board = makeBlackboard({ maxSearches: 2 })
    const [first] = board.planTasks([searchPlan('Query A')], 1)
    const secondBatch = board.planTasks([searchPlan('Query B'), searchPlan('Query C')], 2)
    assert.equal(secondBatch.length, 1)
    assert.deepEqual(board.budget, { maxSearches: 2, usedSearches: 0 })
    assert.deepEqual(board.planTasks([searchPlan('Query C')], 1), [])

    assert.ok(first)
    board.recordTaskOutcome({ ...first, status: 'verified' })
    assert.equal(board.remainingSearches(), 1)
    assert.deepEqual(board.planTasks([searchPlan('Query C')], 1), [])
  })
})

describe('source candidates', () => {
  const docs = 'https://example.com/docs'
  const release = 'https://example.com/release'
  const guide = 'https://example.com/guide'
  const report = 'https://example.com/report'
  const invalid = ['garbage', 'file:///tmp/report', 'https://user:pass@example.com/']

  it('deduplicates readable URLs and fills missing metadata while preserving the first source node', () => {
    const board = makeBlackboard()
    board.recordDiscoveredSources('0-0', [
      { url: 'https://EXAMPLE.com:443/docs#intro', title: 'Documentation' },
      { url: release, sourceType: 'page' },
      { url: guide + '?version=1' },
      ...invalid.map((url) => ({ url })),
    ])
    board.recordDiscoveredSources('0-1', [
      {
        url: docs,
        title: 'Duplicate title',
        publishedAt: '2026-12-01',
        sourceType: 'search-result',
      },
      { url: docs, publishedAt: '2026-12-02' },
      { url: release + '#details', sourceType: 'search-result' },
      { url: guide + '?version=2' },
    ])

    assert.equal(board.isDiscoveredUrl(docs + '#faq'), true)
    assert.equal(board.isDiscoveredUrl(release), true)
    assert.ok(invalid.every((url) => !board.isDiscoveredUrl(url)))
    assert.equal(board.isDiscoveredUrl(guide), false)
    assert.deepEqual(board.getUnreadSourceCandidates(1), [
      {
        url: docs,
        title: 'Documentation',
        publishedAt: '2026-12-01',
        sourceNodeId: '0-0',
        read: false,
      },
    ])
    assert.deepEqual(
      board.getUnreadSourceCandidates().map(({ url }) => url),
      [docs, guide + '?version=1', guide + '?version=2'],
    )
    assert.deepEqual(board.getUnreadSourceCandidates(0), [])
  })

  it('marks known URLs as read explicitly and when they are later discovered as pages', () => {
    const board = makeBlackboard()
    board.markSourceRead(report)
    assert.equal(board.isDiscoveredUrl(report), false)

    board.recordDiscoveredSources('0-0', [{ url: docs }, { url: release }, { url: guide }])
    board.markSourceRead(docs + '#intro')
    board.recordDiscoveredSources('0-1', [
      { url: docs, sourceType: 'search-result' },
      { url: release + '#details', sourceType: 'page' },
      { url: guide, title: 'Guide' },
    ])
    assert.equal(board.isDiscoveredUrl(docs), true)
    assert.equal(board.isDiscoveredUrl(release), true)
    assert.deepEqual(
      board.getUnreadSourceCandidates().map(({ url, title }) => ({ url, title })),
      [{ url: guide, title: 'Guide' }],
    )
  })

  it('registers validated body links as unread without spending budget or changing existing provenance', () => {
    const board = makeBlackboard({
      maxReads: 2,
      baseConstraints: { excludeDomains: ['excluded.example'] },
    })
    const [origin] = board.planTasks([searchPlan('Read official documentation')], 1)
    board.recordDiscoveredSources(origin!.nodeId, [{ url: docs, sourceType: 'page' }])
    const license = 'https://github.com/owner/repo/blob/main/LICENSE'
    board.recordDiscoveredLinks(origin!.nodeId, [
      { url: `${license}?ref=explainx`, title: 'License' },
      { url: `${license}#terms`, title: 'Duplicate' },
      { url: docs, title: 'Documentation' },
      { url: 'https://sub.excluded.example/about' },
      { url: 'https://example.com/%7B%7BrevealButtonHref' },
    ])
    assert.equal(board.remainingReads(), 2)
    assert.deepEqual(board.getFinalLearnings(), [])
    assert.deepEqual(board.serialize().discoveredSources, [
      { url: docs, title: 'Documentation', sourceNodeId: origin!.nodeId, read: true },
      { url: license, title: 'License', sourceNodeId: origin!.nodeId, read: false },
    ])
    const plan = board.planReadTasksDetailed(
      [{ urls: [`${license}?utm_source=search`], researchGoal: 'Verify license terms' }],
      { maxCount: 1, remainingReads: 2, independentReadBudget: true },
    )
    assert.deepEqual(plan.skipped, [])
    assert.deepEqual(plan.tasks[0]?.urls, [license])
    assert.equal(plan.tasks[0]?.parentNodeId, origin!.nodeId)
  })

  it('gives a reason for every skipped URL even after the task and read limits are reached', () => {
    const board = makeBlackboard({
      maxReads: 2,
      baseConstraints: { excludeDomains: ['excluded.example'] },
    })
    const excluded = 'https://sub.excluded.example/'
    const unknown = 'https://example.com/unknown'
    const alias = `${docs}?ref=explainx`
    board.recordDiscoveredSources('0', [
      { url: docs },
      { url: release },
      { url: guide, sourceType: 'page' },
      { url: report },
      { url: excluded },
    ])
    board.recordReadAttempts([guide, report])
    const options = { maxCount: 1, remainingReads: 1, independentReadBudget: true }
    const empty = board.planReadTasksDetailed(
      [{ urls: [docs, unknown], researchGoal: 'No read budget' }],
      options,
    )
    assert.deepEqual(empty, {
      tasks: [],
      skipped: [
        { url: docs, reason: 'over_budget' },
        { url: unknown, reason: 'not_discovered' },
      ],
    })
    assert.deepEqual(board.getValidParentNodeIds(), ['0'])
    board.grantFollowUpBudget({ minRemainingReads: 4 })
    const plan = board.planReadTasksDetailed(
      [
        { urls: [docs, alias, report], researchGoal: 'Confirm the docs' },
        { urls: [guide, release, excluded, unknown, 'garbage'], researchGoal: 'Check more' },
      ],
      options,
    )
    assert.deepEqual(
      plan.tasks.map(({ urls }) => urls),
      [[docs]],
    )
    assert.deepEqual(plan.skipped, [
      { url: alias, reason: 'duplicate' },
      { url: report, reason: 'already_attempted' },
      { url: guide, reason: 'already_read' },
      { url: release, reason: 'over_budget' },
      { url: excluded, reason: 'excluded_domain' },
      { url: unknown, reason: 'not_discovered' },
      { url: 'garbage', reason: 'invalid_url' },
    ])
    const pending = [{ urls: [alias], researchGoal: 'Repeat in another call' }]
    assert.deepEqual(board.planReadTasksDetailed(pending, options), {
      tasks: [],
      skipped: [{ url: alias, reason: 'duplicate' }],
    })
    board.releasePendingNode(plan.tasks[0]!.nodeId)
    assert.deepEqual(board.planReadTasks(pending, options)[0]?.urls, [docs])
  })

  it('rejects unknown, unreadable and read URLs, with normalized deduplication across a batch', () => {
    const board = makeBlackboard()
    board.recordDiscoveredSources('0-0', [
      { url: docs + '#intro' },
      { url: release },
      { url: guide, sourceType: 'page' },
    ])
    board.recordDiscoveredSources('0-1', [{ url: report }])
    const rejected = ['https://plausible.example/unknown', guide, ...invalid]
    const tasks = board.planReadTasks(
      [
        { urls: rejected, researchGoal: 'Skip this candidate' },
        {
          urls: [...rejected, docs + '#details', docs, release, report],
          researchGoal: '  Confirm\n launch timing  ',
        },
        { urls: [docs, release + '#later', report], researchGoal: ' ' },
      ],
      { maxCount: 3, remainingReads: 4 },
    )
    assert.deepEqual(tasks, [
      {
        action: 'read',
        urls: [docs, release],
        researchGoal: '  Confirm\n launch timing  ',
        query: 'Confirm launch timing',
        nodeId: '0-0',
        parentNodeId: '0',
      },
      {
        action: 'read',
        urls: [report],
        researchGoal: ' ',
        query: 'example.com',
        nodeId: '0-1',
        parentNodeId: '0',
      },
    ])
  })

  it('caps URLs per task and across the batch and keeps long labels concise', () => {
    const board = makeBlackboard()
    board.recordDiscoveredSources(
      '0-0',
      [docs, release, guide, report].map((url) => ({ url })),
    )
    const longGoal = 'Gather supporting evidence. '.repeat(6)
    const candidates = [
      { urls: [docs, release], researchGoal: longGoal },
      { urls: [guide, report], researchGoal: 'Details' },
      { urls: [report], researchGoal: 'Report' },
    ]

    assert.deepEqual(board.planReadTasks(candidates, { maxCount: 3, remainingReads: 0 }), [])
    const tasks = board.planReadTasks(candidates, { maxCount: 3, remainingReads: 3 })
    assert.deepEqual(
      tasks.map(({ urls }) => urls),
      [[docs, release], [guide]],
    )
    assert.ok(tasks[0]?.query.endsWith('…') && tasks[0].query.length <= 80)
    assert.deepEqual(
      board
        .planReadTasks(candidates, { maxCount: 1, remainingReads: 4, maxUrlsPerTask: 1 })
        .map(({ urls }) => urls),
      [[docs]],
    )
  })

  it('allocates child IDs and shares pending slots with search plans', () => {
    const board = makeBlackboard({ anchorNodeId: '0-2', maxSearches: 3 })
    board.registerExistingNode('0-2-0')
    const [search] = board.planTasks([searchPlan('Search first')], 1)
    assert.equal(search?.nodeId, '0-2-1')
    board.recordDiscoveredSources(
      '0-2-0',
      [docs, release, guide].map((url) => ({ url })),
    )
    const candidates = [
      { urls: [docs], researchGoal: 'Documentation', parentNodeId: '0-2-0' },
      { urls: [release], researchGoal: 'Release', parentNodeId: '0-3' },
      { urls: [guide], researchGoal: 'Guide' },
    ]

    const tasks = board.planReadTasks(candidates, { maxCount: 4, remainingReads: 5 })
    assert.deepEqual(
      tasks.map(({ nodeId, parentNodeId }) => [nodeId, parentNodeId]),
      [
        ['0-2-0-0', '0-2-0'],
        ['0-2-2', '0-2'],
      ],
    )
    assert.equal(board.remainingSearches(), 3)
    assert.deepEqual(board.planReadTasks(candidates, { maxCount: 4, remainingReads: 5 }), [])
    assert.deepEqual(board.planTasks([searchPlan('Another search')], 1), [])
    assert.ok(tasks[0])
    board.recordTaskOutcome({ ...tasks[0], status: 'verified' })
    assert.equal(board.remainingSearches(), 2)
    assert.deepEqual(board.planTasks([searchPlan('Another search')], 1), [])
  })
})

describe('node allocation', () => {
  it('validates parents and allocates independent child sequences', () => {
    const board = makeBlackboard()
    assert.deepEqual(board.getValidParentNodeIds(), ['0'])
    assert.equal(board.isValidParentNodeId('0-0'), false)
    assert.equal(board.isValidParentNodeId(), false)

    assert.deepEqual(board.allocateChildNodeId('unknown'), { nodeId: '0-0', parentNodeId: '0' })
    assert.equal(board.isValidParentNodeId('0-0'), true)
    assert.deepEqual(board.allocateChildNodeId('0-0'), { nodeId: '0-0-0', parentNodeId: '0-0' })
    assert.deepEqual(board.allocateChildNodeId(), { nodeId: '0-1', parentNodeId: '0' })
    assert.deepEqual(board.allocateChildNodeId('0-0'), { nodeId: '0-0-1', parentNodeId: '0-0' })
    assert.deepEqual(board.allocateChildNodeId('0-1'), { nodeId: '0-1-0', parentNodeId: '0-1' })
    assert.deepEqual(board.getValidParentNodeIds(), ['0', '0-0', '0-0-0', '0-1', '0-0-1', '0-1-0'])
  })

  it('keeps retry children under the anchor and skips registered child IDs', () => {
    const board = makeBlackboard({ anchorNodeId: '0-3' })
    board.registerExistingNode('0')
    board.registerExistingNode('0-30')
    board.registerExistingNode('0-30-0')
    board.registerExistingNode('0-3-0')
    assert.deepEqual(board.getValidParentNodeIds(), ['0-3', '0-3-0'])
    assert.equal(board.isValidParentNodeId('0'), false)
    assert.equal(board.isValidParentNodeId('0-30'), false)
    assert.equal(board.isValidParentNodeId('0-30-0'), false)
    assert.equal(board.isValidParentNodeId('0-3-1'), false)

    const tasks = board.planTasks(
      [
        { ...searchPlan('Outside parent'), parentNodeId: '0-30-0' },
        { ...searchPlan('Existing descendant'), parentNodeId: '0-3-0' },
        { ...searchPlan('Unregistered descendant'), parentNodeId: '0-3-4' },
      ],
      3,
    )
    assert.deepEqual(
      tasks.map(({ nodeId, parentNodeId }) => [nodeId, parentNodeId]),
      [
        ['0-3-1', '0-3'],
        ['0-3-0-0', '0-3-0'],
        ['0-3-2', '0-3'],
      ],
    )
  })
})

describe('learnings and task outcomes', () => {
  const original: ResearchLearning = {
    url: 'https://example.com/a',
    title: 'Documentation',
    learning: 'Caching lasts 24 hours',
  }
  const evidence: NonNullable<ResearchLearning['evidence']> = {
    excerpt: 'Cached prompts are kept for up to 24 hours.',
    sourceType: 'page',
    retrievedAt: '2026-07-01',
  }

  it('deduplicates seeded and verified findings while keeping the first source node and evidence', () => {
    const seed = { ...original, learning: 'Caching  lasts 24 hours', evidence }
    const board = makeBlackboard({ anchorNodeId: '0-2', initialLearnings: [original, seed] })
    const distinctFact = { url: original.url, learning: 'Caching is opt-in' }
    const distinctUrl = { ...original, url: 'https://example.com/b' }
    const [first, second] = board.planTasks([searchPlan('Query A'), searchPlan('Query B')], 2)
    assert.ok(first && second)

    assert.deepEqual(board.getLearnings(), [{ ...seed, sourceNodeId: '0-2' }])
    const newlyAdded = board.recordTaskOutcome({
      ...first,
      status: 'verified',
      learnings: [
        original,
        distinctFact,
        distinctUrl,
        { ...distinctFact, learning: ' Caching is opt-in ' },
      ],
    })
    assert.deepEqual(newlyAdded, [
      { ...distinctFact, learning: ' Caching is opt-in ', sourceNodeId: first.nodeId },
      { ...distinctUrl, sourceNodeId: first.nodeId },
    ])
    assert.deepEqual(
      board.recordTaskOutcome({
        ...second,
        status: 'verified',
        learnings: [{ ...distinctFact, title: 'Opt-in instructions' }],
      }),
      [],
    )
    assert.deepEqual(board.getLearnings(), [
      { ...original, evidence, sourceNodeId: '0-2' },
      { ...distinctFact, title: 'Opt-in instructions', sourceNodeId: first.nodeId },
      { ...distinctUrl, sourceNodeId: first.nodeId },
    ])
    assert.deepEqual(board.getFinalLearnings(), [
      { ...original, evidence },
      { ...distinctFact, title: 'Opt-in instructions' },
      distinctUrl,
    ])
  })

  it('keeps page evidence when a later snippet repeats the finding', () => {
    const snippet: ResearchLearning = {
      ...original,
      evidence: {
        excerpt: '24-hour prompt cache',
        sourceType: 'search-result',
        retrievedAt: '2026-06-30',
      },
    }
    const board = makeBlackboard({ initialLearnings: [snippet] })
    const [read, search] = board.planTasks(
      [searchPlan('Read documentation'), searchPlan('Check cache')],
      2,
    )
    assert.ok(read && search)

    board.recordTaskOutcome({ ...read, status: 'verified', learnings: [{ ...original, evidence }] })
    assert.deepEqual(board.getFinalLearnings(), [{ ...original, evidence }])

    const laterSnippet = {
      excerpt: 'Prompts are cached for 24 hours. Caching is opt-in.',
      sourceType: 'search-result' as const,
      retrievedAt: '2026-07-02',
    }
    const newFinding = { ...original, learning: 'Caching is opt-in', evidence: laterSnippet }
    board.recordTaskOutcome({
      ...search,
      status: 'verified',
      learnings: [{ ...original, evidence: laterSnippet }, newFinding],
    })
    assert.deepEqual(board.getFinalLearnings(), [{ ...original, evidence }, newFinding])
  })

  it('records all statuses and only aggregates verified findings', () => {
    const board = makeBlackboard()
    const [verified, noEvidence, failed] = board.planTasks(
      [
        { ...searchPlan('Verified'), sourcePreference: 'primary' },
        searchPlan('No evidence'),
        searchPlan('Failed'),
      ],
      3,
    )
    assert.ok(verified && noEvidence && failed)
    const followUps = ['When was this introduced?']
    assert.deepEqual(
      board.recordTaskOutcome({ ...noEvidence, status: 'no_evidence', learnings: [original] }),
      [],
    )
    board.recordTaskOutcome({
      ...verified,
      status: 'verified',
      learnings: [original],
      followUpQuestions: followUps,
    })
    followUps.push('Later mutation')
    const error = 'Search provider unavailable'
    assert.deepEqual(board.recordTaskOutcome({ ...failed, status: 'error', error }), [])

    assert.deepEqual(board.getExecutedTasks(), [
      { ...noEvidence, status: 'no_evidence', learningCount: 0, followUpQuestions: [] },
      {
        nodeId: verified.nodeId,
        parentNodeId: verified.parentNodeId,
        query: verified.query,
        researchGoal: verified.researchGoal,
        status: 'verified',
        learningCount: 1,
        followUpQuestions: ['When was this introduced?'],
      },
      { ...failed, status: 'error', error, learningCount: 0, followUpQuestions: [] },
    ])
    assert.deepEqual(board.budget, { maxSearches: 20, usedSearches: 3 })
    assert.deepEqual(board.getFinalLearnings(), [original])
  })
})
