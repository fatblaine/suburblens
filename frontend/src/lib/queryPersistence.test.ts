import { dehydrate } from '@tanstack/react-query'
import type { PersistedClient } from '@tanstack/react-query-persist-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPublicQueryClient } from './queryClient'
import { createPublicPersister, PERSISTENCE_BUSTER, prunePublicCache } from './queryPersistence'
import { DATA_REVISION, DAY, HOUR, publicKey } from './queryPolicy'

afterEach(() => vi.useRealTimers())

function snapshot(entries: Array<{ key: readonly unknown[]; age?: number; data?: unknown }>): PersistedClient {
  const client = createPublicQueryClient()
  for (const entry of entries) client.setQueryData(entry.key, entry.data ?? (entry.key[0] === 'popular-suburbs' ? [] : { salCode: entry.key[1] }), { updatedAt: Date.now() - (entry.age ?? 0) })
  const result = { timestamp: Date.now(), buster: PERSISTENCE_BUSTER, clientState: dehydrate(client) }
  client.clear()
  return result
}

describe('public cache persistence', () => {
  it('excludes private data, searches, GeoJSON and expired entries independently', () => {
    const value = snapshot([
      { key: publicKey('suburb-tenure', '12345') },
      { key: publicKey('popular-suburbs', 8), age: HOUR + 1 },
      { key: publicKey('suburb-language', '12345'), age: DAY + 1 },
      { key: publicKey('heatmap', 'sydney') },
      { key: publicKey('suburbSearch', 'glebe') },
      { key: ['session'], data: { access_token: 'never-persist' } },
    ])
    const result = prunePublicCache(value)!
    expect(result.clientState.queries.map(query => query.queryKey[0])).toEqual(['suburb-tenure'])
    expect(JSON.stringify(result)).not.toContain('never-persist')
    expect(result.clientState.mutations).toEqual([])
  })

  it('does not renew old query timestamps when another query updates the snapshot', () => {
    vi.useFakeTimers()
    const value = snapshot([{ key: publicKey('popular-suburbs', 8), age: HOUR - 100 }])
    const original = value.clientState.queries[0].state.dataUpdatedAt
    expect(prunePublicCache(value)!.clientState.queries[0].state.dataUpdatedAt).toBe(original)
    value.timestamp += 200
    expect(prunePublicCache(value, Date.now() + 200)!.clientState.queries).toEqual([])
  })

  it('discards malformed public payloads instead of restoring them into components', () => {
    const value = snapshot([
      { key: publicKey('popular-suburbs', 8), data: { invalid: true } },
      { key: publicKey('suburb-tenure', '12345'), data: 'invalid' },
    ])
    expect(prunePublicCache(value)!.clientState.queries).toEqual([])
  })

  it('rejects incompatible revisions, snapshots and future timestamps', () => {
    const value = snapshot([{ key: publicKey('suburb-tenure', '12345') }])
    expect(prunePublicCache({ ...value, buster: 'old-schema' })).toBeUndefined()
    expect(prunePublicCache({ ...value, timestamp: Date.now() - DAY })).toBeUndefined()
    expect(prunePublicCache({ ...value, timestamp: Date.now() + HOUR })).toBeUndefined()
    value.clientState.queries[0].queryKey = ['suburb-tenure', '12345', `${DATA_REVISION}-old`]
    expect(prunePublicCache(value)!.clientState.queries).toEqual([])
    expect(prunePublicCache(null)).toBeUndefined()
  })

  it('caps SAL count and byte size while retaining a recent leaderboard', () => {
    const value = snapshot([
      { key: publicKey('popular-suburbs', 8), data: [] },
      ...Array.from({ length: 40 }, (_, i) => ({ key: publicKey('suburb-tenure', `${10000 + i}`) })),
      { key: publicKey('suburb-language', '99999'), data: { padding: 'x'.repeat(2 * 1024 * 1024) } },
    ])
    const result = prunePublicCache(value)!
    expect(result.clientState.queries[0].queryKey[0]).toBe('popular-suburbs')
    expect(result.clientState.queries.length).toBe(31)
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThan(1024 * 1024)
  })

  it('a timed-out read cannot hydrate later and storage failures remain nonfatal', async () => {
    vi.useFakeTimers()
    let finish!: (value: PersistedClient) => void
    const storage = { read: () => new Promise<PersistedClient>(resolve => { finish = resolve }), write: vi.fn(), remove: vi.fn().mockResolvedValue(undefined) }
    const persister = createPublicPersister(storage)
    const restored = persister.restoreClient()
    await vi.advanceTimersByTimeAsync(301)
    expect(await restored).toBeUndefined()
    finish(snapshot([{ key: publicKey('suburb-tenure', '12345') }]))
    await Promise.resolve()
    expect(storage.write).not.toHaveBeenCalled()
    const broken = createPublicPersister({ read: async () => { throw new Error('denied') }, write: async () => {}, remove: async () => { throw new Error('denied') } })
    expect(await broken.restoreClient()).toBeUndefined()
  })

  it('coalesces writes and removal prevents a queued write from resurrecting the cache', async () => {
    vi.useFakeTimers()
    const storage = { read: async () => undefined, write: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) }
    const persister = createPublicPersister(storage)
    const value = snapshot([{ key: publicKey('popular-suburbs', 8), data: [] }])
    persister.persistClient(value)
    persister.persistClient(value)
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.write).toHaveBeenCalledTimes(1)
    persister.persistClient(value)
    await persister.removeClient()
    await vi.advanceTimersByTimeAsync(1000)
    expect(storage.write).toHaveBeenCalledTimes(1)
  })
})
