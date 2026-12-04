import assert from 'node:assert/strict'
import { resolveObjectURL } from 'node:buffer'
import { setImmediate } from 'node:timers/promises'
import { it, type TestContext } from 'node:test'
import { createPinia, disposePinia } from 'pinia'
import type { ResearchThread } from '~~/shared/types/agent-thread'
import { useThreadsStore } from '~/stores/threads'
import { createIndexedDBThreadStorage, THREAD_LIMIT } from '~/utils/thread-storage'

function browser(t: TestContext, broadcast = true) {
  const data = { kv: new Map<string, unknown>(), threads: new Map<string, unknown>() }
  const database = {
    transaction(name: keyof typeof data) {
      const table = data[name]
      const transaction = {
        oncomplete() {},
        objectStore: () => ({
          get: (key: string) => request(() => table.get(key)),
          put: (value: ResearchThread, key = value.id) => request(() => void table.set(key, value)),
          delete: (key: string) => request(() => void table.delete(key)),
          index: () => ({ getAll: () => request(() => [...table.values()]) }),
        }),
      }
      function request(read: () => unknown) {
        const req = { result: undefined as unknown, onsuccess() {} }
        queueMicrotask(() => {
          req.result = structuredClone(read())
          req.onsuccess()
          transaction.oncomplete()
        })
        return req
      }
      return transaction
    },
  }
  const messages: Array<Record<string, unknown>> = []
  const channels = new Set<Channel>()
  class Channel {
    onmessage?: (event: MessageEvent) => void
    constructor() {
      channels.add(this)
    }
    close() {
      channels.delete(this)
    }
    postMessage(data: Record<string, unknown>) {
      messages.push(data)
      for (const recipient of channels) {
        if (recipient !== this)
          queueMicrotask(() => recipient.onmessage?.(new MessageEvent('message', { data })))
      }
    }
  }
  const locks = new Set<string>()
  const globals = {
    window: {},
    document: new EventTarget(),
    localStorage: undefined,
    indexedDB: {
      open() {
        const req = { result: database, onsuccess() {} }
        queueMicrotask(() => req.onsuccess())
        return req
      },
    },
    BroadcastChannel: broadcast ? Channel : undefined,
    navigator: {
      locks: {
        async request(name: string, _: LockOptions, callback: (lock: object | null) => unknown) {
          if (locks.has(name)) return callback(null)
          locks.add(name)
          try {
            return await callback({ name })
          } finally {
            locks.delete(name)
          }
        },
      },
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() =>
      old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key),
    )
  }
  return { Channel, messages }
}

function tab(t: TestContext) {
  const pinia = createPinia()
  t.after(() => disposePinia(pinia))
  return useThreadsStore(pinia)
}

it('routes stop to the holder of the requested thread and waits for the persisted terminal state', async (t) => {
  const { Channel, messages } = browser(t)
  const a = tab(t)
  const b = tab(t)
  const c = tab(t)
  const created = await a.createThread()
  const running = { ...created, status: 'running' as const }
  const terminal = { ...running, status: 'interrupted' as const }
  const stop = t.mock.fn()
  assert.equal(await a.beginThreadRun(created.id, stop), true)
  a.publishThread(running)
  await a.checkpointThread(running)
  await b.init()
  await c.init()
  assert.equal(a.isOwnedByCurrentTab(created.id), true)
  assert.equal(b.isOwnedByCurrentTab(created.id), false)
  const other = await c.createThread()
  const stopOther = t.mock.fn()
  assert.equal(await c.beginThreadRun(other.id, stopOther), true)
  c.publishThread({ ...other, status: 'running' })
  const request = b.requestThreadStop(created.id)
  assert.equal(b.isStopPending(created.id), true)
  await setImmediate()
  assert.equal(stop.mock.callCount(), 1)
  assert.equal(stopOther.mock.callCount(), 0)
  assert.equal(b.isStopPending(created.id), true, 'an acknowledgement alone cannot complete a stop')
  const issued = messages.find(({ type }) => type === 'request-stop')!
  const replay = new Channel()
  replay.postMessage(issued)
  replay.close()
  await setImmediate()
  assert.equal(stop.mock.callCount(), 1)
  a.publishThread(terminal)
  await a.checkpointThread(terminal)
  a.endThreadRun(created.id)
  assert.equal(await request, 'done')
  assert.equal(b.getThread(created.id)?.status, 'interrupted')
  assert.equal(b.isStopPending(created.id), false)
  c.endThreadRun(other.id)
})

