import { describe, expect, it } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { API_BASE, DATA_REVISION, DAY, publicKey } from './queryPolicy'
import { seedPrerenderedTenure } from './prerenderTenure'

describe('public tenure prerender seed', () => {
  const key = publicKey('suburb-tenure', '10001')
  const data = { salCode: '10001', salName: 'Glebe', tenure: { rent: {}, mortgage: {}, outright: {} } }
  const seed = { apiBase: API_BASE, revision: DATA_REVISION, fetchedAt: Date.now() - 1000, data }

  it('keeps the original timestamp and does not overwrite a newer result', () => {
    const client = new QueryClient()
    seedPrerenderedTenure(client, '/suburb/10001', JSON.stringify(seed))
    expect(client.getQueryState(key)?.dataUpdatedAt).toBe(seed.fetchedAt)
    expect(client.getQueryData(key)).toEqual(data)

    const newer = { ...data, salName: 'New value' }
    client.setQueryData(key, newer)
    seedPrerenderedTenure(client, '/suburb/10001', JSON.stringify(seed))
    expect(client.getQueryData(key)).toEqual(newer)
    client.clear()
  })

  it('ignores mismatched revisions, sources, paths, and expired snapshots', () => {
    const client = new QueryClient()
    for (const invalid of [
      { ...seed, apiBase: API_BASE + '/other' },
      { ...seed, revision: DATA_REVISION + '-other' },
      { ...seed, fetchedAt: Date.now() - DAY },
      { ...seed, fetchedAt: Date.now() + DAY },
      { ...seed, data: { ...data, salCode: '10002' } },
    ]) {
      seedPrerenderedTenure(client, '/suburb/10001', JSON.stringify(invalid))
    }
    seedPrerenderedTenure(client, '/compare', JSON.stringify(seed))
    seedPrerenderedTenure(client, '/suburb/10001', '{')
    expect(client.getQueryCache().getAll()).toHaveLength(0)
  })
})
