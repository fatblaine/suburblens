import 'maplibre-gl/dist/maplibre-gl.css'
import { useEffect, useEffectEvent, useLayoutEffect, useId, useRef, useState, useCallback } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import * as maplibregl from 'maplibre-gl'
// maplibre-gl v6 resolves its worker relative to its own module URL, which no
// longer exists once Vite bundles it. Emit the worker as an asset and point at it.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import { useSuburbSearch, heatmapOptions } from '../api/suburbs'
import type { CrimeRateBands } from '../api/suburbs'
import { CRIME_RATE_FORMAT } from '../lib/crimeRate'
import { useQueryClient } from '@tanstack/react-query'
import type { SuburbSearchResult } from '../types/api'
import { MAP_STYLE_URL, NO_DATA, RSI_COLOR_EXPR } from '../lib/mapStyle'
import { TYPOGRAPHY } from '../lib/theme'
import { shortSuburbName } from '../lib/trend'
import { BELOW_MD, useMediaQuery } from '../lib/useMediaQuery'
import { useReducedMotion } from '../lib/useReducedMotion'
import { mapView, type MapCity as City, type MapSurface, type MapMetric as Metric } from '../lib/mapView'

maplibregl.setWorkerUrl(maplibreWorkerUrl)

// Which city a search result belongs to (results span both cities; the map
// only holds one at a time). gccsaName is "Greater Sydney" / "Greater Melbourne".
function cityOf(gccsaName: string): City {
  return gccsaName.includes('Melbourne') ? 'melbourne' : 'sydney'
}

// Minimal shapes for the heatmap GeoJSON. Deliberately local rather than the
// global `GeoJSON` namespace, which isn't in scope under the CI build (`tsc -b`).
interface MapGeometry { type: string; coordinates: unknown }
interface MapFeature { properties: Record<string, unknown> | null; geometry: MapGeometry | null }
interface MapFeatureCollection { features: MapFeature[] }

// Bounding box of a Polygon/MultiPolygon as [[west,south],[east,north]], or
// null if it has no coordinates. Recurses through the nested coordinate arrays.
function bboxOf(geom: MapGeometry | null | undefined): [[number, number], [number, number]] | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const visit = (arr: unknown): void => {
    if (!Array.isArray(arr)) return
    if (typeof arr[0] === 'number') {
      const [x, y] = arr as number[]
      if (x < minX) minX = x; if (y < minY) minY = y
      if (x > maxX) maxX = x; if (y > maxY) maxY = y
      return
    }
    for (const c of arr) visit(c)
  }
  if (!geom) return null
  visit(geom.coordinates)
  if (minX === Infinity) return null
  return [[minX, minY], [maxX, maxY]]
}

// The map can shade by one of several metrics (switched client-side, no refetch).
const METRICS: { id: Metric; label: string; shortLabel?: string }[] = [
  { id: 'rsi', label: 'SuburbLens Index', shortLabel: 'Index' },
  { id: 'amenities', label: 'Amenities' },
  { id: 'crime', label: 'Crime' },
]

// Amenities use their within-city percentile directly for colouring.
const AMENITY_COLOR_EXPR: maplibregl.ExpressionSpecification = [
  'case',
  ['==', ['get', 'amenityPctRank'], null], NO_DATA,
  ['step', ['get', 'amenityPctRank'],
    '#1f3d2b',        // bottom 20% — fewest amenities
    0.2, '#2f6b45',
    0.4, '#3fb97f',
    0.6, '#8fe6b0',
    0.8, '#c6f24e',   // top 20% — most amenities (lemon)
  ],
]

const CRIME_RATE_COLORS = ['#f7dfa3', '#f2c14e', '#f28c52', '#f2685c', '#ad2a54'] as const
const CRIME_COLOR_EXPR: maplibregl.ExpressionSpecification = [
  'match', ['get', 'crimeRateBand'],
  0, CRIME_RATE_COLORS[0],
  1, CRIME_RATE_COLORS[1],
  2, CRIME_RATE_COLORS[2],
  3, CRIME_RATE_COLORS[3],
  4, CRIME_RATE_COLORS[4],
  NO_DATA,
]

const COLOR_EXPR: Record<Metric, maplibregl.ExpressionSpecification> = {
  rsi: RSI_COLOR_EXPR,
  amenities: AMENITY_COLOR_EXPR,
  crime: CRIME_COLOR_EXPR,
}

const CITY_CENTERS: Record<City, { center: [number, number]; zoom: number }> = {
  sydney: { center: [151.09, -33.87], zoom: 10 },
  melbourne: { center: [144.96, -37.81], zoom: 10 },
}

interface PanelSuburb {
  salCode: string
  salName: string
  stateName: string
  residencyShiftIndex: number | null
  amenityPerSqkm: number | null
  amenityPctRank: number | null
  crimeTotalIncidents: number | null
  crimeYearEnding: number | null
  crimeIncidentsPer100k: number | null
  crimeRatePctRank: number | null
  crimeRateYearEnding: number | null
}

// MapLibre serialises GeoJSON feature properties; coerce defensively so we never
// trust a raw `unknown`/string where the API may have sent null (it can arrive as
// the literal string "null" after serialisation).
function num(v: unknown): number | null {
  return v === null || v === undefined || v === '' || v === 'null' ? null : Number(v)
}

