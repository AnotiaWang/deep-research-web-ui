import type { ResearchThread } from '~~/shared/types/agent-thread'

export const THREAD_DB_NAME = 'deep-research'
export const THREAD_DB_VERSION = 2
export const THREAD_LIMIT = 100

export interface ThreadStorage {
  readonly persistent: boolean
  listThreads(): Promise<ResearchThread[]>
  getThread(id: string): Promise<ResearchThread | undefined>
  putThread(thread: ResearchThread): Promise<void>
  putThreadIfAbsent?(thread: ResearchThread): Promise<boolean>
  deleteThread(id: string): Promise<void>
  clearThreads(): Promise<void>
  getMeta<T>(key: string): Promise<T | undefined>
  setMeta(key: string, value: unknown): Promise<void>
  readLegacyV1History(): Promise<unknown>
}

function toCloneable<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value))
}

// A coordinator hands the adapters a detached, JSON-compatible value. Direct writes
// still take their own copy, including writes from reactive or otherwise mutable callers.
const preparedThreadWrites = new WeakSet<ResearchThread>()

function prepareThreadWrite(thread: ResearchThread): ResearchThread {
  const snapshot = toCloneable(thread)
  preparedThreadWrites.add(snapshot)
  return snapshot
}

function threadWriteSnapshot(thread: ResearchThread): ResearchThread {
  return preparedThreadWrites.has(thread) ? thread : toCloneable(thread)
}

export function createMemoryThreadStorage(): ThreadStorage {
  const threads = new Map<string, ResearchThread>()
  const meta = new Map<string, unknown>()
  return {
    persistent: false,
    async listThreads() {
      return [...threads.values()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(toCloneable)
    },
    async getThread(id) {
      return toCloneable(threads.get(id))
    },
    async putThread(thread) {
      threads.set(thread.id, threadWriteSnapshot(thread))
    },
    async putThreadIfAbsent(thread) {
      if (threads.has(thread.id)) return false
      threads.set(thread.id, toCloneable(thread))
      return true
    },
    async deleteThread(id) {
      threads.delete(id)
    },
    async clearThreads() {
      threads.clear()
    },
    async getMeta<T>(key: string) {
      return toCloneable(meta.get(key)) as T | undefined
    },
    async setMeta(key, value) {
      meta.set(key, toCloneable(value))
    },
    async readLegacyV1History() {
      return toCloneable(meta.get('history'))
    },
  }
}

export function createIndexedDBThreadStorage(idb?: IDBFactory): ThreadStorage {
  if (!idb) {
    try {
      idb = globalThis.indexedDB
    } catch {
      // Access may be denied in private or sandboxed contexts.
    }
  }
  if (!idb) return createMemoryThreadStorage()
  const factory = idb
  let dbPromise: Promise<IDBDatabase> | undefined

  function openDb() {
    if (dbPromise) return dbPromise
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(THREAD_DB_NAME, THREAD_DB_VERSION)
      let blocked = false
      request.onblocked = () => {
        blocked = true
        reject(new Error('The thread database upgrade is blocked by another tab.'))
      }
      request.onupgradeneeded = () => {
        if (blocked) {
          request.transaction?.abort()
          return
        }
        const db = request.result
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv')
        if (!db.objectStoreNames.contains('threads')) {
          const threads = db.createObjectStore('threads', { keyPath: 'id' })
          threads.createIndex('updatedAt', 'updatedAt', { unique: false })
        }
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        if (blocked) {
          db.close()
          return
        }
        const reset = () => {
          if (dbPromise === opening) dbPromise = undefined
        }
        db.onclose = reset
        db.onversionchange = () => {
          db.close()
          reset()
        }
        resolve(db)
      }
    })
    dbPromise = opening
    void opening.catch(() => {
      if (dbPromise === opening) dbPromise = undefined
    })
    return opening
  }

  async function transaction<T>(
    name: 'threads' | 'kv',
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore, complete: (value: T) => void) => void,
  ): Promise<T> {
    const db = await openDb()
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(name, mode)
      let result: T
      tx.oncomplete = () => resolve(result)
      tx.onabort = () =>
        reject(tx.error ?? new Error('The thread storage transaction was aborted.'))
      tx.onerror = () => reject(tx.error ?? new Error('The thread storage transaction failed.'))
      run(tx.objectStore(name), (value) => (result = value))
    })
  }

  function request<T>(
    name: 'threads' | 'kv',
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ) {
    return transaction<T>(name, mode, (store, complete) => {
      const operation = run(store)
      operation.onsuccess = () => complete(operation.result)
    })
  }

  return {
    persistent: true,
    async listThreads() {
      const threads = await request<ResearchThread[]>('threads', 'readonly', (store) =>
        store.index('updatedAt').getAll(),
      )
      return threads.reverse()
    },
    getThread: (id) => request('threads', 'readonly', (store) => store.get(id)),
    async putThread(thread) {
      const snapshot = threadWriteSnapshot(thread)
      await request('threads', 'readwrite', (store) => store.put(snapshot))
    },
    putThreadIfAbsent(thread) {
      const snapshot = toCloneable(thread)
      return transaction<boolean>('threads', 'readwrite', (store, complete) => {
        const existing = store.getKey(snapshot.id)
        existing.onsuccess = () => {
          if (existing.result !== undefined) {
            complete(false)
            return
          }
          const insert = store.add(snapshot)
          insert.onsuccess = () => complete(true)
        }
      })
    },
    async deleteThread(id) {
      await request('threads', 'readwrite', (store) => store.delete(id))
    },
    async clearThreads() {
      await request('threads', 'readwrite', (store) => store.clear())
    },
    getMeta: (key) => request('kv', 'readonly', (store) => store.get(key)),
    async setMeta(key, value) {
      const snapshot = toCloneable(value)
      await request('kv', 'readwrite', (store) => store.put(snapshot, key))
    },
    readLegacyV1History: () => request('kv', 'readonly', (store) => store.get('history')),
  }
}

