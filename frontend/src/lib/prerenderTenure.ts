import type { QueryClient } from '@tanstack/react-query'
import { API_BASE, DATA_REVISION, DAY, publicKey } from './queryPolicy'
import type { TenureResponse } from '../types/api'

export function seedPrerenderedTenure(client: QueryClient, pathname: string, json: string | null) {
  const code = /^\/suburb\/(\d{5})\/?$/.exec(pathname)?.[1]
  if (!code || !json) return

  try {
    const seed = JSON.parse(json) as {
      apiBase?: string
      revision?: string
      fetchedAt?: number
      data?: TenureResponse
    }
    const now = Date.now()
    if (seed.apiBase !== API_BASE || seed.revision !== DATA_REVISION
      || typeof seed.fetchedAt !== 'number' || !Number.isFinite(seed.fetchedAt)
      || seed.fetchedAt > now || now - seed.fetchedAt >= DAY
      || seed.data?.salCode !== code || typeof seed.data.salName !== 'string'
      || !seed.data.tenure?.rent || !seed.data.tenure?.mortgage || !seed.data.tenure?.outright) return

    const key = publicKey('suburb-tenure', code)
    if ((client.getQueryState(key)?.dataUpdatedAt ?? 0) < seed.fetchedAt) {
      client.setQueryData(key, seed.data, { updatedAt: seed.fetchedAt })
    }
  } catch {
    // A malformed seed falls back to the normal public query.
  }
}
