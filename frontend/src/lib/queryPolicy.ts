import type { QueryKey } from '@tanstack/react-query'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const DATA_REVISION = import.meta.env.VITE_PUBLIC_DATA_REVISION ?? '2026-12-06'
export const CACHE_SCHEMA = 'public-cache-v1'
export const API_BASE = import.meta.env.VITE_API_BASE_URL ?? ''

export const CACHE_POLICY = {
  census: { staleTime: DAY, gcTime: DAY },
  amenities: { staleTime: HOUR, gcTime: DAY },
  crime: { staleTime: HOUR, gcTime: HOUR },
  popular: { staleTime: 30 * MINUTE, gcTime: DAY },
  search: { staleTime: 10 * MINUTE, gcTime: 30 * MINUTE },
  heatmap: { staleTime: HOUR, gcTime: HOUR },
} as const

export function publicKey(resource: string, ...identity: unknown[]) {
  return [resource, ...identity, DATA_REVISION] as const
}

// A revision partitions HTTP caches too; it does not request historical data.
export function publicApiUrl(path: string) {
  return `${API_BASE}${path}${path.includes('?') ? '&' : '?'}dataVersion=${encodeURIComponent(DATA_REVISION)}`
}

export class HttpError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

export function retryPublicQuery(failureCount: number, error: Error) {
  return failureCount < 1 && !(error instanceof HttpError && error.status < 500)
}

const PERSISTED_RESOURCES = new Set([
  'suburb-tenure', 'suburb-language', 'suburb-birthcountry', 'suburb-education',
  'suburb-housing-mix', 'suburb-density', 'suburb-amenities', 'distances', 'nearby',
])

export function persistenceMaxAge(key: QueryKey): number | undefined {
  if (key.at(-1) !== DATA_REVISION) return undefined
  if (key[0] === 'popular-suburbs' && key[1] === 8) return HOUR
  if (typeof key[0] === 'string' && PERSISTED_RESOURCES.has(key[0]) && typeof key[1] === 'string') return DAY
  return undefined
}
