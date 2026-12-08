import { Link } from 'react-router-dom'
import { useSuburbDistances, useSuburbEducation, useSuburbLanguage, useSuburbTenure, type PopularSuburb } from '../api/suburbs'
import { track } from '../lib/analytics'
import { TYPOGRAPHY } from '../lib/theme'
import { useNearViewport } from '../lib/useNearViewport'
import { useSuburbNavigation } from '../lib/suburbNavigation'
import { shortSuburbName, stateAndPostcode, trendTag } from '../lib/trend'
import type { TenureResponse } from '../types/api'

const YEARS = [
  { key: 'y2011', label: '2011' },
  { key: 'y2016', label: '2016' },
  { key: 'y2021', label: '2021' },
] as const

const TENURE_TYPES = [
  { key: 'outright', label: 'Owned', color: 'bg-owned' },
  { key: 'mortgage', label: 'Mortgage', color: 'bg-mortgage' },
  { key: 'rent', label: 'Rented', color: 'bg-rented' },
] as const

const km = (meters: number) => `${(meters / 1000).toFixed(1)} km`
const pct = (value: number | null | undefined) => value == null ? undefined : `${value.toFixed(1)}%`

function Stat({ label, value, pending, failed }: {
  label: string
  value?: string
  pending: boolean
  failed: boolean
}) {
  return (
    <div className="flex min-w-0 flex-col justify-between bg-surface-2 p-3">
      <dt className="text-xs font-medium leading-tight text-muted">{label}</dt>
      <dd className={`mt-1.5 wrap-break-word text-fg ${TYPOGRAPHY.dataValue}`} aria-busy={pending}>
        {pending ? <span className="inline-block h-5 w-14 animate-pulse rounded bg-surface-3" /> : (
          value ?? <span className="font-sans text-sm font-normal text-muted">{failed ? 'Unavailable' : 'No data'}</span>
        )}
      </dd>
    </div>
  )
}

