import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { reactive, ref, watch } from 'vue'
import { createResearchBlackboard } from '~~/lib/core/research-blackboard'
import type { ResearchThread } from '~~/shared/types/agent-thread'
import { useAgentHarness } from '~/composables/useAgentHarness'
import { useThreadsStore } from '~/stores/threads'
import {
  createIndexedDBThreadStorage,
  createMemoryThreadStorage,
  ThreadWriteCoordinator,
} from '~/utils/thread-storage'

function thread(id = 'one', title = 'initial'): ResearchThread {
  const createdAt = '2026-06-01T09:00:00.000Z'
  return {
    schemaVersion: 2,
    id,
    title,
    createdAt,
    updatedAt: createdAt,
    status: 'idle',
    settings: { preset: 'auto', maxSearches: 10, maxReads: 8 },
    graph: { nodes: [], edges: [] },
    blackboard: createResearchBlackboard({ rootQuery: 'question' }).serialize(),
    messages: [],
    steeringQueue: [],
    reports: [],
  }
}

function browserGlobals(t: TestContext, globals: Record<string, unknown> = {}) {
  for (const [key, value] of Object.entries({
    window: { location: new URL('http://localhost') },
    document: new EventTarget(),
    localStorage: undefined,
    BroadcastChannel: undefined,
    ...globals,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
}

function existingIndexedDB() {
  const records = new Map<string, ResearchThread>()
  const meta = new Map<string, unknown>()
  let upgrading = true
  let nextError: Error | undefined
  const result = {
    objectStoreNames: { contains: (name: string) => name === 'threads' || name === 'kv' },
    createObjectStore: (name: string) => assert.fail(`Store ${name} already exists`),
    transaction(name: 'threads' | 'kv') {
      const data: Map<string, unknown> = name === 'threads' ? records : meta
      const tx = {
        oncomplete() {},
        onerror() {},
        error: undefined as Error | undefined,
        objectStore: () => ({
          get: (key: string) => request(() => data.get(key)),
          put: (value: ResearchThread, key = value.id) => request(() => data.set(key, value)),
          index: () => ({ getAll: () => request(() => [...data.values()]) }),
        }),
      }
      function request(work: () => unknown) {
        const req = { result: undefined as unknown, onsuccess() {} }
        queueMicrotask(() => {
          if (nextError) {
            tx.error = nextError
            nextError = undefined
            tx.onerror()
            return
          }
          const value = work()
          req.result = value === data ? undefined : structuredClone(value)
          req.onsuccess()
          tx.oncomplete()
        })
        return req
      }
      return tx
    },
  }
  const indexedDB = {
    open() {
      const req = { result, onupgradeneeded() {}, onsuccess() {} }
      queueMicrotask(() => {
        if (upgrading) {
          upgrading = false
          req.onupgradeneeded()
        }
        req.onsuccess()
      })
      return req
    },
  }
  return {
    indexedDB: indexedDB as unknown as IDBFactory,
    failNext: (error: Error) => {
      nextError = error
    },
  }
}

it('keeps an existing threads store during upgrade and surfaces transaction errors', async () => {
  const idb = existingIndexedDB()
  const storage = createIndexedDBThreadStorage(idb.indexedDB)
  await storage.putThread(thread())
  assert.equal((await storage.getThread('one'))?.title, 'initial')
  const failure = new Error('IndexedDB transaction failed')
  idb.failNext(failure)
  await assert.rejects(storage.listThreads(), failure)
})

it('protects a running thread from another tab, then recovers it when the owner is gone', async (t) => {
  const { indexedDB } = existingIndexedDB()
  const held = new Set<string>()
  browserGlobals(t, {
    indexedDB,
    navigator: {
      locks: {
        async request(
          name: string,
          options: LockOptions,
          callback: (lock: { name: string } | null) => Promise<void>,
        ) {
          assert.equal(options.ifAvailable, true)
          if (held.has(name)) return callback(null)
          held.add(name)
          try {
            await callback({ name })
          } finally {
            held.delete(name)
          }
        },
      },
    },
  })
  const piniaA = createPinia()
  const tabA = useThreadsStore(piniaA)
  const piniaB = createPinia()
  const tabB = useThreadsStore(piniaB)
  const piniaC = createPinia()
  const tabC = useThreadsStore(piniaC)
  t.after(() => [piniaA, piniaB, piniaC].forEach(disposePinia))
  const created = await tabA.createThread()
  assert.equal(await tabA.beginThreadRun(created.id, () => {}), true)
  assert.ok(held.has(`dr-thread-${created.id}`))
  const live = { ...created, status: 'running' as const }
  try {
    tabA.publishThread(live)
    await tabA.checkpointThread(live)
    await tabB.init()
    assert.equal(tabB.getThread(created.id)?.status, 'running')
    assert.equal(await tabB.beginThreadRun(created.id, () => {}), false)
    await tabB.flushPending()
    const storage = createIndexedDBThreadStorage(indexedDB)
    assert.equal((await storage.getThread(created.id))?.status, 'running')
  } finally {
    tabA.endThreadRun(created.id)
  }
  await tabC.init()
  assert.equal(tabC.getThread(created.id)?.status, 'interrupted')
  assert.equal(
    (await createIndexedDBThreadStorage(indexedDB).getThread(created.id))?.status,
    'interrupted',
  )
})

it('retries the failed read from an error thread and resets only the target read state', async (t) => {
  browserGlobals(t, {
    useRuntimeConfig: () => ({
      app: { baseURL: '' },
      public: { serverMode: true, agentTurnTimeoutMs: 1000, agentToolTimeoutMs: 1000 },
    }),
    useConfigStore: () => ({
      isConfigValid: true,
      config: { ai: {}, webSearch: { provider: 'tavily' } },
    }),
    useI18n: () => ({ locale: ref('en') }),
    useLocalStorage: () => ref(''),
    useState: () => ref(false),
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  t.after(() => disposePinia(pinia))
  const store = useThreadsStore()
  const harness = useAgentHarness()
  const created = await store.createThread()
  const url = 'https://example.com/read'
  const other = 'https://example.com/keep'
  const nodeId = '0-1'
  const updated: ResearchThread = {
    ...created,
    status: 'error',
    messages: [
      {
        id: 'user',
        role: 'user',
        kind: 'initial',
        createdAt: created.createdAt,
        content: 'Verify this',
      },
      {
        id: 'assistant',
        role: 'assistant',
        createdAt: created.createdAt,
        parts: [
          {
            type: 'tool_call',
            toolName: 'read_sources',
            callId: 'failed',
            status: 'error',
            input: {},
            linkedNodeIds: [nodeId],
          },
        ],
      },
    ],
    graph: {
      ...created.graph,
      nodes: [
        ...created.graph.nodes,
        {
          ...created.graph.nodes[0]!,
          id: nodeId,
          kind: 'read',
          status: 'error',
          parentId: '0',
          label: 'Verify this',
          readUrls: [url],
        },
      ],
    },
    blackboard: {
      ...created.blackboard,
      rootQuery: 'Verify this',
      attemptedReadUrls: [url, other],
      usedReads: 2,
      budget: { ...created.blackboard.budget, usedReads: 2 },
      discoveredSources: [url, other].map((source) => ({
        url: source,
        sourceNodeId: '0',
        read: true,
      })),
    },
  }
  store.publishThread(updated)
  await store.checkpointThread(updated)
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push(path)
    const body = JSON.parse(String(init.body))
    let event: unknown
    if (path === '/api/agent/tool') {
      assert.equal(body.toolName, 'read_sources')
      assert.deepEqual(body.input.urls, [url])
      assert.deepEqual(body.input.attemptedReadUrls, [other])
      const sources = store.activeThread?.blackboard.discoveredSources
      assert.deepEqual(
        sources?.map(({ read }) => read),
        [false, true],
      )
      event = { type: 'worker_error', nodeId: body.input.nodeId, message: 'Read failed again' }
    } else {
      event = {
        type: 'turn-complete',
        result: { text: 'Done', reasoning: '', toolCalls: [], resolvedMode: 'tools' },
      }
    }
    return new Response(`data: ${JSON.stringify(event)}\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  await harness.retryLastStep()
  assert.deepEqual(calls, ['/api/agent/tool', '/api/agent/turn'])
})

it('publishes report drafts in frames and flushes the last delta on completion or stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  browserGlobals(t, {
    useRuntimeConfig: () => ({
      app: { baseURL: '' },
      public: { serverMode: true, agentTurnTimeoutMs: 1000, agentToolTimeoutMs: 1000 },
    }),
    useConfigStore: () => ({
      isConfigValid: true,
      config: { ai: {}, webSearch: { provider: 'tavily' } },
    }),
    useI18n: () => ({ locale: ref('en') }),
    useLocalStorage: () => ref(''),
    useState: () => ref(false),
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  t.after(() => disposePinia(pinia))
  const store = useThreadsStore()
  const harness = useAgentHarness()
  const created = await store.createThread()
  const initial = {
    ...created,
    blackboard: {
      ...created.blackboard,
      learnings: [{ sourceNodeId: '0', url: 'https://example.com', learning: 'Finding' }],
    },
  }
  store.publishThread(initial)
  await store.checkpointThread(initial)

  let callId = 'draft'
  const encoder = new TextEncoder()
  const frame = (event: unknown) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
  let tool = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  let turn = 0
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/agent/tool')
      return new Response(
        new ReadableStream({
          start(controller) {
            init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
            tool.resolve(controller)
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    return new Response(
      frame({
        type: 'turn-complete',
        result: {
          text: turn ? 'Done' : '',
          reasoning: '',
          toolCalls: turn++ ? [] : [{ callId, toolName: 'write_report', args: {} }],
          resolvedMode: 'tools',
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  })
  const drafts: string[] = []
  t.after(
    watch(harness.streamingReportMarkdown, (markdown) => drafts.push(markdown), { flush: 'sync' }),
  )
  const run = harness.sendOrQueue('Write the report')
  const stream = await tool.promise
  for (const delta of ['# ', 'Report', '\n']) stream.enqueue(frame({ type: 'report_delta', delta }))
  await setImmediate()
  assert.deepEqual(drafts, [])
  t.mock.timers.tick(16)
  assert.deepEqual(drafts, ['# Report\n'])
  stream.enqueue(frame({ type: 'report_delta', delta: 'Tail' }))
  stream.enqueue(
    frame({
      type: 'report_complete',
      outcome: {
        kind: 'write_report',
        title: 'Report',
        markdown: '# Report\nTail',
        headings: ['Report'],
        citedIndices: [],
        citationCount: 0,
      },
    }),
  )
  stream.close()
  await run
  assert.deepEqual(drafts, ['# Report\n', '# Report\nTail', ''])
  assert.equal(store.activeThread?.reports[0]?.markdown, '# Report\nTail')
  t.mock.timers.tick(16)
  assert.equal(harness.streamingReportMarkdown.value, '')

  turn = 0
  callId = 'stopped-draft'
  tool = Promise.withResolvers()
  drafts.length = 0
  const stoppedRun = harness.sendOrQueue('Write another report')
  const stoppedStream = await tool.promise
  stoppedStream.enqueue(frame({ type: 'report_delta', delta: 'Partial' }))
  await setImmediate()
  assert.deepEqual(drafts, [])
  await harness.stop()
  await stoppedRun
  t.mock.timers.tick(16)
  assert.deepEqual(drafts, ['Partial', ''])
  assert.equal(store.activeThread?.reports.length, 1)
})

it('provides detached snapshots, metadata and descending listing without IndexedDB', async () => {
  const storage = createIndexedDBThreadStorage()
  assert.equal(storage.persistent, false)
  const first = reactive(thread())
  await storage.putThread(first)
  first.title = 'changed'
  const saved = (await storage.getThread(first.id))!
  assert.equal(saved.title, 'initial')
  saved.title = 'changed again'
  await storage.putThread({ ...thread('two'), updatedAt: '2026-06-02T09:00:00.000Z' })
  assert.deepEqual(
    (await storage.listThreads()).map(({ id, title }) => [id, title]),
    [
      ['two', 'initial'],
      ['one', 'initial'],
    ],
  )
  await storage.setMeta('history', { items: [] })
  await storage.clearThreads()
  assert.deepEqual(await storage.readLegacyV1History(), { items: [] })
  assert.deepEqual(await storage.listThreads(), [])
})

it('flushes one in-flight write per ID, coalesces streamed snapshots and snapshots Vue proxies at enqueue', async () => {
  const storage = createMemoryThreadStorage()
  const write = storage.putThread
  const firstStarted = Promise.withResolvers<void>()
  const allowFirst = Promise.withResolvers<void>()
  const calls: string[] = []
  storage.putThread = async (snapshot) => {
    calls.push(snapshot.title)
    if (snapshot.title === 'initial') {
      firstStarted.resolve()
      await allowFirst.promise
    }
    await write(snapshot)
  }
  const coordinator = new ThreadWriteCoordinator(storage, { debounceMs: 10_000 })
  const first = coordinator.flush(thread())
  await firstStarted.promise
  coordinator.schedule(thread('one', 'superseded'))
  const latest = reactive(thread('one', 'latest'))
  coordinator.schedule(latest)
  latest.title = 'unscheduled'
  await coordinator.flush(thread('two', 'other thread'))
  assert.deepEqual(calls, ['initial', 'other thread'])
  allowFirst.resolve()
  await first
  await coordinator.flushAll()
  assert.deepEqual(calls, ['initial', 'other thread', 'latest'])
  assert.equal((await storage.getThread('one'))?.title, 'latest')
})

it('debounces after an ordinary in-flight write and only serializes the latest immutable snapshot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const storage = createMemoryThreadStorage()
  const put = storage.putThread
  const releaseFirst = Promise.withResolvers<void>()
  const written = t.mock.fn()
  const toJSON = t.mock.fn((snapshot: ResearchThread) => snapshot)
  const puts: string[] = []
  storage.putThread = async (snapshot) => {
    puts.push(snapshot.title)
    if (snapshot.title === 'first') await releaseFirst.promise
    await put(snapshot)
  }
  const coordinator = new ThreadWriteCoordinator(storage, { onWritten: written })
  function immutable(title: string) {
    const snapshot = Object.freeze(thread('one', title))
    return Object.freeze({ ...snapshot, toJSON: () => toJSON(snapshot) })
  }

  coordinator.schedule(immutable('first'), true)
  assert.equal(toJSON.mock.callCount(), 0)
  t.mock.timers.tick(400)
  await setImmediate()
  assert.deepEqual(puts, ['first'])
  assert.equal(written.mock.callCount(), 0)
  coordinator.schedule(immutable('dropped'), true)
  coordinator.schedule(immutable('latest'), true)
  assert.equal(toJSON.mock.callCount(), 1)

  releaseFirst.resolve()
  await setImmediate()
  t.mock.timers.tick(399)
  await setImmediate()
  assert.deepEqual(puts, ['first'])
  assert.equal(written.mock.callCount(), 1)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.deepEqual(puts, ['first', 'latest'])
  assert.equal(written.mock.callCount(), 2)
  assert.equal(toJSON.mock.callCount(), 2)
})

it('promotes a debounced in-flight write to a flush barrier and waits for the latest commit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const storage = createMemoryThreadStorage()
  const put = storage.putThread
  const release = Promise.withResolvers<void>()
  const commitLatest = Promise.withResolvers<void>()
  const writes: string[] = []
  storage.putThread = async (snapshot) => {
    writes.push(snapshot.title)
    await (snapshot.title === 'first' ? release.promise : commitLatest.promise)
    await put(snapshot)
  }
  const coordinator = new ThreadWriteCoordinator(storage)
  coordinator.schedule(thread('one', 'first'))
  t.mock.timers.tick(400)
  await setImmediate()
  const flushed = t.mock.fn()
  const flush = coordinator.flush(thread('one', 'checkpoint')).then(flushed)
  coordinator.schedule(thread('one', 'latest'))
  release.resolve()
  await setImmediate()
  assert.deepEqual(writes, ['first', 'latest'])
  assert.equal(flushed.mock.callCount(), 0)
  commitLatest.resolve()
  await flush
  assert.equal((await storage.getThread('one'))?.title, 'latest')
})

it('deletes after the in-flight write and rejects every stale write to the deleted ID', async () => {
  const storage = createMemoryThreadStorage()
  const write = storage.putThread
  const remove = storage.deleteThread
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const operations: string[] = []
  storage.putThread = async (value) => {
    operations.push(`put:${value.title}`)
    started.resolve()
    await finish.promise
    await write(value)
  }
  storage.deleteThread = async (id) => {
    operations.push('delete')
    await remove(id)
  }
  const coordinator = new ThreadWriteCoordinator(storage)
  const inFlight = coordinator.flush(thread())
  await started.promise
  coordinator.schedule(thread('one', 'queued'))
  const deletion = coordinator.delete('one')
  coordinator.schedule(thread('one', 'late'))
  finish.resolve()
  await Promise.all([inFlight, deletion, coordinator.flushAll()])
  await coordinator.flush(thread('one', 'even later'))
  assert.deepEqual(operations, ['put:initial', 'delete'])
  assert.equal(await storage.getThread('one'), undefined)
})

it('retains the latest dirty write for a later flush after transaction failure', async () => {
  const storage = createMemoryThreadStorage()
  const write = storage.putThread
  const errors: unknown[] = []
  const coordinator = new ThreadWriteCoordinator(storage, {
    onError: (_id, error) => errors.push(error),
  })
  const unavailable = new Error('unavailable')
  storage.putThread = async () => {
    throw unavailable
  }
  await assert.rejects(coordinator.flush(thread()), unavailable)
  storage.putThread = write
  await coordinator.flushAll()
  assert.deepEqual(errors, [unavailable])
  assert.equal((await storage.getThread('one'))?.title, 'initial')
})

it('automatically writes a newer pending snapshot after a superseded transaction fails', async () => {
  const storage = createMemoryThreadStorage()
  const write = storage.putThread
  const entered = Promise.withResolvers<void>()
  const fail = Promise.withResolvers<void>()
  storage.putThread = async (snapshot) => {
    if (snapshot.title === 'initial') {
      entered.resolve()
      await fail.promise
      throw new Error('transient failure')
    }
    await write(snapshot)
  }
  const coordinator = new ThreadWriteCoordinator(storage)
  const initial = coordinator.flush(thread())
  await entered.promise
  coordinator.schedule(thread('one', 'latest'))
  fail.resolve()
  await initial
  assert.equal((await storage.getThread('one'))?.title, 'latest')
})