function toPanelSuburb(props: Record<string, unknown>): PanelSuburb {
  return {
    salCode: String(props.salCode ?? ''),
    salName: String(props.salName ?? ''),
    stateName: String(props.stateName ?? ''),
    residencyShiftIndex: num(props.residencyShiftIndex),
    amenityPerSqkm: num(props.amenityPerSqkm),
    amenityPctRank: num(props.amenityPctRank),
    crimeTotalIncidents: num(props.crimeTotalIncidents),
    crimeYearEnding: num(props.crimeYearEnding),
    crimeIncidentsPer100k: num(props.crimeIncidentsPer100k),
    crimeRatePctRank: num(props.crimeRatePctRank),
    crimeRateYearEnding: num(props.crimeRateYearEnding),
  }
}

const MAP_LAYERS = ['suburbs-selected', 'suburbs-label', 'suburbs-line', 'suburbs-fill']
const MAP_ACTION = 'min-h-11 rounded-lg px-2 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lemon sm:px-3'
const SECONDARY_ACTION = `${MAP_ACTION} border border-white/10 text-fg hover:border-lemon/40`

interface Selection {
  suburb: PanelSuburb
  anchor: [number, number]
}

export interface MapComparison {
  suburbs: SuburbSearchResult[]
  add: (suburb: SuburbSearchResult) => void
  remove: (salCode: string) => void
  open: () => void
  prefetch: () => void
}

export interface MapFocusRequest {
  suburb: SuburbSearchResult
}

