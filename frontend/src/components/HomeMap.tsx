import { lazy, Suspense, useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { heatmapOptions } from '../api/suburbs'
import { useInitialMapCity } from '../lib/useInitialMapCity'
import type { MapComparison, MapFocusRequest } from './MapExplorer'
import LoadErrorBoundary from './LoadErrorBoundary'

const loadMapExplorer = () => import('./MapExplorer')
const MapExplorer = lazy(loadMapExplorer)

export default function HomeMap({ comparison, focusRequest }: { comparison: MapComparison; focusRequest?: MapFocusRequest }) {
  const client = useQueryClient()
  const initialCity = useInitialMapCity('home', focusRequest?.suburb.gccsaName)

  useEffect(() => {
    // Start loading the map bundle while the default-city request is in flight.
    void loadMapExplorer().catch(() => {})
  }, [])

  useEffect(() => {
    if (initialCity !== undefined) void client.prefetchQuery(heatmapOptions(initialCity))
  }, [client, initialCity])

  const placeholder = (
    <div role="status"
      className="h-[calc(clamp(21rem,55svh,34rem)+166px)] rounded-2xl border border-white/10 bg-[#172b36] p-4 text-sm text-fg sm:h-[calc(clamp(21rem,55svh,34rem)+174px)] md:h-[calc(clamp(21rem,55svh,34rem)+129px)] lg:h-[calc(min(62svh,564px)+77px)]">
      Loading the suburb map…
    </div>
  )

  return (
    <LoadErrorBoundary>
      <Suspense fallback={placeholder}>
        {initialCity === undefined ? placeholder : (
          <MapExplorer surface="home" initialCity={initialCity} comparison={comparison} focusRequest={focusRequest} />
        )}
      </Suspense>
    </LoadErrorBoundary>
  )
}
