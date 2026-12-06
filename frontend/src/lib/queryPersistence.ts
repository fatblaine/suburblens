import { del, get, set } from 'idb-keyval'
import type { PersistedClient, Persister } from '@tanstack/react-query-persist-client'
import { API_BASE, CACHE_SCHEMA, DATA_REVISION, DAY, persistenceMaxAge } from './queryPolicy'

export const PERSISTENCE_BUSTER = `${CACHE_SCHEMA}:${DATA_REVISION}`
const STORAGE_KEY = `${CACHE_SCHEMA}:${import.meta.env.MODE}:${API_BASE || 'same-origin'}`
const MAX_BYTES = 1024 * 1024
const MAX_QUERIES = 150
const MAX_SUBURBS = 30

export interface CacheStorage {
  read(): Promise<unknown>
  write(client: PersistedClient): Promise<void>
  remove(): Promise<void>
}

// Every entry retains its original timestamp. Updating a snapshot must never
// renew an old leaderboard or keep an abandoned suburb forever.
export function prunePublicCache(value: unknown, now = Date.now()): PersistedClient | undefined {
  if (!value || typeof value !== 'object') return undefined
  const client = value as PersistedClient
  if (client.buster !== PERSISTENCE_BUSTER || !Number.isFinite(client.timestamp)
    || client.timestamp > now || now - client.timestamp >= DAY
    || !Array.isArray(client.clientState?.queries)) return undefined

  const candidates = client.clientState.queries.filter(query => {
    if (!query || typeof query !== 'object') return false
    if (!Array.isArray(query.queryKey) || typeof query.queryHash !== 'string') return false
    const ageLimit = persistenceMaxAge(query.queryKey)
    const state = query.state
    const data = state?.data
    const validData = query.queryKey[0] === 'popular-suburbs' ? Array.isArray(data)
      : data !== null && typeof data === 'object' && !Array.isArray(data)
    return ageLimit !== undefined && validData && state?.status === 'success'
      && Number.isFinite(state.dataUpdatedAt) && state.dataUpdatedAt > 0
      && state.dataUpdatedAt <= now && now - state.dataUpdatedAt < ageLimit
  }).sort((a, b) => {
    // Keep the current homepage's leaderboard before less recent profiles.
    const priority = Number(b.queryKey[0] === 'popular-suburbs') - Number(a.queryKey[0] === 'popular-suburbs')
    return priority || b.state.dataUpdatedAt - a.state.dataUpdatedAt
  })

  const queries: PersistedClient['clientState']['queries'] = []
  const suburbs = new Set<string>()
  let bytes = 256
  for (const query of candidates) {
    if (queries.length >= MAX_QUERIES) break
    const sal = query.queryKey[0] === 'popular-suburbs' ? undefined : String(query.queryKey[1])
    if (sal && !suburbs.has(sal) && suburbs.size >= MAX_SUBURBS) continue
    const safeQuery = {
      queryKey: query.queryKey,
      queryHash: query.queryHash,
      state: { ...query.state, error: null, fetchFailureReason: null, fetchStatus: 'idle' as const },
    }
    const size = new TextEncoder().encode(JSON.stringify(safeQuery)).byteLength + 1
    if (bytes + size > MAX_BYTES) continue
    bytes += size
    if (sal) suburbs.add(sal)
    queries.push(safeQuery)
  }
  return { timestamp: client.timestamp, buster: client.buster, clientState: { mutations: [], queries } }
}

export function createPublicPersister(storage: CacheStorage, enabled = true): Persister {
  let pending: PersistedClient | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  // Serialize operations so a slow write cannot resurrect data after removal.
  let writes: Promise<void> = Promise.resolve()
  const queue = (operation: () => Promise<void>) => {
    writes = writes.then(operation).catch(() => {})
    return writes
  }
  const clear = () => {
    generation++
    if (timer) clearTimeout(timer)
    timer = undefined
    pending = undefined
    return queue(() => storage.remove())
  }
  return {
    persistClient(client) {
      if (!enabled) return
      pending = client
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        const value = pending
        pending = undefined
        const epoch = generation
        void queue(async () => {
          if (!value || epoch !== generation) return
          const pruned = prunePublicCache(value)
          if (pruned) await storage.write(pruned)
        })
      }, 1000)
    },
    async restoreClient() {
      if (!enabled) { void clear(); return undefined }
      const epoch = generation
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        // The read only returns a value; it never hydrates on its own. A late
        // IndexedDB result after the deadline cannot write to QueryClient.
        const value = await Promise.race([
          storage.read(),
          new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), 300) }),
        ])
        if (epoch !== generation) return undefined
        const pruned = prunePublicCache(value)
        if (!pruned) void clear()
        return pruned
      } catch {
        void clear()
        return undefined
      } finally {
        if (timeout) clearTimeout(timeout)
      }
    },
    removeClient: clear,
  }
}

export const publicPersister = createPublicPersister({
  read: () => get(STORAGE_KEY),
  write: client => set(STORAGE_KEY, client),
  remove: () => del(STORAGE_KEY),
}, import.meta.env.VITE_PUBLIC_CACHE_ENABLED !== 'false')
