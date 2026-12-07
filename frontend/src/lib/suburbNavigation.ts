import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { tenureBatchOptions, tenureOptions } from '../api/suburbs'
import { loadComparePage, loadSuburbDetailPage } from './routeImports'

const pending = new Set<string>()

function prefetch(key: string, work: () => Promise<unknown>) {
  const connection = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string }
  }).connection
  if (connection?.saveData || connection?.effectiveType?.endsWith('2g')) return
  if (pending.size >= 2 || pending.has(key)) return
  pending.add(key)
  void work().catch(() => {}).finally(() => pending.delete(key))
}

export function useSuburbNavigation() {
  const client = useQueryClient()
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(hover.current), [])
  function detail(salCode: string) {
    prefetch(salCode, async () => {
      const batchInFlight = client.isFetching({
        predicate: query => query.queryKey[0] === 'suburb-tenure-batch'
          && Array.isArray(query.queryKey[1]) && query.queryKey[1].includes(salCode),
      })
      await Promise.allSettled([
        loadSuburbDetailPage(),
        batchInFlight ? undefined : client.prefetchQuery(tenureOptions(salCode)),
      ])
    })
  }
  return {
    detail(salCode: string, delay = 0) {
      clearTimeout(hover.current)
      if (delay) hover.current = setTimeout(() => detail(salCode), delay)
      else detail(salCode)
    },
    cancelHover() { clearTimeout(hover.current) },
    compare(salCodes: string[]) {
      const options = tenureBatchOptions(client, salCodes)
      prefetch(options.queryKey.join(':'), () => Promise.allSettled([
        loadComparePage(),
        client.prefetchQuery(options),
      ]))
    },
  }
}