it('ignores a request predating the current owner and releases the pending state if no tab responds', async (t) => {
  const { Channel } = browser(t)
  const a = tab(t)
  const b = tab(t)
  const created = await a.createThread()
  const sentBeforeRun = performance.timeOrigin + performance.now() - 0.5
  const stop = t.mock.fn()
  assert.equal(await a.beginThreadRun(created.id, stop), true)
  const running = { ...created, status: 'running' as const }
  a.publishThread(running)
  await a.checkpointThread(running)
  await b.init()
  const legacyTab = new Channel()
  legacyTab.postMessage({
    type: 'request-stop',
    threadId: created.id,
    senderId: 'previous-tab',
    requestId: 'old-stop',
    requestedAt: sentBeforeRun,
  })
  legacyTab.close()
  await setImmediate()
  assert.equal(stop.mock.callCount(), 0)

  a.endThreadRun(created.id)
  await setImmediate()
  const release = Promise.withResolvers<void>()
  const legacyRun = navigator.locks.request(
    `dr-thread-${created.id}`,
    { ifAvailable: true },
    (lock) => {
      assert.ok(lock)
      return release.promise
    },
  )
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const request = b.requestThreadStop(created.id)
  assert.equal(b.isStopPending(created.id), true)
  t.mock.timers.tick(4000)
  assert.equal(await request, 'timeout')
  assert.equal(b.isStopPending(created.id), false)
  assert.equal(b.getThread(created.id)?.status, 'running')

  release.resolve()
  await legacyRun
  const retry = b.requestThreadStop(created.id)
  t.mock.timers.tick(4000)
  assert.equal(await retry, 'done')
  assert.equal(b.isStopPending(created.id), false)
  assert.equal(b.getThread(created.id)?.status, 'interrupted')
})

it('leaves a still-locked thread running when cross-tab messaging is unavailable', async (t) => {
  browser(t, false)
  const a = tab(t)
  const b = tab(t)
  const created = await a.createThread()
  const running = { ...created, status: 'running' as const }
  const stop = t.mock.fn()
  assert.equal(await a.beginThreadRun(created.id, stop), true)
  a.publishThread(running)
  await a.checkpointThread(running)
  await b.init()
  assert.equal(await b.requestThreadStop(created.id), 'unavailable')
  assert.equal(b.isStopPending(created.id), false)
  assert.equal(b.getThread(created.id)?.status, 'running')
  assert.equal(stop.mock.callCount(), 0)
  a.endThreadRun(created.id)
  await setImmediate()
  assert.equal(await b.requestThreadStop(created.id), 'done')
  assert.equal(b.getThread(created.id)?.status, 'interrupted')
})

it('persists and broadcasts a rename, retaining the local owner’s title on streamed snapshots', async (t) => {
  browser(t)
  const a = tab(t)
  const b = tab(t)
  const created = await a.createThread()
  await b.init()
  assert.equal(await b.renameThread(created.id, '  Initial rename  '), true)
  await setImmediate()
  assert.equal(a.getThread(created.id)?.title, 'Initial rename')
  assert.equal(await a.beginThreadRun(created.id, () => {}), true)
  const running = { ...created, status: 'running' as const }
  a.publishThread(running)
  await a.checkpointThread(running)
  await setImmediate()
  assert.equal(await b.renameThread(created.id, 'Remote override'), false)
  assert.equal(await a.renameThread(created.id, 'Renamed while running'), true)
  a.publishThread(running)
  await a.checkpointThread(running)
  a.endThreadRun(created.id)
  await setImmediate()
  assert.equal(b.threads[0]?.searchIndex, 'renamed while running')
  assert.equal(
    (await createIndexedDBThreadStorage().getThread(created.id))?.title,
    'Renamed while running',
  )
})