export default function PopularSuburbCard({ suburb, rank, tenureData, tenurePending, tenureError, added, onAdd }: {
  suburb: PopularSuburb
  rank: number
  tenureData?: TenureResponse
  tenurePending: boolean
  tenureError: boolean
  added: boolean
  onAdd: () => void
}) {
  const { salCode, salName, viewCount } = suburb
  const [cardRef, detailsVisible] = useNearViewport<HTMLElement>('120px')
  const navigation = useSuburbNavigation()
  const fallback = useSuburbTenure(salCode, detailsVisible && tenureError && !tenureData)
  const tenure = tenureData ?? fallback.data
  const housingPending = !tenure && (tenurePending || (tenureError && fallback.isPending))
  const housingFailed = !tenure && tenureError && fallback.isError
  const detailCode = detailsVisible ? salCode : undefined
  const language = useSuburbLanguage(detailCode)
  const education = useSuburbEducation(detailCode)
  const distances = useSuburbDistances(detailCode)

  const housing = tenure?.tenure
  const trend = tenure?.trendLabel
  const tag = trendTag(trend)
  const rentNow = housing?.rent.y2021
  const rentThen = housing?.rent.y2011
  const rentDelta = rentNow != null && rentThen != null ? rentNow - rentThen : null
  const topLanguage = language.data?.y2021?.languages.find(item => item.language !== 'English only' && item.language !== 'Other')
  const cityMedian = education.data?.benchmark?.medianPct
  const places = distances.data?.distances ?? []
  const cbd = places.find(place => place.category === 'cbd')
  const nearestUni = places.filter(place => place.category === 'university')
    .sort((a, b) => a.distanceMeters - b.distanceMeters)[0]
  const extraStats = [
    { label: 'Renting change since 2011', value: rentDelta != null ? `${rentDelta >= 0 ? '+' : ''}${rentDelta.toFixed(1)} pts` : undefined },
    { label: 'Language share', value: pct(topLanguage?.pct) },
    { label: `${suburb.gccsaName.replace(/^Greater /, '')} education median`, value: pct(cityMedian) },
    { label: 'Nearest university', value: nearestUni?.shortName ?? nearestUni?.name },
    { label: cbd?.shortName ?? cbd?.name ?? 'CBD', value: cbd ? km(cbd.distanceMeters) : undefined },
  ].filter(stat => stat.value != null)
  const failed = [
    { label: 'housing data', failed: housingFailed, retry: fallback.refetch },
    { label: 'language data', failed: language.isError && !language.data, retry: language.refetch },
    { label: 'education data', failed: education.isError && !education.data, retry: education.refetch },
    { label: 'distances', failed: distances.isError && !distances.data, retry: distances.refetch },
  ].filter(item => item.failed)
  const titleId = `popular-suburb-${salCode}`

  return (
    <article ref={cardRef} aria-labelledby={titleId} className="row-span-4 grid min-w-0 grid-cols-1 grid-rows-subgrid rounded-[20px] border border-white/[0.07] bg-surface p-4 text-fg">
      <header>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
          <span className={`rounded-md px-2 py-0.5 ${rank === 1 ? 'bg-lemon/15 text-lemon' : 'bg-surface-3 text-muted'}`}>#{rank}</span>
          <span className="font-semibold text-fg tabular-nums">{viewCount.toLocaleString()} {viewCount === 1 ? 'view' : 'views'}</span>
        </div>
        <h3 id={titleId} className={`wrap-break-word ${TYPOGRAPHY.cardTitle}`} title={salName}>{shortSuburbName(salName)}</h3>
        <p className="mt-1 text-sm text-muted">
          {stateAndPostcode(suburb.stateName, tenure?.postcode)}
        </p>
      </header>

      <dl className="grid min-w-0 auto-rows-fr grid-cols-2 gap-px overflow-hidden rounded-xl border border-white/10 bg-white/10">
        <Stat label="Renting (2021)" value={pct(rentNow)} pending={housingPending} failed={housingFailed} />
        <Stat label="Top non-English language" value={topLanguage?.language} pending={language.isPending} failed={language.isError} />
        <Stat label="Uni educated" value={pct(education.data?.y2021?.universityPct)} pending={education.isPending} failed={education.isError} />
        <Stat label="Nearest uni" value={nearestUni ? km(nearestUni.distanceMeters) : undefined} pending={distances.isPending} failed={distances.isError} />
      </dl>

      <details className="group min-w-0 self-start border-b border-white/10">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-sm text-sm font-medium text-muted hover:text-fg [&::-webkit-details-marker]:hidden">
          More data <span className="text-lemon transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true">⌄</span>
        </summary>
        <div className="grid gap-4 pb-4">
          {extraStats.length > 0 && (
            <dl className="grid gap-2 text-xs">
              {extraStats.map(stat => (
                <div key={stat.label} className="flex items-baseline justify-between gap-2">
                  <dt className="text-muted">{stat.label}</dt>
                  <dd className="min-w-0 wrap-break-word text-right font-semibold tabular-nums">{stat.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {(nearestUni || cbd) && <p className="text-xs text-muted">Straight-line distances</p>}
          <div>
            <h4 className="mb-3 text-xs font-semibold text-fg">Tenure, 2011–2021</h4>
            <div className="flex flex-col gap-2.5">
              {YEARS.map(({ key, label }) => {
                const latest = key === 'y2021'
                return (
                  <div key={key} className={`flex items-center gap-3 font-mono text-xs ${latest ? 'font-semibold text-lemon' : 'text-muted'}`}>
                    <span className="w-9 shrink-0">{label}</span>
                    {housing ? (
                      <div className={`flex h-2.5 flex-1 overflow-hidden rounded-sm bg-track ${latest ? 'ring-1 ring-lemon ring-offset-2 ring-offset-surface' : ''}`}
                        role="img" aria-label={`${label}: ${TENURE_TYPES.map(type => `${type.label} ${pct(housing[type.key][key]) ?? 'unavailable'}`).join(', ')}`}>
                        {TENURE_TYPES.map(type => <div key={type.key} className={type.color} style={{ width: `${housing[type.key][key] ?? 0}%` }} />)}
                      </div>
                    ) : <div aria-hidden="true" className={`h-2.5 flex-1 rounded-sm bg-track ${housingPending ? 'animate-pulse' : ''}`} />}
                  </div>
                )
              })}
            </div>
            <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
              {TENURE_TYPES.map(type => (
                <span key={type.key} className="flex items-center gap-1.5"><span aria-hidden="true" className={`size-2 rounded-full ${type.color}`} />{type.label}</span>
              ))}
            </div>
          </div>
          {trend && <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className={`rounded-full px-2.5 py-1 ${tag.className}`}>{tag.label}</span>
            <span className="text-muted">SuburbLens Index · SuburbLens Custom</span>
          </div>}
          {failed.length > 0 && (
            <div className="flex flex-wrap gap-x-4 text-sm text-muted" role="status">
              {failed.map(({ label, retry }) => (
                <button key={label} type="button" className="min-h-11 text-lemon underline" onClick={() => void retry()}>Retry {label}</button>
              ))}
            </div>
          )}
        </div>
      </details>

      <div className="grid grid-cols-2 items-stretch gap-2">
        <button type="button" onClick={onAdd} disabled={added} aria-pressed={added}
          aria-label={added ? `${salName} is in the comparison` : `Add ${salName} to compare`}
          className="min-h-11 rounded-lg border border-white/10 px-2 text-sm text-fg hover:border-lemon/50 disabled:text-muted disabled:hover:border-white/10">
          {added ? 'Added' : 'Compare'}
        </button>
        <Link to={`/suburb/${salCode}`} aria-label={`View details for ${salName}`}
          onFocus={() => navigation.detail(salCode)}
          onPointerEnter={event => { if (event.pointerType === 'mouse') navigation.detail(salCode, 120) }}
          onPointerLeave={navigation.cancelHover}
          onClick={() => track('top_suburb_click', { sal_code: salCode, rank })}
          className="inline-flex min-h-11 items-center justify-center rounded-lg bg-lemon/10 px-2 text-center text-sm font-semibold text-lemon hover:bg-lemon/20">Details →</Link>
      </div>
    </article>
  )
}
