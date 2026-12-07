import { lazy, Suspense, useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { heatmapOptions } from '../api/suburbs'
import { mapView } from '../lib/mapView'
import type { MapComparison, MapFocusRequest } from './MapExplorer'
import LoadErrorBoundary from './LoadErrorBoundary'

const MapExplorer = lazy(() => import('./MapExplorer'))

export default function HomeMap({ comparison, focusRequest }: { comparison: MapComparison; focusRequest?: MapFocusRequest }) {
  const client = useQueryClient()
  useEffect(() => {
    void client.prefetchQuery(heatmapOptions(mapView.read('home')?.city ?? 'sydney'))
  }, [client])

  return (
    <LoadErrorBoundary>
      <Suspense fallback={
        <div role="status"
          className="h-[calc(clamp(21rem,55svh,34rem)+166px)] rounded-2xl border border-white/10 bg-[#172b36] p-4 text-sm text-fg sm:h-[calc(clamp(21rem,55svh,34rem)+174px)] md:h-[calc(clamp(21rem,55svh,34rem)+129px)] lg:h-[calc(min(62svh,564px)+77px)]">
          Loading the suburb map…
        </div>
      }>
        <MapExplorer surface="home" comparison={comparison} focusRequest={focusRequest} />
      </Suspense>
    </LoadErrorBoundary>
  )
}