it('reuses other thread summaries during streaming and reorders on updatedAt changes', async (t) => {
  browser(t)
  const store = tab(t)
  const first = await store.createThread()
  const second = await store.createThread()
  // Give the two entries identical sort keys to exercise the original stable ordering.
  store.publishThread({ ...second, updatedAt: first.updatedAt })
  const initial = store.threads
  assert.deepEqual(
    initial.map(({ id }) => id),
    [first.id, second.id],
  )
  assert.equal(await store.beginThreadRun(first.id, () => {}), true)
  const live = {
    ...first,
    status: 'running' as const,
    blackboard: { ...first.blackboard, rootQuery: 'Searchable first' },
  }
  store.publishThread(live, true)
  assert.equal(store.threads[0]?.searchIndex, 'searchable first')
  assert.equal(store.threads[1], initial[1])
  assert.equal(store.threads[0]?.status, 'running')
  const terminal = { ...live, status: 'completed' as const, updatedAt: '2000-01-01T00:00:00.000Z' }
  store.publishThread(terminal, true)
  await store.checkpointThread(terminal)
  store.endThreadRun(first.id)
  assert.deepEqual(
    store.threads.map(({ id }) => id),
    [second.id, first.id],
  )
  assert.equal(store.threads[0], initial[1])
})

it('captures a pre-eviction backup and protects running threads at the 100-thread limit', async (t) => {
  browser(t)
  const store = tab(t)
  const first = await store.createThread()
  assert.equal(await store.beginThreadRun(first.id, () => {}), true)
  const running = { ...first, status: 'running' as const }
  store.publishThread(running)
  await store.checkpointThread(running)
  for (let index = 1; index < THREAD_LIMIT; index++) await store.createThread()
  assert.equal(store.threads.length, THREAD_LIMIT)
  assert.equal(store.evictionNotice, undefined)
  const added = await store.createThread()
  const notice = store.evictionNotice!
  assert.equal(store.threads.length, THREAD_LIMIT)
  assert.equal(notice.count, 1)
  assert.equal(notice.snapshot.length, THREAD_LIMIT + 1)
  assert.ok(notice.snapshot.some(({ id }) => !store.getThread(id)))
  assert.ok(store.getThread(first.id))
  assert.ok(store.getThread(added.id))
  const link = { href: '', download: '', click() {}, remove() {} }
  Object.assign(document, { createElement: () => link, body: { appendChild() {} } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  store.exportAllThreadsJson(notice.snapshot)
  const payload = JSON.parse(await resolveObjectURL(link.href)!.text())
  assert.equal(payload.version, 1)
  assert.ok(payload.threads.some(({ id }: ResearchThread) => !store.getThread(id)))
  assert.match(link.download, /^deepfolio-backup-.*\.json$/)
  t.mock.timers.tick(1000)
  store.endThreadRun(first.id)
})

it('exports the same run metadata and diagnostics that were checkpointed', async (t) => {
  browser(t)
  const store = tab(t)
  const created = await store.createThread()
  const runMeta = {
    mode: 'server',
    aiProvider: 'openai-compatible',
    aiModel: 'gpt-5',
    apiProtocol: 'chat-completions',
    searchProvider: 'exa',
    tokenUsage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
  } satisfies ResearchThread['runMeta']
  const diagnosticEvents = [
    { type: 'turn_retry', turn: 1, code: 'validation', durationMs: 12 },
  ] satisfies ResearchThread['diagnosticEvents']
  const thread = { ...created, runMeta, diagnosticEvents }
  store.publishThread(thread)
  await store.checkpointThread(thread)
  const persisted = await createIndexedDBThreadStorage().getThread(thread.id)
  assert.deepEqual(persisted?.runMeta, runMeta)
  const link = { href: '', download: '', click() {}, remove() {} }
  Object.assign(document, { createElement: () => link, body: { appendChild() {} } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  store.exportThreadJson(thread.id)
  const exported = JSON.parse(await resolveObjectURL(link.href)!.text())
  assert.deepEqual(exported.runMeta, runMeta)
  assert.deepEqual(exported.diagnosticEvents, diagnosticEvents)
  t.mock.timers.tick(1000)
})
