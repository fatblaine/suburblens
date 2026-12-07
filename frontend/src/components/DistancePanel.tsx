import { useState } from 'react'
import { useSuburbDistances } from '../api/suburbs'
import { CARD } from '../lib/theme'
import type { PoiDistance } from '../types/api'

const PREVIEW_ROWS = 3
const ROW = 'flex min-h-14 items-center justify-between gap-3 border-t border-white/[0.06] py-2 first:border-t-0'

// Straight-line distance to key POIs (universities + CBD) for one suburb.
// Shown on both the detail page (inside SuburbCard) and the compare page.

function formatDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`
}

function PoiRow({ poi }: { poi: PoiDistance }) {
  const isCbd = poi.category === 'cbd'
  return (
    <li className={ROW}>
      <div className="min-w-0">
        <span className="block text-sm text-fg font-sans truncate" title={poi.name}>
          {poi.shortName || poi.name}
        </span>
        <span
          className={`block font-mono text-[10px] uppercase tracking-wider ${isCbd ? 'text-lemon' : 'text-dim'}`}
        >
          {isCbd ? 'City centre' : 'University'}
        </span>
      </div>
      <span className="font-mono text-sm text-muted shrink-0 tabular-nums">
        {formatDistance(poi.distanceMeters)}
      </span>
    </li>
  )
}

export default function DistancePanel({
  salCode,
  collapsible = false,
  defaultOpen = false,
}: {
  salCode: string
  /** Compare page folds this away by default so the column stays scannable. */
  collapsible?: boolean
  defaultOpen?: boolean
}) {
  const { data, isPending } = useSuburbDistances(salCode)
  const [open, setOpen] = useState(defaultOpen)
  const shown = !collapsible || open
  const distances = data?.distances ?? []
  const preview = collapsible ? distances : distances.slice(0, PREVIEW_ROWS)
  const remaining = collapsible ? [] : distances.slice(PREVIEW_ROWS)

  if (collapsible && !isPending && !distances.length) return null

  const header = (
    <>
      <p className="font-mono text-[11px] uppercase tracking-widest text-lemon">Getting Around</p>
      <h3 className="font-display text-lg font-semibold text-fg mt-1">Distances</h3>
    </>
  )

  return (
    <div className={CARD + ' p-6'} aria-busy={isPending}>
      {collapsible ? (
        <button
          type="button"
          onClick={() => setOpen(prev => !prev)}
          aria-expanded={open}
          className="w-full flex items-start justify-between gap-3 text-left"
        >
          <div>{header}</div>
          <span
            aria-hidden="true"
            className={`shrink-0 text-white/40 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
          >
            ▼
          </span>
        </button>
      ) : (
        header
      )}

      {shown && (
        <>
          <div className={`mt-4 ${collapsible ? '' : 'min-h-42'}`}>
            {isPending ? (
              <ul aria-hidden="true" className="animate-pulse motion-reduce:animate-none">
                {Array.from({ length: PREVIEW_ROWS }, (_, index) => (
                  <li key={index} className={ROW}>
                    <span className="h-4 w-28 rounded bg-surface-3" />
                    <span className="h-4 w-12 rounded bg-surface-3" />
                  </li>
                ))}
              </ul>
            ) : preview.length ? (
              <ul>{preview.map(poi => <PoiRow key={poi.code} poi={poi} />)}</ul>
            ) : <p className="text-sm text-muted">Distance data is unavailable for this suburb.</p>}
          </div>

          {!collapsible && (
            <div className="mt-2 min-h-8">
              {remaining.length > 0 && (
                <details>
                  <summary className="min-h-8 cursor-pointer py-1.5 text-sm font-medium text-fg">Show all {distances.length} locations</summary>
                  <ul>{remaining.map(poi => <PoiRow key={poi.code} poi={poi} />)}</ul>
                </details>
              )}
            </div>
          )}

          <p className="mt-4 text-xs text-faint">Straight-line distance, not travel time.</p>
        </>
      )}
    </div>
  )
}
