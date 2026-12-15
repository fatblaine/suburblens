import type { SuburbSearchResult } from '../types/api'

export type MapCity = 'sydney' | 'melbourne'
export type MapMetric = 'rsi' | 'amenities' | 'crime'
export type MapSurface = 'home' | 'map'

export function cityOf(gccsaName: string): MapCity {
  return gccsaName.includes('Melbourne') ? 'melbourne' : 'sydney'
}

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
let preferredCity: MapCity | undefined

export const mapView = {
  read: (surface: MapSurface) => views[surface],
  save(surface: MapSurface, view: MapView) {
    views[surface] = view
  },
  clear(surface: MapSurface) {
    delete views[surface]
  },
  readPreferredCity: () => preferredCity,
  savePreferredCity(city: MapCity) {
    preferredCity = city
  },
  readComparison: () => comparison,
  saveComparison(suburbs: SuburbSearchResult[]) {
    comparison = suburbs
  },
}
