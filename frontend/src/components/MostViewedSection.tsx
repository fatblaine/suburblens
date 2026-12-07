import { useId, useState } from 'react'
import { Link } from 'react-router-dom'
import { usePopularSuburbs, useSuburbTenureBatch } from '../api/suburbs'
import type { SuburbSearchResult } from '../types/api'
import { track } from '../lib/analytics'
import { useSuburbNavigation } from '../lib/suburbNavigation'
import { TYPOGRAPHY } from '../lib/theme'
import { shortSuburbName } from '../lib/trend'
import { BELOW_MD, useMediaQuery } from '../lib/useMediaQuery'
import PopularSuburbCard from './PopularSuburbCard'

const TITLE = 'What others are looking at this month'
const POPULAR_GRID = 'grid grid-cols-2 gap-4 xl:grid-cols-4'
const VISIBLE_SUBURBS = 4

interface MostViewedProps {
  selected: SuburbSearchResult[]
  onAdd: (suburb: SuburbSearchResult) => void
}

export default function MostViewedSection(props: MostViewedProps) {
  return useMediaQuery(BELOW_MD) ? <MobileMostViewed {...props} /> : <MostViewedGrid {...props} />
}

function MostViewedGrid({ selected, onAdd }: MostViewedProps) {
  const { data: leaderboard, isLoading } = usePopularSuburbs()
  const suburbs = leaderboard?.slice(0, VISIBLE_SUBURBS) ?? []
  const tenure = useSuburbTenureBatch(suburbs.map(suburb => suburb.salCode))
  if (!suburbs.length && !isLoading) return null

  const tenureByCode = new Map(tenure.data?.map(row => [row.salCode, row]))

  return (
    <section aria-labelledby="most-viewed-title" className="pb-4 pt-2 sm:pb-8">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 sm:mb-5">
        <h2 id="most-viewed-title" className={`text-balance text-fg ${TYPOGRAPHY.sectionTitle}`}>{TITLE}</h2>
        <span className="text-xs text-muted">Last 30 days</span>
      </div>
      {isLoading ? (
        <div role="status" className={POPULAR_GRID}>
          <span className="sr-only">Loading most viewed suburbs</span>
          {Array.from({ length: VISIBLE_SUBURBS }, (_, index) => (
            <div key={index} className="h-80 animate-pulse rounded-[20px] border border-white/[0.07] bg-surface" />
          ))}
        </div>
      ) : (
        <ol className={POPULAR_GRID}>
          {suburbs.map((suburb, index) => (
            <li key={suburb.salCode} className="row-span-4 grid min-w-0 grid-rows-subgrid">
              <PopularSuburbCard suburb={suburb} rank={index + 1} tenureData={tenureByCode.get(suburb.salCode)}
                tenurePending={tenure.isPending} tenureError={tenure.isError}
                added={selected.some(s => s.salCode === suburb.salCode)} onAdd={() => onAdd(suburb)} />
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

function MobileMostViewed(props: MostViewedProps) {
  const listId = useId()
  const [expanded, setExpanded] = useState(false)
  return (
    <section aria-labelledby="most-viewed-title" className="mt-2 rounded-2xl border border-white/10 bg-surface">
      <h2 id="most-viewed-title">
        <button type="button" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}
          className="flex min-h-12 w-full items-center justify-between gap-3 rounded-2xl px-3 py-2 text-left font-display text-base font-semibold text-fg hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-lemon">
          {TITLE}
          <span aria-hidden="true" className={`shrink-0 text-lg text-muted ${expanded ? 'rotate-180' : ''}`}>⌄</span>
        </button>
      </h2>
      <div id={listId} hidden={!expanded}>
        {expanded && <MobilePopularList {...props} />}
      </div>
    </section>
  )
}

function MobilePopularList({ selected, onAdd }: MostViewedProps) {
  const { data: leaderboard, isLoading, isError, refetch } = usePopularSuburbs()
  const navigation = useSuburbNavigation()
  const suburbs = leaderboard?.slice(0, VISIBLE_SUBURBS) ?? []
  if (isLoading) return <p role="status" className="px-3 pb-3 text-sm text-muted">Loading most viewed suburbs…</p>
  if (!suburbs.length) return isError ? (
    <p className="px-3 text-sm text-muted">Couldn’t load popular suburbs. <button type="button" className="min-h-11 text-lemon underline" onClick={() => void refetch()}>Retry</button></p>
  ) : <p className="px-3 pb-3 text-sm text-muted">No popular suburbs yet.</p>

  return (
    <ol className="divide-y divide-white/10 border-t border-white/10">
      {suburbs.map((suburb, index) => {
        const { salCode, salName, gccsaName, viewCount } = suburb
        const added = selected.some(item => item.salCode === salCode)
        return (
          <li key={salCode} className="flex items-center gap-1 px-2">
            <Link to={`/suburb/${salCode}`} aria-label={`View details for ${salName}`}
              onFocus={() => navigation.detail(salCode)}
              onClick={() => track('top_suburb_click', { sal_code: salCode, rank: index + 1 })}
              className="flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-1 text-fg hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-lemon">
              <span aria-hidden="true" className="shrink-0 font-mono text-xs text-lemon">#{index + 1}</span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold">{shortSuburbName(salName)}</span>
                <span className="block text-xs text-muted tabular-nums">{gccsaName.replace(/^Greater /, '')} · {viewCount.toLocaleString()} {viewCount === 1 ? 'view' : 'views'}</span>
              </span>
            </Link>
            <button type="button" disabled={added} onClick={() => onAdd(suburb)}
              aria-label={added ? `${salName} is in the comparison` : `Add ${salName} to compare`}
              className="min-h-11 shrink-0 rounded-lg border border-white/10 px-2 text-xs font-semibold text-fg hover:border-lemon/50 focus-visible:outline-2 focus-visible:outline-lemon disabled:text-muted disabled:hover:border-white/10">
              {added ? 'Added' : 'Compare'}
            </button>
          </li>
        )
      })}
    </ol>
  )
}
