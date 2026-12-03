import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, shallowRef } from 'vue'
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

export interface ThreadSummary {
  id: string
  title: string
  status: ThreadStatus
  createdAt: string
  updatedAt: string
  reportVersionCount: number
}

type ThreadNotification = { type: 'upsert' | 'delete'; threadId: string; senderId: string }

export const useThreadsStore = defineStore('threads', () => {
  const records = shallowRef<ResearchThread[]>([])
  const activeThreadId = ref<string>()
  const isHydrated = ref(false)
  const isPersistent = ref(false)
  const persistenceError = ref<string>()
  const activeThread = computed(() => getThread(activeThreadId.value))
  const threads = computed<ThreadSummary[]>(() =>
    records.value
      .map(({ id, title, status, createdAt, updatedAt, reports }) => ({
        id,
        title,
        status,
        createdAt,
        updatedAt,
        reportVersionCount: reports.length,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  )
  const owners = new Map<string, { stop: () => void; release: () => void }>()
  const removed = new Set<string>()
  const notificationReads = new Map<string, symbol>()
  let storage: ThreadStorage
  let coordinator: ThreadWriteCoordinator
  let initialization: Promise<void> | undefined
  let activeIdWrite = Promise.resolve()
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
  }

  function broadcast(type: ThreadNotification['type'], threadId: string) {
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
    if (activeThreadId.value === threadId) void saveActiveId(threads.value[0]?.id)
  }

  async function onNotification(event: MessageEvent<ThreadNotification>) {
    const { type, threadId, senderId: sender } = event.data ?? {}
    if (
      sender === senderId ||
      typeof threadId !== 'string' ||
      owners.has(threadId) ||
      removed.has(threadId)
    )
      return
    if (type !== 'upsert' && type !== 'delete') return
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

  function onVisibilityChange() {
    if (document.visibilityState === 'hidden') void flushPending().catch(reportPersistenceError)
  }

  async function withThreadLock(id: string, work: () => void | Promise<void>) {
    const locks = storage.persistent ? globalThis.navigator?.locks : undefined
    if (!locks) return work()
    await locks.request(`dr-thread-${id}`, { ifAvailable: true }, async (lock) => {
      if (lock) await work()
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
          .map(({ id }) =>
            withThreadLock(id, async () => {
              // The running snapshot can change between listing records and acquiring its lock.
              const stored = await storage.getThread(id)
              if (!stored) return removeRecord(id)
              const recovered = normalizeInterruptedThread(stored)
              if (recovered !== stored) {
                // Recovery writes must finish under this lock, including when storage fails.
                await storage.putThread(recovered)
                broadcast('upsert', id)
              }
              upsert(recovered)
            }).catch(reportPersistenceError),
          ),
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
    for (const { stop } of owners.values()) stop()
    void flushPending().catch(reportPersistenceError)
  })

  async function flushPending(): Promise<void> {
    await coordinator?.flushAll()
  }

  function beginThreadRun(threadId: string, stop: () => void): Promise<boolean> {
    return new Promise((resolve) => {
      void withThreadLock(threadId, () => {
        const thread = getThread(threadId)
        if (
          disposed ||
          !thread ||
          thread.status === 'running' ||
          removed.has(threadId) ||
          owners.has(threadId)
        )
          return
        return new Promise<void>((release) => {
          owners.set(threadId, { stop, release })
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

  function publishThread(snapshot: ResearchThread): void {
    const current = getThread(snapshot.id)
    if (
      !current ||
      removed.has(snapshot.id) ||
      (current.status === 'running' && !owners.has(snapshot.id))
    )
      return
    const thread =
      current.reports.length === snapshot.reports.length
        ? { ...snapshot, activeReportId: current.activeReportId }
        : snapshot
    upsert(thread)
    coordinator.schedule(thread)
  }

  async function checkpointThread(snapshot: ResearchThread): Promise<void> {
    if (removed.has(snapshot.id)) return
    // The loop publishes synchronously and queues checkpoint callbacks. A newer live snapshot can
    // already be visible by the time a queued callback runs.
    const current = getThread(snapshot.id)
    if (current && (current.status !== 'running' || owners.has(snapshot.id)))
      await coordinator.flush(current).catch(reportPersistenceError)
  }

  async function selectThread(id: string | undefined): Promise<void> {
    await init()
    if (!coordinator || (id && (!getThread(id) || removed.has(id)))) return
    await saveActiveId(id)
  }

  async function deleteThread(id: string): Promise<void> {
    await init()
    const thread = getThread(id)
    if (!coordinator || !thread || (thread.status === 'running' && !owners.has(id))) return
    removed.add(id)
    owners.get(id)?.stop()
    removeRecord(id)
    try {
      await coordinator.delete(id)
      broadcast('delete', id)
    } catch {
      removed.delete(id)
      const restored = normalizeInterruptedThread(thread)
      upsert(restored)
      coordinator.schedule(restored)
    }
  }

  async function insertThread(thread: ResearchThread): Promise<ResearchThread> {
    if (!coordinator) return thread
    upsert(thread)
    const persistSelection = saveActiveId(thread.id)
    await coordinator.flush(thread).catch(reportPersistenceError)
    await persistSelection
    const excess = Math.max(0, records.value.length - THREAD_LIMIT)
    const evicted = threads.value
      .filter(
        ({ id, status }) =>
          id !== activeThreadId.value &&
          status !== 'running' &&
          !owners.has(id) &&
          !removed.has(id),
      )
      .reverse()
      .slice(0, excess)
    await Promise.all(evicted.map(({ id }) => deleteThread(id)))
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
    if (!thread || typeof document === 'undefined') return
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(thread, null, 2)], { type: 'application/json' }),
    )
    const link = document.createElement('a')
    link.href = url
    link.download = `deepfolio-${id.replace(/[^a-z0-9_-]/gi, '_')}.json`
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
    init,
    getThread,
    createThread,
    selectThread,
    deleteThread,
    exportThreadJson,
    importThreadJson,
    updateThreadSettings,
    setActiveReport,
    flushPending,
    beginThreadRun,
    endThreadRun,
    publishThread,
    checkpointThread,
  }
})
