import { QueryClient } from '@tanstack/react-query'
import { CACHE_POLICY, retryPublicQuery } from './queryPolicy'

export function createPublicQueryClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: retryPublicQuery } } })
  // Hydrated and batch-seeded queries need these defaults before mounting.
  for (const resource of [
    'suburb-tenure', 'suburb-language', 'suburb-birthcountry', 'suburb-education',
    'suburb-housing-mix', 'suburb-density', 'distances', 'nearby', 'suburb-tenure-batch',
  ]) client.setQueryDefaults([resource], CACHE_POLICY.census)
  client.setQueryDefaults(['suburb-amenities'], CACHE_POLICY.amenities)
  client.setQueryDefaults(['suburb-crime'], CACHE_POLICY.crime)
  client.setQueryDefaults(['popular-suburbs'], CACHE_POLICY.popular)
  client.setQueryDefaults(['suburbSearch'], CACHE_POLICY.search)
  client.setQueryDefaults(['heatmap'], CACHE_POLICY.heatmap)
  return client
}
