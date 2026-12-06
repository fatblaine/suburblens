import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPublicQueryClient } from '../lib/queryClient'
import { DATA_REVISION, DAY, publicKey } from '../lib/queryPolicy'
import type { TenureResponse } from '../types/api'
import { heatmapOptions, tenureBatchOptions } from './suburbs'

vi.mock('../lib/supabase', () => ({ supabase: {} }))
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const row = (salCode: string, postcode = '2000') => ({ salCode, postcode }) as TenureResponse

describe('public request reuse', () => {
  it('requests only missing SALs, canonicalizes batches and seeds detail caches', async () => {
    const client = createPublicQueryClient()
    const originalTime = Date.now() - 1000
    client.setQueryData(publicKey('suburb-tenure', '10001'), row('10001'), { updatedAt: originalTime })
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => [row('10003'), row('10002')] })
    vi.stubGlobal('fetch', fetcher)
    const options = tenureBatchOptions(client, ['10003', '10001', '10002', '10003'])
    expect(options.queryKey).toEqual(tenureBatchOptions(client, ['10002', '10003', '10001']).queryKey)
    const result = await client.fetchQuery(options)
    const url = new URL(fetcher.mock.calls[0][0], 'https://example.test')
    expect(url.searchParams.getAll('salCodes')).toEqual(['10002', '10003'])
    expect(url.searchParams.get('dataVersion')).toBe(DATA_REVISION)
    expect(result.map(r => r.salCode)).toEqual(['10001', '10002', '10003'])
    expect(client.getQueryState(publicKey('suburb-tenure', '10001'))!.dataUpdatedAt).toBe(originalTime)
    expect(client.getQueryData(publicKey('suburb-tenure', '10002'))).toEqual(row('10002'))
    expect(client.getQueryCache().find({ queryKey: publicKey('suburb-tenure', '10002') })!.gcTime).toBe(DAY)
    await client.fetchQuery(tenureBatchOptions(client, ['10001', '10002', '10003']))
    expect(fetcher).toHaveBeenCalledTimes(1)
    client.clear()
  })

  it('restored singles avoid a batch entirely and retain their age', async () => {
    const client = createPublicQueryClient()
    const updatedAt = Date.now() - DAY + 1000
    client.setQueryData(publicKey('suburb-tenure', '10001'), row('10001'), { updatedAt })
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await client.fetchQuery(tenureBatchOptions(client, ['10001']))
    expect(fetcher).not.toHaveBeenCalled()
    expect(client.getQueryState(publicKey('suburb-tenure-batch', ['10001']))!.dataUpdatedAt).toBe(updatedAt)
    client.clear()
  })

  it('late batches cannot overwrite newer detail results', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const client = createPublicQueryClient()
    let finish!: (value: unknown) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { finish = resolve })))
    const promise = client.fetchQuery(tenureBatchOptions(client, ['10001']))
    client.setQueryData(publicKey('suburb-tenure', '10001'), row('10001', 'new'), { updatedAt: Date.now() })
    finish({ ok: true, json: async () => [row('10001', 'old')] })
    expect((await promise)[0].postcode).toBe('new')
    expect(client.getQueryData(publicKey('suburb-tenure', '10001'))).toEqual(row('10001', 'new'))
    client.clear()
  })

  it('deduplicates concurrent heatmap requests and isolates cities', async () => {
    const client = createPublicQueryClient()
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ type: 'FeatureCollection', features: [] }) })
    vi.stubGlobal('fetch', fetcher)
    const [first, second] = await Promise.all([client.fetchQuery(heatmapOptions('sydney')), client.fetchQuery(heatmapOptions('sydney'))])
    expect(first).toBe(second)
    expect(fetcher).toHaveBeenCalledTimes(1)
    await client.fetchQuery(heatmapOptions('melbourne'))
    expect(fetcher).toHaveBeenCalledTimes(2)
    client.clear()
  })
})
