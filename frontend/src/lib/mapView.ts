import type { SuburbSearchResult } from '../types/api'

export type MapCity = 'sydney' | 'melbourne'
export type MapMetric = 'rsi' | 'amenities' | 'crime'
export type MapSurface = 'home' | 'map'

interface MapView {
  city: MapCity
  metric: MapMetric
  center: [number, number]
  zoom: number
  salCode: string | null
  anchor?: [number, number]
}

const views: Partial<Record<MapSurface, MapView>> = {}
let comparison: SuburbSearchResult[] = []

export const mapView = {
  read: (surface: MapSurface) => views[surface],
  save(surface: MapSurface, view: MapView) {
    views[surface] = view
  },
  readComparison: () => comparison,
  saveComparison(suburbs: SuburbSearchResult[]) {
    comparison = suburbs
  },
}
