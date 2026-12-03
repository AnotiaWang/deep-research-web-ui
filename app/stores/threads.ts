import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, shallowReactive, shallowRef } from 'vue'
import { createResearchBlackboard } from '~~/lib/core/research-blackboard'
import {
  AGENT_BUDGET_PRESETS,
  type ResearchThread,
  type ThreadSettings,
  type ThreadStatus,
} from '~~/shared/types/agent-thread'
import { createRuntimeId } from '~~/shared/utils/id'
import {
  migrateV1History,
  normalizeInterruptedThread,
  parseThreadImport,
} from '~/utils/thread-migration'
import {
  createIndexedDBThreadStorage,
  createMemoryThreadStorage,
  THREAD_LIMIT,
  ThreadWriteCoordinator,
  type ThreadStorage,
} from '~/utils/thread-storage'

const ACTIVE_THREAD_KEY = 'v2_active_thread_id'
const CHANNEL_NAME = 'deep-research-threads'
const STOP_REQUEST_TIMEOUT = 4000
const STOP_RECHECK_TIMEOUT = 1000

export interface ThreadSummary {
  id: string
  title: string
  searchIndex: string
  status: ThreadStatus
  createdAt: string
  updatedAt: string
  reportVersionCount: number
}

export function normalizeThreadSearch(text: string) {
  return text.normalize('NFKC').trim().toLowerCase()
}

export function createThreadSearchIndex(
  thread: Pick<ResearchThread, 'title' | 'messages' | 'blackboard' | 'reports'>,
): string {
  const first = thread.messages.find((message) => message.role === 'user')
  const opening = first?.content.trim() || thread.blackboard.rootQuery.trim()
  const firstSentence = opening.split(/[。！？!?]|[.．](?=\s|$)|[\r\n]/u, 1)[0] ?? ''
  return normalizeThreadSearch(
    [thread.title, firstSentence, ...thread.reports.map(({ title }) => title)].join('\n'),
  )
}

type ThreadNotification = { threadId: string; senderId: string } & (
  | { type: 'upsert' | 'delete' }
  | { type: 'request-stop'; requestId: string; requestedAt: number }
  | { type: 'stop-ack'; requestId: string; recipientId: string }
)
type StopResult = 'done' | 'unavailable' | 'timeout'
type PendingStop = {
  requestId: string
  resolve: (result: StopResult) => void
  timer: ReturnType<typeof setTimeout>
  phase: 'sent' | 'acknowledged' | 'checking'
}
type ThreadOwner = {
  stop: () => void
  release: () => void
  startedAt: number
  stopRequested?: boolean
}