export default function MapExplorer({ surface, comparison, focusRequest }: {
  surface: MapSurface
  comparison?: MapComparison
  focusRequest?: MapFocusRequest
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const reduceMotion = useReducedMotion()
  const mobile = useMediaQuery(BELOW_MD)
  const [initialView] = useState(() => mapView.read(surface))
  const [city, setCity] = useState<City>(initialView?.city ?? 'sydney')
  const [crimeRateBands, setCrimeRateBands] = useState<CrimeRateBands>()
  const [metric, setMetric] = useState<Metric>(initialView?.metric ?? 'rsi')
  const [selection, setSelection] = useState<Selection | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const cityRef = useRef(city)
  const metricRef = useRef(metric)
  const selectedCode = useRef(initialView?.salCode ?? null)
  const mapContainer = useRef<HTMLDivElement>(null)
  const desktopPreview = useRef<HTMLDivElement>(null)
  const mobilePreview = useRef<HTMLDivElement>(null)
  const revealSelection = useRef(false)
  const map = useRef<maplibregl.Map | null>(null)
  const marker = useRef<maplibregl.Marker | null>(null)
  const styleReady = useRef<Promise<boolean> | null>(null)
  const features = useRef<MapFeatureCollection | null>(null)
  const loadedCity = useRef<City | null>(null)
  const loadGeneration = useRef(0)
  const selectionIntent = useRef(0)

  const select = useCallback((props: Record<string, unknown>, anchor: [number, number], reveal = false) => {
    const m = map.current
    const suburb = toPanelSuburb(props)
    if (!m || !suburb.salCode || !m.getLayer('suburbs-selected')) return
    selectedCode.current = suburb.salCode
    m.setFilter('suburbs-selected', ['==', ['get', 'salCode'], suburb.salCode])
    marker.current?.remove()
    const tag = document.createElement('span')
    tag.textContent = shortSuburbName(suburb.salName)
    tag.className = 'pointer-events-none rounded-md border border-ink bg-lemon px-2 py-1 text-xs font-semibold text-ink shadow-lg'
    tag.setAttribute('aria-hidden', 'true')
    marker.current = new maplibregl.Marker({ element: tag, anchor: 'bottom', offset: [0, -6] })
      .setLngLat(anchor).addTo(m)
    revealSelection.current = reveal
    setSelection({ suburb, anchor })
    setPanelOpen(true)
    performance.mark(`map:${surface}:summary-ready`)
  }, [surface])

  const loadSuburbs = useCallback(async (targetCity: City) => {
    const m = map.current
    if (!m) return false
    const generation = ++loadGeneration.current
    const isCurrent = () => generation === loadGeneration.current && m === map.current
    setLoading(true)
    setError(null)
    try {
      const [geojson, ready] = await Promise.all([
        queryClient.fetchQuery(heatmapOptions(targetCity)).then(data => {
          if (isCurrent()) performance.mark(`map:${surface}:geometry-response`)
          return data
        }),
        styleReady.current,
      ])
      if (!isCurrent()) return false
      if (!ready) {
        setError('Could not load the base map.')
        return false
      }
      if (loadedCity.current === targetCity && features.current === geojson && m.getSource('suburbs')) return true
      for (const layer of MAP_LAYERS) if (m.getLayer(layer)) m.removeLayer(layer)
      if (m.getSource('suburbs')) m.removeSource('suburbs')

      m.addSource('suburbs', { type: 'geojson', data: geojson })
      m.addLayer({
        id: 'suburbs-fill', type: 'fill', source: 'suburbs',
        paint: { 'fill-color': COLOR_EXPR[metricRef.current], 'fill-opacity': 0.68 },
      })
      m.addLayer({
        id: 'suburbs-line', type: 'line', source: 'suburbs',
        paint: { 'line-color': 'rgba(255,255,255,0.24)', 'line-width': 0.8 },
      })
      if (m.getStyle().glyphs) {
        m.addLayer({
          id: 'suburbs-label', type: 'symbol', source: 'suburbs', minzoom: 11.5,
          layout: { 'text-field': ['get', 'salName'], 'text-size': 11 },
          paint: { 'text-color': '#eef1f6', 'text-halo-color': '#0d0f14', 'text-halo-width': 1.5 },
        })
      }
      m.addLayer({
        id: 'suburbs-selected', type: 'line', source: 'suburbs',
        filter: ['==', ['get', 'salCode'], selectedCode.current ?? ''],
        paint: { 'line-color': '#c6f24e', 'line-width': 3.5 },
      })
      features.current = geojson
      loadedCity.current = targetCity
      setCrimeRateBands(geojson.crimeRateBands?.[targetCity === 'sydney' ? '1GSYD' : '2GMEL'])
      return true
    } catch (err) {
      if (isCurrent()) {
        if (import.meta.env.DEV) console.error(err)
        setError('Could not load suburb boundaries.')
      }
      return false
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [queryClient, surface])

  useEffect(() => {
    if (!mapContainer.current) return
    const target = cityRef.current
    const view = initialView?.city === target && attempt === 0 ? initialView : CITY_CENTERS[target]
    let m: maplibregl.Map
    try {
      m = new maplibregl.Map({
        container: mapContainer.current, style: MAP_STYLE_URL, center: view.center, zoom: view.zoom,
        scrollZoom: surface === 'map', dragRotate: false, pitchWithRotate: false,
      })
    } catch {
      // MapLibre can fail to initialise when WebGL is unavailable.
      void Promise.resolve().then(() => {
        setLoading(false)
        setError('The interactive map could not start.')
      })
      return
    }
    map.current = m
    m.touchZoomRotate.disableRotation()
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right')
    const canvas = m.getCanvas()
    const wheelListeners = new AbortController()
    const canvasLabel = 'Interactive suburb map. Use the search field to select a suburb by name.'
    canvas.setAttribute('aria-label', surface === 'home' ? `${canvasLabel} Click the map to enable scroll wheel zoom.` : canvasLabel)
    if (surface === 'home') {
      const listenerOptions = { signal: wheelListeners.signal }
      const stopWheelZoom = () => m.scrollZoom.disable()
      canvas.addEventListener('pointerdown', () => m.scrollZoom.enable(), listenerOptions)
      canvas.addEventListener('pointerleave', stopWheelZoom, listenerOptions)
      canvas.addEventListener('blur', stopWheelZoom, listenerOptions)
    }
    let finishStyle!: (ready: boolean) => void
    styleReady.current = new Promise(resolve => { finishStyle = resolve })
    const deadline = window.setTimeout(() => finishStyle(false), 12_000)
    m.once('style.load', () => {
      window.clearTimeout(deadline)
      performance.mark(`map:${surface}:style-ready`)
      finishStyle(true)
    })
    m.once('load', () => performance.mark(`map:${surface}:first-map-load`))
    m.on('sourcedata', event => {
      if (event.sourceId === 'suburbs' && event.isSourceLoaded && loadedCity.current) {
        const name = `map:${surface}:${loadedCity.current}:regions-ready`
        if (!performance.getEntriesByName(name).length) performance.mark(name)
      }
    })
    m.on('mousemove', 'suburbs-fill', () => { m.getCanvas().style.cursor = 'pointer' })
    m.on('mouseleave', 'suburbs-fill', () => { m.getCanvas().style.cursor = '' })
    m.on('click', 'suburbs-fill', event => {
      const feature = event.features?.[0]
      if (!feature?.properties || loadedCity.current !== cityRef.current) return
      selectionIntent.current++
      select(feature.properties, [event.lngLat.lng, event.lngLat.lat], true)
    })
    const intent = selectionIntent.current
    void loadSuburbs(target).then(ok => {
      if (!ok || !initialView?.salCode || !initialView.anchor || attempt > 0
        || intent !== selectionIntent.current || initialView.city !== cityRef.current) return
      const feature = features.current?.features.find(f => String(f.properties?.salCode) === initialView.salCode)
      if (feature?.properties) select(feature.properties, initialView.anchor)
    })
    return () => {
      wheelListeners.abort()
      window.clearTimeout(deadline)
      finishStyle(false)
      marker.current?.remove()
      marker.current = null
      m.remove()
      map.current = null
      features.current = null
      loadedCity.current = null
      styleReady.current = null
    }
  }, [attempt, initialView, loadSuburbs, select, surface])

  useLayoutEffect(() => {
    if (!revealSelection.current) return
    revealSelection.current = false
    const preview = mobilePreview.current
    if (mobile && preview && preview.getBoundingClientRect().bottom > window.innerHeight) {
      preview.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    }
  }, [mobile, selection])

  function clearSelection() {
    selectedCode.current = null
    marker.current?.remove()
    marker.current = null
    if (map.current?.getLayer('suburbs-selected')) {
      map.current.setFilter('suburbs-selected', ['==', ['get', 'salCode'], ''])
    }
    setSelection(null)
    setPanelOpen(false)
  }

  function changeCity(target: City) {
    cityRef.current = target
    loadedCity.current = null
    features.current = null
    setCity(target)
    setCrimeRateBands(undefined)
    clearSelection()
    const m = map.current
    if (!m) return
    for (const layer of MAP_LAYERS) if (m.getLayer(layer)) m.setLayoutProperty(layer, 'visibility', 'none')
    m.easeTo({ ...CITY_CENTERS[target], duration: reduceMotion ? 0 : 300 })
    return loadSuburbs(target)
  }

  async function focusSuburb(result: SuburbSearchResult) {
    const intent = ++selectionIntent.current
    const target = cityOf(result.gccsaName)
    if (target !== cityRef.current) {
      if (!await changeCity(target)) return
    } else if (loadedCity.current !== target && !await loadSuburbs(target)) return
    if (intent !== selectionIntent.current || target !== cityRef.current) return
    const feature = features.current?.features.find(f => String(f.properties?.salCode) === result.salCode)
    const bounds = bboxOf(feature?.geometry)
    if (!bounds || !feature?.properties || !map.current) return
    const anchor: [number, number] = [(bounds[0][0]+bounds[1][0])/2, (bounds[0][1]+bounds[1][1])/2]
    map.current.fitBounds(bounds, { padding: 58, maxZoom: 13, duration: 0 })
    select(feature.properties, anchor, true)
  }

  const focusFromGuide = useEffectEvent(focusSuburb)
  useEffect(() => {
    if (focusRequest) void focusFromGuide(focusRequest.suburb)
  }, [focusRequest])

  function changeMetric(next: Metric) {
    metricRef.current = next
    setMetric(next)
    if (map.current?.getLayer('suburbs-fill')) {
      map.current.setPaintProperty('suburbs-fill', 'fill-color', COLOR_EXPR[next])
    }
  }

  function closePanel() {
    setPanelOpen(false)
    map.current?.getCanvas().focus({ preventScroll: true })
  }

  function viewDetails() {
    const m = map.current
    if (!m || !selection) return
    const center = m.getCenter()
    mapView.save(surface, {
      city, metric, center: [center.lng, center.lat], zoom: m.getZoom(),
      salCode: selection.suburb.salCode, anchor: selection.anchor,
    })
    navigate(`/suburb/${selection.suburb.salCode}`, { state: { mapReturn: surface === 'home' ? '/' : '/map' } })
  }

  const inComparison = !!comparison && comparison.suburbs.some(suburb => suburb.salCode === selection?.suburb.salCode)
  const cityName = city === 'sydney' ? 'Greater Sydney' : 'Greater Melbourne'
  const onCompare = comparison && selection ? () => {
    const { salCode, salName, stateName } = selection.suburb
    if (inComparison) comparison.remove(salCode)
    else comparison.add({ salCode, salName, stateName, gccsaName: cityName })
  } : undefined
  const summary = !mobile && selection && panelOpen
    ? <SuburbSummary key={selection.suburb.salCode} suburb={selection.suburb} metric={metric} cityName={cityName}
        inComparison={inComparison} onClose={closePanel} onViewDetails={viewDetails} onCompare={onCompare} />
    : null
  return (
    <div className="rounded-2xl border border-white/10 bg-surface"
      onKeyDown={event => {
        const inPreview = !mobile && (desktopPreview.current?.contains(event.target as Node) || event.target === map.current?.getCanvas())
        if (event.key === 'Escape' && !event.defaultPrevented && panelOpen && inPreview) closePanel()
      }}>
      <div className="relative z-30 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b border-white/10 p-2 sm:p-3 lg:grid-cols-[minmax(0,1fr)_auto_auto] lg:gap-x-4">
        <MapSearch onSelect={focusSuburb} />
        <select aria-label="Map city" value={city} className="min-h-11 w-[7.5rem] rounded-lg border border-white/10 bg-surface-2 px-2 text-base font-medium text-fg [color-scheme:dark] focus-visible:outline-2 focus-visible:outline-lemon sm:w-auto sm:px-3 sm:text-sm"
          onChange={event => {
            const target = event.target.value as City
            if (target !== cityRef.current) { selectionIntent.current++; void changeCity(target) }
          }}>
          <option value="sydney">Sydney</option>
          <option value="melbourne">Melbourne</option>
        </select>
        <div className="col-span-full grid min-w-0 grid-cols-3 gap-0.5 rounded-lg border border-white/10 bg-ink p-0.5 lg:col-span-1" role="group" aria-label="Map layer">
          {METRICS.map(option => (
            <button type="button" key={option.id} aria-label={option.label} aria-pressed={metric === option.id}
              className={`${MAP_ACTION} whitespace-nowrap ${metric === option.id ? 'bg-lemon/15 text-lemon' : 'text-muted hover:bg-surface-2 hover:text-fg'}`}
              onClick={() => changeMetric(option.id)}>
              {option.shortLabel ? (
                <>
                  <span className="sm:hidden">{option.shortLabel}</span>
                  <span className="hidden sm:inline">{option.label}</span>
                </>
              ) : option.label}
            </button>
          ))}
        </div>
      </div>
      {!mobile && comparison && comparison.suburbs.length > 0 && <ComparisonBar comparison={comparison} />}
      <div className="relative grid min-w-0 md:grid-cols-[minmax(0,1fr)_280px] lg:grid-cols-[minmax(0,1fr)_308px]">
        <div className="relative isolate min-w-0 overflow-hidden bg-[#172b36] md:rounded-bl-2xl [&_.maplibregl-ctrl-group_button]:h-11 [&_.maplibregl-ctrl-group_button]:w-11">
          <div ref={mapContainer} aria-label="Suburb boundaries"
            className={`w-full ${surface === 'home' ? 'h-[clamp(21rem,55svh,34rem)] lg:h-[min(62svh,564px)]' : 'h-[clamp(25rem,72svh,54rem)]'}`} />
          {loading && (
            <div className="pointer-events-none absolute left-2 top-2 rounded-lg border border-white/15 bg-ink px-2.5 py-1.5 text-xs text-fg sm:left-3 sm:top-3">
              Loading {city === 'sydney' ? 'Sydney' : 'Melbourne'}…
            </div>
          )}
          {error && (
            <div role="alert" className="absolute inset-x-3 top-14 z-20 flex flex-wrap items-center gap-2 rounded-lg border border-white/15 bg-surface p-3 text-sm text-fg">
              {error}
              <button type="button" className={SECONDARY_ACTION} onClick={() => {
                setLoading(true); setError(null); selectionIntent.current++; clearSelection(); setAttempt(value => value + 1)
              }}>Retry map</button>
              <Link to="/suburbs" className="inline-flex min-h-11 items-center text-lemon underline">Browse suburbs</Link>
            </div>
          )}
        </div>
        {!mobile && (
          <div ref={desktopPreview} className="relative hidden min-w-0 border-l border-white/10 md:block">
            <div className="absolute inset-4 flex flex-col gap-4 overflow-y-auto">
              {summary ?? (
                <div className="rounded-lg border border-white/10 bg-surface-2 p-3">
                  {selection ? (
                    <button type="button" className={SECONDARY_ACTION} onClick={() => setPanelOpen(true)}>
                      Show {shortSuburbName(selection.suburb.salName)}
                    </button>
                  ) : (
                    <>
                      <p className={`text-fg ${TYPOGRAPHY.cardTitle}`}>Select a suburb</p>
                      <p className="mt-1 text-sm text-muted">Click a region or search by name.</p>
                    </>
                  )}
                </div>
              )}
              <div className="mt-auto"><Legend metric={metric} crimeRateBands={crimeRateBands} loading={loading} /></div>
            </div>
          </div>
        )}
      </div>
      {mobile && comparison && comparison.suburbs.length > 0 && <MobileComparisonBar comparison={comparison} />}
      {mobile && selection && (
        <MobileSuburbSummary key={selection.suburb.salCode} ref={mobilePreview} suburb={selection.suburb}
          metric={metric} cityName={cityName} inComparison={inComparison} onCompare={onCompare} onViewDetails={viewDetails} />
      )}
      <div className="border-t border-white/10 px-3 md:hidden">
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between text-sm font-medium text-muted hover:text-fg [&::-webkit-details-marker]:hidden">
            Map legend <span aria-hidden="true" className="transition-transform group-open:rotate-180 motion-reduce:transition-none">⌄</span>
          </summary>
          <div className="pb-3"><Legend metric={metric} crimeRateBands={crimeRateBands} loading={loading} /></div>
        </details>
      </div>
      <span className="sr-only" role="status">
        {loading ? 'Loading suburb boundaries' : selection ? `${shortSuburbName(selection.suburb.salName)} selected` : ''}
      </span>
    </div>
  )
}

function ComparisonBar({ comparison }: { comparison: MapComparison }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-ink/40 px-2 py-1.5 sm:px-3" aria-label="Suburbs to compare" role="group">
      <span className="mr-1 text-xs font-semibold text-muted">Comparison</span>
      {comparison.suburbs.map(suburb => (
        <button type="button" title="Remove from comparison" key={suburb.salCode}
          aria-label={`Remove ${shortSuburbName(suburb.salName)} from comparison`}
          onClick={() => comparison.remove(suburb.salCode)}
          className="min-h-11 max-w-full truncate rounded-lg border border-white/10 px-2 text-xs text-fg hover:border-lemon/40">
          {shortSuburbName(suburb.salName)} <span aria-hidden="true" className="ml-1 text-muted">×</span>
        </button>
      ))}
      {comparison.suburbs.length > 1 ? (
        <CompareSuburbsButton comparison={comparison} />
      ) : (
        <p className="text-xs text-muted">Add one more suburb.</p>
      )}
    </div>
  )
}

function CompareSuburbsButton({ comparison }: { comparison: MapComparison }) {
  return (
    <button type="button" className={`ml-auto bg-lemon text-ink hover:bg-lemon/85 ${MAP_ACTION}`}
      onFocus={comparison.prefetch} onClick={comparison.open}>Compare {comparison.suburbs.length} suburbs →</button>
  )
}

function MobileComparisonBar({ comparison }: { comparison: MapComparison }) {
  const listId = useId()
  const [showList, setShowList] = useState(false)
  const count = comparison.suburbs.length
  return (
    <div className="border-t border-white/10 bg-ink/40 px-2 py-1.5 sm:px-3" aria-label="Suburbs to compare" role="group">
      <div className="flex items-center justify-between gap-2">
        <button type="button" className={SECONDARY_ACTION} aria-expanded={showList} aria-controls={listId}
          onClick={() => setShowList(value => !value)}>
          {count} selected <span aria-hidden="true" className={`inline-block ${showList ? 'rotate-180' : ''}`}>⌄</span>
        </button>
        {count > 1 ? <CompareSuburbsButton comparison={comparison} /> : <p className="pr-1 text-xs text-muted">Add one more suburb</p>}
      </div>
      <ul id={listId} hidden={!showList} className="mt-1 divide-y divide-white/10">
        {comparison.suburbs.map(suburb => (
          <li key={suburb.salCode} className="flex min-h-11 items-center justify-between gap-2 pl-2 text-sm text-fg">
            <span>{shortSuburbName(suburb.salName)}</span>
            <button type="button" aria-label={`Remove ${shortSuburbName(suburb.salName)} from comparison`}
              onClick={() => comparison.remove(suburb.salCode)} className={`${SECONDARY_ACTION} min-w-11`}>×</button>
          </li>
        ))}
      </ul>
    </div>
  )
}

// ── Subcomponents ───────────────────────────────────────────────────────────

function MapSearch({ onSelect }: { onSelect: (s: SuburbSearchResult) => void }) {
  const id = useId()
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const form = useRef<HTMLFormElement>(null)
  const normalized = query.trim()
  const show = open && normalized.length >= 2
  const ready = normalized === debounced
  const { data: results, isError, isFetching, refetch } = useSuburbSearch(normalized, show && ready)
  const options = results ?? []

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(normalized), 180)
    return () => clearTimeout(timer)
  }, [normalized])

  useEffect(() => {
    function dismiss(event: PointerEvent) {
      if (!form.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [])

  function pick(suburb: SuburbSearchResult) {
    onSelect(suburb)
    setQuery('')
    setOpen(false)
    setActive(-1)
  }

  return (
    <form ref={form} role="search" className="relative min-w-0 flex-1"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
      onSubmit={event => {
        event.preventDefault()
        const choice = options[active] ?? options[0]
        if (show && choice) pick(choice)
      }}>
      <input type="search" role="combobox" aria-label="Find a suburb on the map" aria-autocomplete="list" enterKeyHint="search"
        aria-expanded={show} aria-controls={show ? id : undefined}
        aria-activedescendant={show && options[active] ? `${id}-${active}` : undefined}
        value={query} placeholder="Find a suburb…" autoComplete="off"
        onFocus={() => setOpen(true)}
        onChange={event => { setQuery(event.target.value); setOpen(true); setActive(-1) }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Escape' && show) {
            event.preventDefault(); setOpen(false); setActive(-1)
          }
          if (event.key === 'Enter' && show) {
            event.preventDefault()
            const choice = options[active] ?? options[0]
            if (choice) pick(choice)
            return
          }
          if (normalized.length < 2 || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
          event.preventDefault()
          setOpen(true)
          if (!options.length) return
          const next = event.key === 'ArrowDown' ? (active + 1) % options.length
            : active <= 0 ? options.length - 1 : active - 1
          setActive(next)
          document.getElementById(`${id}-${next}`)?.scrollIntoView?.({ block: 'nearest' })
        }}
        className="min-h-11 w-full min-w-0 rounded-lg border border-white/10 bg-ink px-3 text-base text-fg placeholder:text-muted focus:border-lemon/60 focus:outline-none sm:text-sm" />
      {show && (
        <div className="absolute left-0 top-full z-40 mt-1 w-[min(18rem,calc(100vw-3.5rem))] min-w-full overflow-hidden rounded-lg border border-white/15 bg-surface shadow-xl">
          <div role="listbox" id={id} aria-label="Suburb results" className="max-h-60 overflow-auto">
            {options.map((suburb, index) => (
              <div id={`${id}-${index}`} key={suburb.salCode} role="option" aria-selected={index === active}
                onMouseDown={event => event.preventDefault()} onClick={() => pick(suburb)}
                className={`min-h-11 cursor-pointer border-b border-white/10 px-3 py-2 text-sm text-fg hover:bg-surface-2 ${index === active ? 'bg-surface-3' : ''}`}>
                {shortSuburbName(suburb.salName)} <span className="text-xs text-muted">{suburb.gccsaName}</span>
              </div>
            ))}
          </div>
          {!results && (!ready || isFetching) && <p role="status" className="p-3 text-sm text-muted">Searching…</p>}
          {ready && !isFetching && !isError && results?.length === 0 && <p role="status" className="p-3 text-sm text-muted">No suburbs found.</p>}
          {isError && <p className="px-3 text-sm text-muted">Search failed. <button type="button" className="min-h-11 text-lemon underline" onClick={() => void refetch()}>Retry</button></p>}
        </div>
      )}
    </form>
  )
}

function mapIndicators(suburb: PanelSuburb) {
  const score = suburb.residencyShiftIndex
  const density = suburb.amenityPerSqkm
  const count = suburb.crimeTotalIncidents
  const rate = suburb.crimeIncidentsPer100k
  return [
    {
      id: 'rsi', label: 'SuburbLens Index',
      value: score == null ? null : `${score > 0 ? '+' : ''}${score.toFixed(1)}`,
      rank: null,
      unit: 'SuburbLens Custom', icon: 'M3 10l9-7 9 7M5 9v12h14V9M9 21v-7h6v7',
    },
    {
      id: 'amenities', label: 'Amenities', value: density == null ? null : density.toFixed(1), rank: suburb.amenityPctRank,
      unit: 'POIs per km²', icon: 'M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0ZM12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
    },
    {
      id: 'crime', label: 'Recorded crime',
      value: rate == null ? null : CRIME_RATE_FORMAT.format(rate), rank: suburb.crimeRatePctRank,
      unit: suburb.crimeRateYearEnding ? `Per 100,000 residents · YE ${suburb.crimeRateYearEnding}` : 'Per 100,000 residents',
      detail: count == null ? undefined : `${count.toLocaleString()} incidents${suburb.crimeYearEnding ? ` · YE ${suburb.crimeYearEnding}` : ''}`,
      icon: 'M12 22s7-3 7-9V6l-7-3-7 3v7c0 6 7 9 7 9ZM12 8v4m0 4h.01',
    },
  ]
}

function PercentileMarker({ rank, label, crime }: { rank: number; label: string; crime: boolean }) {
  const percentile = Math.round(rank * 100)
  const description = `${label}, percentile ${percentile}`
  return (
    <span role="img" aria-label={description} title={description} className="mt-1 flex items-center justify-end gap-1.5 font-mono text-xs leading-none text-muted tabular-nums">
      <span aria-hidden="true" className="relative mx-0.5 h-1 w-8 rounded-full bg-linear-to-r from-owned/25 to-owned md:w-10"
        style={crime ? { background: `linear-gradient(to right, ${CRIME_RATE_COLORS.join(', ')})` } : undefined}>
        <span className="absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-fg bg-surface-2"
          style={{ left: `${rank * 100}%` }} />
      </span>
      <span aria-hidden="true">P{percentile}</span>
    </span>
  )
}

interface SuburbSummaryProps {
  suburb: PanelSuburb
  metric: Metric
  cityName: string
  inComparison: boolean
  onCompare?: () => void
  onViewDetails: () => void
}

function SuburbSummary({ suburb, metric, cityName, inComparison, onCompare, onClose, onViewDetails }:
  SuburbSummaryProps & { onClose: () => void }) {
  return (
    <aside aria-label="Selected suburb" className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className={`text-fg ${TYPOGRAPHY.cardTitle}`}>{shortSuburbName(suburb.salName)}</h3>
          <p className="text-xs text-muted">{suburb.stateName}</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Hide suburb preview"
          className="-mt-1 h-11 w-11 shrink-0 rounded-lg text-xl text-muted hover:bg-surface-2 hover:text-fg">
          ×
        </button>
      </div>
      <SuburbMetrics suburb={suburb} metric={metric} cityName={cityName} />
      <div className={`grid gap-2 ${onCompare ? 'grid-cols-2' : ''}`}>
        <button type="button" onClick={onViewDetails}
          className={`${MAP_ACTION} bg-lemon/15 text-lemon hover:bg-lemon/25`}>
          Full profile →
        </button>
        {onCompare && (
          <button type="button" onClick={onCompare} className={SECONDARY_ACTION}>
            {inComparison ? 'Remove from compare' : 'Add to compare'}
          </button>
        )}
      </div>
    </aside>
  )
}

function MobileSuburbSummary({ ref, suburb, metric, cityName, inComparison, onCompare, onViewDetails }:
  SuburbSummaryProps & { ref: React.Ref<HTMLDivElement> }) {
  const detailsId = useId()
  const [expanded, setExpanded] = useState(false)
  const name = shortSuburbName(suburb.salName)
  return (
    <aside aria-label="Selected suburb" className="border-t border-white/10 px-2 py-1.5 sm:px-3">
      <div ref={ref} className="flex items-center justify-between gap-2">
        <button type="button" className={`${MAP_ACTION} flex min-w-0 flex-1 items-center gap-2 text-left text-fg hover:bg-surface-2`}
          aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(value => !value)}>
          <span className="min-w-0">
            <span className="block truncate font-display text-base font-semibold">{name}</span>
            <span className="block text-xs font-normal text-muted">Suburb summary</span>
          </span>
          <span aria-hidden="true" className={`shrink-0 text-muted ${expanded ? 'rotate-180' : ''}`}>⌄</span>
        </button>
        {onCompare ? (
          <button type="button" onClick={onCompare} className={SECONDARY_ACTION}
            aria-label={inComparison ? `Remove ${name} from compare` : `Add ${name} to compare`}>
            {inComparison ? 'Remove' : 'Add to compare'}
          </button>
        ) : (
          <button type="button" onClick={onViewDetails} className={`${MAP_ACTION} bg-lemon/15 text-lemon hover:bg-lemon/25`}>Full profile →</button>
        )}
      </div>
      <div id={detailsId} hidden={!expanded} className="space-y-2 py-2">
        {expanded && <SuburbMetrics suburb={suburb} metric={metric} cityName={cityName} />}
        {onCompare && (
          <button type="button" onClick={onViewDetails} className={`${MAP_ACTION} w-full bg-lemon/15 text-lemon hover:bg-lemon/25`}>Full profile →</button>
        )}
      </div>
    </aside>
  )
}

