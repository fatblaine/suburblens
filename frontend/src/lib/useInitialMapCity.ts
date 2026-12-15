import { useState } from 'react'
import { useDefaultMapCity } from '../api/suburbs'
import { cityOf, mapView, type MapCity, type MapSurface } from './mapView'

export function useInitialMapCity(surface: MapSurface, focusGccsaName?: string): MapCity | undefined {
  const [initialCity, setInitialCity] = useState<MapCity>()
  const explicitCity = focusGccsaName
    ? cityOf(focusGccsaName)
    : mapView.read(surface)?.city ?? mapView.readPreferredCity()
  const { data: detectedCity } = useDefaultMapCity(initialCity === undefined && explicitCity === undefined)
  const resolvedCity = initialCity ?? explicitCity ?? detectedCity

  // Once the map mounts, its own state owns later city changes.
  if (initialCity === undefined && resolvedCity !== undefined) setInitialCity(resolvedCity)

  return resolvedCity
}