interface PendingThreadWrite {
  pending?: ResearchThread
  timer?: ReturnType<typeof setTimeout>
  inFlight?: Promise<void>
  force?: boolean
}

export interface ThreadWriteOptions {
  debounceMs?: number
  onError?: (threadId: string, error: unknown) => void
  onWritten?: (threadId: string) => void
}

export class ThreadWriteCoordinator {
  private readonly storage: ThreadStorage
  private readonly options: ThreadWriteOptions
  private readonly writes = new Map<string, PendingThreadWrite>()
  private readonly deleted = new Set<string>()
  private readonly deletions = new Map<string, Promise<void>>()

  constructor(storage: ThreadStorage, options: ThreadWriteOptions = {}) {
    this.storage = storage
    this.options = options
  }

  private queue(thread: ResearchThread, immutable: boolean) {
    if (this.deleted.has(thread.id)) return
    let write = this.writes.get(thread.id)
    if (!write) {
      write = {}
      this.writes.set(thread.id, write)
    }
    write.pending = immutable ? thread : prepareThreadWrite(thread)
    clearTimeout(write.timer)
    write.timer = undefined
    return write
  }

  /** Pass immutable only when the caller owns the snapshot and will never mutate it. */
  schedule(thread: ResearchThread, immutable = false): void {
    const write = this.queue(thread, immutable)
    if (!write || write.inFlight) return
    this.debounce(thread.id, write)
  }

  private debounce(id: string, write: PendingThreadWrite) {
    write.timer = setTimeout(() => {
      if (this.writes.get(id) === write) void this.drain(id, write).catch(() => {})
    }, this.options.debounceMs ?? 400)
  }

  flush(thread: ResearchThread, immutable = false): Promise<void> {
    const write = this.queue(thread, immutable)
    return write ? this.drain(thread.id, write, true) : Promise.resolve()
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.writes].map(([id, write]) => this.drain(id, write, true)))
  }

  private drain(id: string, write: PendingThreadWrite, force = false): Promise<void> {
    clearTimeout(write.timer)
    write.timer = undefined
    if (force) write.force = true
    write.inFlight ??= Promise.resolve().then(async () => {
      let failed: ResearchThread | undefined
      try {
        while (write.pending && !this.deleted.has(id)) {
          const snapshot = write.pending
          write.pending = undefined
          try {
            const prepared = preparedThreadWrites.has(snapshot)
              ? snapshot
              : prepareThreadWrite(snapshot)
            await this.storage.putThread(prepared)
          } catch (error) {
            this.options.onError?.(id, error)
            if (!this.deleted.has(id)) {
              if (write.pending) {
                if (write.force) continue
                break
              }
              write.pending = failed = snapshot
            }
            throw error
          }
          if (!this.deleted.has(id)) this.options.onWritten?.(id)
          if (!write.force) break
        }
      } finally {
        write.inFlight = undefined
        write.force = false
        if (!write.pending) this.writes.delete(id)
        else if (write.pending !== failed && !this.deleted.has(id)) this.debounce(id, write)
      }
    })
    return write.inFlight
  }

  delete(threadId: string): Promise<void> {
    const deleting = this.deletions.get(threadId)
    if (deleting) return deleting
    this.deleted.add(threadId)
    const write = this.writes.get(threadId)
    clearTimeout(write?.timer)
    if (write) write.pending = undefined
    const deletion = (async () => {
      try {
        await write?.inFlight?.catch(() => {})
        await this.storage.deleteThread(threadId)
      } catch (error) {
        this.deleted.delete(threadId)
        this.options.onError?.(threadId, error)
        throw error
      } finally {
        this.writes.delete(threadId)
        this.deletions.delete(threadId)
      }
    })()
    this.deletions.set(threadId, deletion)
    return deletion
  }
}