function SuburbMetrics({ suburb, metric, cityName }: Pick<SuburbSummaryProps, 'suburb' | 'metric' | 'cityName'>) {
  return (
    <dl className="divide-y divide-white/10 rounded-lg border border-white/10 bg-surface-2">
      {mapIndicators(suburb).map(indicator => (
        <div key={indicator.id} className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-2 py-1.5 md:min-h-16 md:px-3">
          <dt className="flex min-w-0 items-center gap-2">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
              className={`size-5 shrink-0 md:size-6 ${indicator.id === metric ? 'text-lemon' : 'text-muted'}`}>
              <path d={indicator.icon} />
            </svg>
            <span className="min-w-0">
              <span className="block text-sm font-semibold leading-tight text-fg">{indicator.label}</span>
              <span className="block text-xs leading-tight text-muted">{indicator.unit}</span>
              {indicator.detail && <span className="block text-xs leading-tight text-muted">{indicator.detail}</span>}
            </span>
          </dt>
          <dd className="text-right">
            <span className={`${TYPOGRAPHY.dataValue} md:text-3xl ${indicator.id === metric ? 'text-lemon' : 'text-fg'}`}>
              {indicator.value ?? <><span aria-hidden="true">—</span><span className="sr-only">No data</span></>}
            </span>
            {indicator.value != null && indicator.rank != null && indicator.rank >= 0 && indicator.rank <= 1 && (
              <PercentileMarker rank={indicator.rank} label={`${indicator.label} in ${cityName}`} crime={indicator.id === 'crime'} />
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}

// Legend swatches match the corresponding map fills.
const LEGEND: Record<Exclude<Metric, 'crime'>, { items: { color: string; label: string }[]; note?: string }> = {
  rsi: {
    items: [
      { color: '#16a34a', label: 'Strong ownership' },
      { color: '#86efac', label: 'Mild ownership' },
      { color: '#6b7280', label: 'Stable' },
      { color: '#f97316', label: 'Mild rental' },
      { color: '#ef4444', label: 'Strong rental' },
      { color: NO_DATA, label: 'No data' },
    ],
    note: 'SuburbLens Index · SuburbLens Custom',
  },
  amenities: {
    items: [
      { color: '#1f3d2b', label: 'Bottom 20%' },
      { color: '#2f6b45', label: '20–40%' },
      { color: '#3fb97f', label: '40–60%' },
      { color: '#8fe6b0', label: '60–80%' },
      { color: '#c6f24e', label: 'Top 20%' },
      { color: NO_DATA, label: 'No data' },
    ],
    note: 'OSM POIs per km², ranked within city',
  },
}

function crimeLegend(bands: CrimeRateBands | undefined, loading: boolean) {
  const noRate = { color: NO_DATA, label: 'Rate unavailable' }
  if (!bands || bands.cutoffs.length !== 4) {
    return { items: loading ? [] : [noRate], note: loading ? 'Loading crime rates…' : 'Recorded incidents per 100,000 residents' }
  }
  const { cutoffs, yearEnding } = bands
  const items = CRIME_RATE_COLORS.flatMap((color, index) => {
    const lower = cutoffs[index - 1]
    const upper = cutoffs[index]
    if (lower === upper) return []
    if (lower == null) return [{ color, label: `≤ ${CRIME_RATE_FORMAT.format(upper)}` }]
    const label = `> ${CRIME_RATE_FORMAT.format(lower)}`
    return [{ color, label: upper == null ? label : `${label} to ${CRIME_RATE_FORMAT.format(upper)}` }]
  })
  return { items: [...items, noRate], note: `Recorded incidents per 100,000 residents · YE June ${yearEnding} · bands for this city` }
}

function Legend({ metric, crimeRateBands, loading }: { metric: Metric; crimeRateBands?: CrimeRateBands; loading: boolean }) {
  const { items, note } = metric === 'crime' ? crimeLegend(crimeRateBands, loading) : LEGEND[metric]

  return (
    <div className="max-w-full rounded-lg border border-white/10 bg-ink px-3 py-2">
      <div className="flex gap-x-4 gap-y-2 flex-wrap">
        {items.map(({ color, label }) => (
          <div key={label} className="flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm opacity-80" style={{ backgroundColor: color }} />
            <span className="text-xs text-muted">{label}</span>
          </div>
        ))}
      </div>
      {note && <p className="mt-2 text-xs text-muted">{note}</p>}
    </div>
  )
}
