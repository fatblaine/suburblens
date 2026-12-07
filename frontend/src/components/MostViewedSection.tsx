import { usePopularSuburbs, useSuburbTenureBatch } from '../api/suburbs'
import type { SuburbSearchResult } from '../types/api'
import { TYPOGRAPHY } from '../lib/theme'
import PopularSuburbCard from './PopularSuburbCard'

const POPULAR_GRID = 'grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4'
const VISIBLE_SUBURBS = 4

export default function MostViewedSection({ selected, onAdd }: {
  selected: SuburbSearchResult[]
  onAdd: (suburb: SuburbSearchResult) => void
}) {
  const { data: leaderboard, isLoading } = usePopularSuburbs()
  const suburbs = leaderboard?.slice(0, VISIBLE_SUBURBS) ?? []
  const tenure = useSuburbTenureBatch(suburbs.map(suburb => suburb.salCode))
  if (!suburbs.length && !isLoading) return null

  const tenureByCode = new Map(tenure.data?.map(row => [row.salCode, row]))

  return (
    <section aria-labelledby="most-viewed-title" className="pb-4 pt-2 sm:pb-8">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 sm:mb-5">
        <h2 id="most-viewed-title" className={`text-balance text-fg ${TYPOGRAPHY.sectionTitle}`}>What others are looking at this month</h2>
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