export const useThreadsStore = defineStore('threads', () => {
  const records = shallowRef<ResearchThread[]>([])
  const activeThreadId = ref<string>()
  const isHydrated = ref(false)
  const isPersistent = ref(false)
  const persistenceError = ref<string>()
  const activeThread = computed(() => getThread(activeThreadId.value))
  const summaries = new WeakMap<ResearchThread, ThreadSummary>()
  const immutableSnapshots = new WeakSet<ResearchThread>()
  const sortKeys = computed<Array<Pick<ResearchThread, 'id' | 'updatedAt'>>>((previous) => {
    const current = records.value
    if (
      previous?.length === current.length &&
      current.every(
        ({ id, updatedAt }, index) =>
          id === previous[index]?.id && updatedAt === previous[index]?.updatedAt,
      )
    )
      return previous
    return current.map(({ id, updatedAt }) => ({ id, updatedAt }))
  })
  const order = computed(() => {
    const keys = sortKeys.value
    return keys
      .map((_, index) => index)
      .sort((a, b) => keys[b]!.updatedAt.localeCompare(keys[a]!.updatedAt))
  })
  const threads = computed<ThreadSummary[]>(() =>
    order.value.map((index) => {
      const thread = records.value[index]!
      const cached = summaries.get(thread)
      if (cached) return cached
      const { id, title, status, createdAt, updatedAt, reports } = thread
      const summary = {
        id,
        title,
        status,
        createdAt,
        updatedAt,
        reportVersionCount: reports.length,
        searchIndex: createThreadSearchIndex(thread),
      }
      summaries.set(thread, summary)
      return summary
    }),
  )
  const owners = shallowReactive(new Map<string, ThreadOwner>())
  const pendingStops = shallowReactive(new Map<string, PendingStop>())
  const removed = new Set<string>()
  const notificationReads = new Map<string, symbol>()
  const evictionNotice = shallowRef<{ count: number; snapshot: readonly ResearchThread[] }>()
  let storage: ThreadStorage
  let coordinator: ThreadWriteCoordinator
  let initialization: Promise<void> | undefined
  let activeIdWrite = Promise.resolve()
  let evictionTail = Promise.resolve()
  let channel: BroadcastChannel | undefined
  let disposed = false
  const senderId = createRuntimeId()

  function reportPersistenceError(error: unknown) {
    persistenceError.value =
      error instanceof Error ? error.message : 'Thread storage is unavailable.'
  }

  function getThread(id: string | undefined): ResearchThread | undefined {
    return records.value.find((thread) => thread.id === id)
  }

  function upsert(thread: ResearchThread) {
    const index = records.value.findIndex(({ id }) => id === thread.id)
    records.value =
      index === -1
        ? [...records.value, thread]
        : records.value.map((record, position) => (position === index ? thread : record))
    if (thread.status !== 'running') finishStop(thread.id, 'done')
  }

  function broadcast(type: 'upsert' | 'delete', threadId: string) {
    channel?.postMessage({ type, threadId, senderId } satisfies ThreadNotification)
  }

  function saveActiveId(id: string | undefined) {
    activeThreadId.value = id
    const write = activeIdWrite.then(() => storage.setMeta(ACTIVE_THREAD_KEY, id ?? ''))
    activeIdWrite = write.catch(reportPersistenceError)
    return activeIdWrite
  }

  function removeRecord(threadId: string) {
    records.value = records.value.filter(({ id }) => id !== threadId)
    finishStop(threadId, 'done')
    if (activeThreadId.value === threadId) void saveActiveId(threads.value[0]?.id)
  }

  async function onNotification(event: MessageEvent<ThreadNotification>) {
    const notice = event.data
    if (!notice || typeof notice.senderId !== 'string' || notice.senderId === senderId) return
    const { type, threadId } = notice
    if (typeof threadId !== 'string' || removed.has(threadId)) return
    if (type === 'request-stop') {
      const owner = owners.get(threadId)
      const now = crossTabTime()
      if (
        !owner ||
        getThread(threadId)?.status !== 'running' ||
        typeof notice.requestId !== 'string' ||
        !Number.isFinite(notice.requestedAt) ||
        notice.requestedAt < owner.startedAt ||
        notice.requestedAt > now ||
        now - notice.requestedAt >= STOP_REQUEST_TIMEOUT
      )
        return
      stopOwnedRun(owner)
      channel?.postMessage({
        type: 'stop-ack',
        threadId,
        senderId,
        requestId: notice.requestId,
        recipientId: notice.senderId,
      } satisfies ThreadNotification)
      return
    }
    if (type === 'stop-ack') {
      const pending = pendingStops.get(threadId)
      if (
        notice.recipientId === senderId &&
        pending &&
        pending.requestId === notice.requestId &&
        pending.phase === 'sent'
      ) {
        pending.phase = 'acknowledged'
        clearTimeout(pending.timer)
        pending.timer = setTimeout(
          () => void checkStopResult(threadId, pending.requestId, 'timeout'),
          STOP_REQUEST_TIMEOUT * 2,
        )
      }
      return
    }
    if ((type !== 'upsert' && type !== 'delete') || owners.has(threadId)) return
    const before = getThread(threadId)
    const read = Symbol()
    notificationReads.set(threadId, read)
    try {
      const stored = await storage.getThread(threadId)
      if (
        notificationReads.get(threadId) !== read ||
        owners.has(threadId) ||
        removed.has(threadId) ||
        getThread(threadId) !== before
      )
        return
      if (!stored) removeRecord(threadId)
      else upsert(stored)
    } finally {
      if (notificationReads.get(threadId) === read) notificationReads.delete(threadId)
    }
  }

  function finishStop(id: string, result: StopResult) {
    const pending = pendingStops.get(id)
    if (!pending) return
    pendingStops.delete(id)
    clearTimeout(pending.timer)
    pending.resolve(result)
  }

  function crossTabTime() {
    return performance.timeOrigin + performance.now()
  }

  function stopOwnedRun(owner: ThreadOwner) {
    if (owner.stopRequested) return
    owner.stopRequested = true
    owner.stop()
  }

  async function checkStopResult(id: string, requestId: string, failure: StopResult) {
    const pending = pendingStops.get(id)
    if (pending?.requestId !== requestId) return
    clearTimeout(pending.timer)
    pending.phase = 'checking'
    pending.timer = setTimeout(() => finishStop(id, failure), STOP_RECHECK_TIMEOUT)
    try {
      const before = getThread(id)
      const stored = await storage.getThread(id)
      if (!disposed && getThread(id) === before && !owners.has(id)) {
        if (!stored) removeRecord(id)
        else if (stored.status !== 'running') upsert(stored)
        else await recoverRunningThread(id)
      }
    } catch (error) {
      reportPersistenceError(error)
    } finally {
      if (pendingStops.get(id)?.requestId === requestId) finishStop(id, failure)
    }
  }

  function requestThreadStop(id: string): Promise<StopResult> {
    if (getThread(id)?.status !== 'running' || disposed) return Promise.resolve('done')
    const owner = owners.get(id)
    if (owner) {
      stopOwnedRun(owner)
      return Promise.resolve('done')
    }
    if (pendingStops.has(id)) return Promise.resolve('done')
    return new Promise((resolve) => {
      const requestId = createRuntimeId()
      const timer = setTimeout(
        () => void checkStopResult(id, requestId, 'timeout'),
        STOP_REQUEST_TIMEOUT,
      )
      pendingStops.set(id, { requestId, resolve, timer, phase: 'sent' })
      try {
        if (channel) {
          channel.postMessage({
            type: 'request-stop',
            threadId: id,
            senderId,
            requestId,
            requestedAt: crossTabTime(),
          } satisfies ThreadNotification)
          return
        }
      } catch {
        // A closed channel can still leave a usable IndexedDB snapshot.
      }
      void checkStopResult(id, requestId, 'unavailable')
    })
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'hidden') void flushPending().catch(reportPersistenceError)
  }

  async function withThreadLock<T>(id: string, work: () => T | Promise<T>) {
    const locks = storage.persistent ? globalThis.navigator?.locks : undefined
    if (!locks) return work()
    return locks.request(`dr-thread-${id}`, { ifAvailable: true }, (lock) =>
      lock ? work() : undefined,
    )
  }

  async function recoverRunningThread(id: string) {
    // Without Web Locks, a persisted running snapshot can still belong to another tab.
    if (storage.persistent && !globalThis.navigator?.locks) return
    await withThreadLock(id, async () => {
      const before = getThread(id)
      if (before?.status !== 'running' || owners.has(id)) return
      const stored = await storage.getThread(id)
      if (getThread(id) !== before) return
      if (!stored) return removeRecord(id)
      const recovered = normalizeInterruptedThread(stored)
      if (recovered !== stored) {
        await storage.putThread(recovered)
        broadcast('upsert', id)
      }
      if (getThread(id) === before) upsert(recovered)
    })
  }

  function init(): Promise<void> {
    if (typeof window === 'undefined') return Promise.resolve()
    initialization ??= (async () => {
      storage = createIndexedDBThreadStorage()
      let loaded: ResearchThread[] = []
      try {
        loaded = await storage.listThreads()
      } catch (error) {
        reportPersistenceError(error)
        storage = createMemoryThreadStorage()
      }
      isPersistent.value = storage.persistent
      coordinator = new ThreadWriteCoordinator(storage, {
        onError: (_id, error) => reportPersistenceError(error),
        onWritten: (id) => broadcast('upsert', id),
      })
      if (!isPersistent.value)
        persistenceError.value ??= 'Threads will only be retained in this tab.'
      try {
        await migrateV1History(storage)
      } catch (error) {
        reportPersistenceError(error)
      }
      loaded = await storage.listThreads().catch((error) => {
        reportPersistenceError(error)
        return loaded
      })
      records.value = loaded
      if (!disposed) {
        if (storage.persistent && typeof BroadcastChannel !== 'undefined') {
          try {
            channel = new BroadcastChannel(CHANNEL_NAME)
            channel.onmessage = (event: MessageEvent<ThreadNotification>) => {
              void onNotification(event).catch(reportPersistenceError)
            }
          } catch {
            // IndexedDB can remain usable when the browser disallows cross-tab notifications.
          }
        }
        document.addEventListener('visibilitychange', onVisibilityChange)
      }
      await Promise.all(
        loaded
          .filter(({ status }) => status === 'running')
          .map(({ id }) => recoverRunningThread(id).catch(reportPersistenceError)),
      )
      const savedId = await storage.getMeta<string>(ACTIVE_THREAD_KEY).catch((error) => {
        reportPersistenceError(error)
        return undefined
      })
      activeThreadId.value = getThread(savedId)?.id ?? threads.value[0]?.id
      isHydrated.value = true
    })()
    return initialization
  }

  onScopeDispose(() => {
    disposed = true
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', onVisibilityChange)
    channel?.close()
    channel = undefined
    for (const id of pendingStops.keys()) finishStop(id, 'done')
    for (const owner of owners.values()) stopOwnedRun(owner)
    void flushPending().catch(reportPersistenceError)
  })

  async function flushPending(): Promise<void> {
    await coordinator?.flushAll()
  }

  function beginThreadRun(threadId: string, stop: () => void): Promise<boolean> {
    return new Promise((resolve) => {
      void withThreadLock(threadId, async () => {
        const thread = getThread(threadId)
        if (
          disposed ||
          !thread ||
          thread.status === 'running' ||
          removed.has(threadId) ||
          owners.has(threadId)
        )
          return
        if (storage.persistent && globalThis.navigator?.locks) {
          const stored = await storage.getThread(threadId)
          if (disposed || removed.has(threadId) || getThread(threadId) !== thread) return
          if (!stored) return removeRecord(threadId)
          if (
            stored.title !== thread.title ||
            stored.status !== thread.status ||
            stored.updatedAt > thread.updatedAt
          ) {
            upsert(stored)
            return
          }
        }
        return new Promise<void>((release) => {
          owners.set(threadId, { stop, release, startedAt: crossTabTime() })
          resolve(true)
        })
      }).then(
        () => resolve(false),
        (error) => {
          reportPersistenceError(error)
          resolve(false)
        },
      )
    })
  }

  function endThreadRun(threadId: string): void {
    const owner = owners.get(threadId)
    owners.delete(threadId)
    owner?.release()
  }

  function publishThread(snapshot: ResearchThread, immutable = false): void {
    const current = getThread(snapshot.id)
    if (
      !current ||
      removed.has(snapshot.id) ||
      (current.status === 'running' && !owners.has(snapshot.id))
    )
      return
    const thread = {
      ...snapshot,
      title: current.title || snapshot.title,
      activeReportId:
        current.reports.length === snapshot.reports.length
          ? current.activeReportId
          : snapshot.activeReportId,
    }
    if (immutable) immutableSnapshots.add(thread)
    upsert(thread)
    coordinator.schedule(thread, immutable)
  }

  async function checkpointThread(snapshot: ResearchThread): Promise<void> {
    if (removed.has(snapshot.id)) return
    // The loop publishes synchronously and queues checkpoint callbacks. A newer live snapshot can
    // already be visible by the time a queued callback runs.
    const current = getThread(snapshot.id)
    if (current && (current.status !== 'running' || owners.has(snapshot.id)))
      await coordinator
        .flush(current, immutableSnapshots.has(current))
        .catch(reportPersistenceError)
  }

  async function selectThread(id: string | undefined): Promise<void> {
    await init()
    if (!coordinator || (id && (!getThread(id) || removed.has(id)))) return
    await saveActiveId(id)
  }

  async function renameThread(id: string, title: string): Promise<boolean> {
    const name = title.trim()
    if (!name) return false
    await init()
    if (!coordinator || removed.has(id)) return false
    async function saveTitle(thread: ResearchThread) {
      const updated = { ...thread, title: name }
      upsert(updated)
      await coordinator.flush(updated)
      return !removed.has(id)
    }
    try {
      const current = getThread(id)
      if (!current) return false
      if (owners.has(id)) return await saveTitle(current)
      if (current.status === 'running') return false
      return (
        (await withThreadLock(id, async () => {
          const stored = await storage.getThread(id)
          const latest = getThread(id)
          if (!stored || !latest || stored.status === 'running' || removed.has(id)) return false
          return saveTitle(
            latest !== current || latest.updatedAt > stored.updatedAt ? latest : stored,
          )
        })) ?? false
      )
    } catch (error) {
      reportPersistenceError(error)
      return false
    }
  }

  async function deleteThread(id: string, evictOnly = false): Promise<boolean> {
    await init()
    if (!coordinator || !getThread(id) || removed.has(id)) return false
    if (owners.has(id)) return evictOnly ? false : deleteRecord(id)
    try {
      return (
        (await withThreadLock(id, async () => {
          const stored = await storage.getThread(id)
          if (stored?.status === 'running' || getThread(id)?.status === 'running') return false
          if (evictOnly) {
            if (id === activeThreadId.value) return false
            if (!stored) {
              removeRecord(id)
              return false
            }
          }
          return deleteRecord(id)
        })) ?? false
      )
    } catch (error) {
      reportPersistenceError(error)
      return false
    }
  }

  async function deleteRecord(id: string): Promise<boolean> {
    const thread = getThread(id)
    if (!thread || removed.has(id)) return false
    removed.add(id)
    const owner = owners.get(id)
    if (owner) stopOwnedRun(owner)
    removeRecord(id)
    try {
      await coordinator.delete(id)
      broadcast('delete', id)
      return true
    } catch {
      removed.delete(id)
      const restored = normalizeInterruptedThread(thread)
      upsert(restored)
      coordinator.schedule(restored)
      return false
    }
  }

  async function insertThread(thread: ResearchThread): Promise<ResearchThread> {
    if (!coordinator) return thread
    upsert(thread)
    const persistSelection = saveActiveId(thread.id)
    await coordinator.flush(thread).catch(reportPersistenceError)
    await persistSelection
    const evictions = evictionTail.then(async () => {
      if (records.value.length <= THREAD_LIMIT) return
      const snapshot = records.value
      let count = 0
      for (const candidate of [...threads.value].reverse()) {
        if (records.value.length <= THREAD_LIMIT) break
        const current = getThread(candidate.id)
        if (
          !current ||
          current.id === activeThreadId.value ||
          current.status === 'running' ||
          owners.has(current.id)
        )
          continue
        if (await deleteThread(current.id, true)) count++
      }
      if (count) evictionNotice.value = { count, snapshot }
    })
    evictionTail = evictions.catch(reportPersistenceError)
    await evictionTail
    return thread
  }

  async function createThread(
    settings: ThreadSettings = { preset: 'auto', ...AGENT_BUDGET_PRESETS.auto },
  ): Promise<ResearchThread> {
    await init()
    const now = new Date().toISOString()
    return insertThread({
      schemaVersion: 2,
      id: createRuntimeId(),
      title: '',
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      settings: { ...settings },
      messages: [],
      steeringQueue: [],
      blackboard: createResearchBlackboard({
        rootQuery: '',
        maxSearches: settings.maxSearches,
        maxReads: settings.maxReads,
      }).serialize(),
      graph: {
        nodes: [
          {
            id: '0',
            kind: 'root',
            label: '',
            status: 'completed',
            learningIndices: [],
            verifiedCount: 0,
            createdAt: now,
            updatedAt: now,
          },
        ],
        edges: [],
      },
      reports: [],
    })
  }

  async function updateThreadSettings(id: string, settings: ThreadSettings): Promise<void> {
    await init()
    const thread = getThread(id)
    if (!thread || thread.status === 'running' || owners.has(id) || removed.has(id)) return
    const { maxReads, maxSearches } = settings
    const updated = {
      ...thread,
      updatedAt: new Date().toISOString(),
      settings: { ...settings },
      blackboard: {
        ...thread.blackboard,
        maxReads,
        maxSearches,
        budget: { ...thread.blackboard.budget, maxReads, maxSearches },
      },
    }
    upsert(updated)
    await coordinator.flush(updated).catch(reportPersistenceError)
  }

  async function setActiveReport(threadId: string, reportId: string): Promise<void> {
    await init()
    const thread = getThread(threadId)
    if (
      !thread ||
      removed.has(threadId) ||
      (thread.status === 'running' && !owners.has(threadId)) ||
      !thread.reports.some(({ id }) => id === reportId)
    )
      return
    const updated = { ...thread, activeReportId: reportId }
    upsert(updated)
    await coordinator.flush(updated).catch(reportPersistenceError)
  }

  function exportThreadJson(id: string): void {
    const thread = getThread(id)
    if (thread) downloadJson(thread, `deepfolio-${id.replace(/[^a-z0-9_-]/gi, '_')}.json`)
  }

  function exportAllThreadsJson(snapshot: readonly ResearchThread[] = records.value): void {
    downloadJson(
      { format: 'deepfolio-thread-backup', version: 1, threads: snapshot },
      `deepfolio-backup-${new Date().toISOString().slice(0, 10)}.json`,
    )
  }

  function acknowledgeEviction(): void {
    evictionNotice.value = undefined
  }

  function downloadJson(data: unknown, filename: string): void {
    if (typeof document === 'undefined') return
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
    )
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function importThreadJson(file: File): Promise<ResearchThread> {
    await init()
    const thread = normalizeInterruptedThread(parseThreadImport(JSON.parse(await file.text())))
    if (getThread(thread.id) || removed.has(thread.id)) thread.id = createRuntimeId()
    return insertThread(thread)
  }

  return {
    threads,
    activeThread,
    activeThreadId,
    isHydrated,
    isPersistent,
    persistenceError,
    evictionNotice,
    init,
    getThread,
    createThread,
    selectThread,
    renameThread,
    deleteThread,
    exportThreadJson,
    exportAllThreadsJson,
    acknowledgeEviction,
    importThreadJson,
    updateThreadSettings,
    setActiveReport,
    flushPending,
    beginThreadRun,
    endThreadRun,
    isOwnedByCurrentTab: (id: string) => owners.has(id),
    isStopPending: (id: string) => pendingStops.has(id),
    requestThreadStop,
    publishThread,
    checkpointThread,
  }
})
