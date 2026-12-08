import { lazy, Suspense, useRef, useState, useEffect, useLayoutEffect } from 'react'
import LoadErrorBoundary from '../components/LoadErrorBoundary'
import { useSearchParams, useNavigate, useNavigationType } from 'react-router-dom'
import { useSuburbTenureBatch, useSuburbLanguage, useSuburbBirthCountry, useSuburbEducation, useSuburbHousingMix, useSuburbCrime, recordSuburbView } from '../api/suburbs'
import PageMeta from '../components/PageMeta'
import ShiftIndexCard from '../components/ShiftIndexCard'
import TenureChart from '../components/TenureChart'
import LanguageChart from '../components/LanguageChart'
import BirthCountryChart from '../components/BirthCountryChart'
import EducationChart from '../components/EducationChart'
import HousingMix from '../components/HousingMix'
import CrimeChart from '../components/CrimeChart'
import DistancePanel from '../components/DistancePanel'
import AmenitiesPanel from '../components/AmenitiesPanel'
import LoadingSkeleton from '../components/LoadingSkeleton'
import BarListSkeleton from '../components/BarListSkeleton'
import SegmentToggle from '../components/SegmentToggle'
import Footer from '../components/Footer'
import { track } from '../lib/analytics'

const CompareExport = lazy(() => import('../components/CompareExport'))

type CommunityTab = 'language' | 'birthcountry'

const GLASS_CARD = 'bg-surface border border-white/[0.07] shadow-xl shadow-black/30 rounded-2xl'

function CollapsibleSection({
  title,
  subtitle,
  defaultOpen = false,
  children,
}: {
  title: string
  subtitle: string
  defaultOpen?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)

  return (
    <div className={GLASS_CARD}>
      <button
        type="button"
        onClick={() => setOpen(prev => !prev)}
        aria-expanded={open}
        className="w-full flex items-center justify-between p-6 text-left"
      >
        <div>
          <h3 className="text-base font-semibold text-white">{title}</h3>
          <p className="text-xs text-white/50 mt-0.5">{subtitle}</p>
        </div>
        <span aria-hidden="true" className={`text-white/40 transition-transform duration-200 ml-4 shrink-0 ${open ? 'rotate-180' : ''}`}>
          ▼
        </span>
      </button>

      {open && (
        <div className="px-6 pb-6">
          {children}
        </div>
      )}
    </div>
  )
}

function EducationSection({ salCode }: { salCode: string }) {
  const { data, isPending } = useSuburbEducation(salCode)

  if (isPending) return (
    <div className={GLASS_CARD + ' p-6'}>
      <BarListSkeleton rows={6} labelWidth="w-36" />
    </div>
  )

  if (!data) return null

  return (
    <CollapsibleSection
      title="Education Level"
      subtitle="Highest qualification · 2011 / 2016 / 2021"
    >
      <EducationChart response={data} />
      <p className="mt-5 text-xs text-white/40">&#9432; {data.dataNote}</p>
    </CollapsibleSection>
  )
}

function HousingMixSection({ salCode }: { salCode: string }) {
  const { data, isPending, isError } = useSuburbHousingMix(salCode)

  if (isError) return null

  if (isPending) return (
    <div className={GLASS_CARD + ' p-6'}>
      <BarListSkeleton rows={3} labelWidth="w-36" />
    </div>
  )

  if (!data) return null

  return (
    <CollapsibleSection
      title="Unit-to-House Ratio"
      subtitle="Attached dwellings vs separate houses · 2021 Census"
    >
      <HousingMix response={data} />
      <p className="mt-5 text-xs leading-5 text-faint">&#9432; {data.dataNote}</p>
    </CollapsibleSection>
  )
}

function CrimeSection({ salCode }: { salCode: string }) {
  const { data, isPending, isError } = useSuburbCrime(salCode)

  // 404 (no crime rows for this suburb) → silently render nothing
  if (isError) return null

  if (isPending) return (
    <div className={GLASS_CARD + ' p-6'}>
      <BarListSkeleton rows={6} labelWidth="w-28" />
    </div>
  )

  if (!data) return null

  return (
    <CollapsibleSection
      title="Crime"
      subtitle={`Recorded incidents · year ending June · ${data.gccsaName}`}
    >
      <CrimeChart response={data} />
      <p className="mt-5 text-xs text-white/40">&#9432; {data.dataNote}</p>
    </CollapsibleSection>
  )
}

function CommunitySection({ salCode }: { salCode: string }) {
  const [tab, setTab] = useState<CommunityTab>('language')
  const lang = useSuburbLanguage(salCode)
  const birth = useSuburbBirthCountry(salCode)

  if (lang.isPending) return (
    <div className={GLASS_CARD + ' p-6'}>
      <BarListSkeleton rows={5} labelWidth="w-24" />
    </div>
  )

  if (!lang.data && !birth.data) return null

  const dataNote = tab === 'language' ? lang.data?.dataNote : birth.data?.dataNote

  return (
    <CollapsibleSection
      title="Community Profile"
      subtitle="Language & origins · 2011 / 2016 / 2021"
    >
      <SegmentToggle
        options={[
          { value: 'language', label: 'Language at Home' },
          { value: 'birthcountry', label: 'Country of Birth' },
        ]}
        value={tab}
        onChange={setTab}
        ariaLabel="Community profile view"
        className="w-fit mb-5"
      />

      {tab === 'language' && lang.data && <LanguageChart response={lang.data} />}
      {tab === 'birthcountry' && birth.data && <BirthCountryChart response={birth.data} />}

      {dataNote && <p className="mt-4 text-xs text-white/40">&#9432; {dataNote}</p>}
    </CollapsibleSection>
  )
}

export default function ComparePage() {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  const salCodes = searchParams.getAll('codes')

  useLayoutEffect(() => {
    if (navigationType !== 'POP') window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  }, [navigationType])

  const { data, isPending, isError } = useSuburbTenureBatch(salCodes)

  const [exportKey, setExportKey] = useState<string>()

  // Names arrive with the batch response; before that fall back to a generic
  // title rather than flashing the salCodes, which mean nothing to a reader.
  const names = data?.map(d => d.salName) ?? []
  const comparesAcrossCities = new Set(data?.map(suburb => suburb.gccsaName)).size > 1
  const shown = names.slice(0, 3).join(' vs ')
  const compareTitle = names.length
    ? `${shown}${names.length > 3 ? ` +${names.length - 3} more` : ''} — compare suburbs | SuburbLens`
    : 'Compare suburbs | SuburbLens'
  const compareDesc = names.length
    ? `Side-by-side ABS Census comparison of ${names.join(', ')} — tenure trends, housing mix, languages, countries of birth, and education.`
    : 'Compare Sydney and Melbourne suburbs side by side using ABS Census data.'

  // Count a comparison once its data resolves — one event per distinct set of
  // suburbs, not per re-render or refetch.
  // This is the page the home-page search actually lands on, so it is also where
  // most suburb views happen — every code in the URL counts as one view for the
  // popular-suburbs list (recordSuburbView dedupes per tab on its own).
  const compareKey = salCodes.join(',')
  const exporting = exportKey === compareKey
  const firedRef = useRef('')
  useEffect(() => {
    if (!data || firedRef.current === compareKey) return
    firedRef.current = compareKey
    track('compare_run', { count: salCodes.length, codes: compareKey })
    salCodes.forEach(recordSuburbView)
  }, [compareKey, data, salCodes])

  if (salCodes.length === 0) {
    return (
      <div className="min-h-screen bg-transparent flex flex-col items-center justify-center px-4">
        <p className="text-white/60 mb-4">No suburbs selected for comparison.</p>
        <button onClick={() => navigate('/')} className="text-white/50 hover:text-white/80 underline text-sm">
          ← Search again
        </button>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-transparent">
      <PageMeta title={compareTitle} description={compareDesc} />
      <div className="max-w-7xl mx-auto px-4 py-10">

        <button
          onClick={() => navigate('/')}
          className="flex items-center gap-1 text-white/50 hover:text-white/80 text-sm transition-colors mb-8"
        >
          ← Search again
        </button>

        <div className="flex items-center justify-between gap-4 mb-8">
          <h1 className="font-display text-3xl font-bold tracking-tight text-fg">Suburb Comparison</h1>
          {data && (
            <button
              onClick={() => {
                track('report_export', { page: 'compare', count: salCodes.length })
                setExportKey(compareKey)
              }}
              disabled={exporting}
              className="shrink-0 inline-flex items-center gap-2 rounded-lg bg-lemon px-4 py-2 text-sm font-semibold text-ink transition-colors hover:brightness-95 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {exporting ? 'Preparing…' : 'Export PDF'}
            </button>
          )}
        </div>

        {isPending && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {salCodes.map(code => (
              <div key={code} className={GLASS_CARD + ' p-6'}>
                <LoadingSkeleton />
              </div>
            ))}
          </div>
        )}

        {isError && (
          <p className="text-red-400">Failed to load comparison data. Please try again.</p>
        )}

        {comparesAcrossCities && (
          <p className="mb-4 text-sm text-muted">
            Compare crime figures within each city. NSW and Victoria record and classify incidents differently.
          </p>
        )}

        {data && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {data.map(suburb => (
              <div key={suburb.salCode} className="space-y-4">
                <div>
                  <h2 className="font-display text-xl font-bold tracking-tight text-fg">{suburb.salName}</h2>
                  <p className="text-muted text-sm">{suburb.stateName} · {suburb.gccsaName}</p>
                </div>

                <ShiftIndexCard
                  residencyShiftIndex={suburb.residencyShiftIndex}
                  trendLabel={suburb.trendLabel}
                />

                <CollapsibleSection
                  title="Tenure Time Machine"
                  subtitle="% of occupied dwellings · 2011 / 2016 / 2021"
                >
                  <TenureChart tenure={suburb.tenure} />
                  <p className="mt-3 text-xs text-white/40">
                    &#9432; Data sourced from ABS SA2: <strong>{suburb.sa2Name}</strong>
                  </p>
                </CollapsibleSection>

                <HousingMixSection salCode={suburb.salCode} />

                <DistancePanel salCode={suburb.salCode} collapsible />

                <AmenitiesPanel salCode={suburb.salCode} collapsible />

                <CommunitySection salCode={suburb.salCode} />

                <EducationSection salCode={suburb.salCode} />

                <CrimeSection salCode={suburb.salCode} />
              </div>
            ))}
          </div>
        )}

        <div className="mt-8 bg-white/10 border border-amber-300/30 rounded-xl p-4 text-sm text-amber-200">
          <strong>Note:</strong> The Residency Shift Index is a SuburbLens custom heuristic based on
          2016&rarr;2021 tenure changes. It does not represent an official ABS metric.
        </div>

        <Footer className="mt-16" />

      </div>

      {data && exporting && (
        <LoadErrorBoundary resetKey={compareKey}>
          <Suspense fallback={null}>
            <CompareExport salCodes={salCodes} tenure={data} onDone={() => setExportKey(undefined)} />
          </Suspense>
        </LoadErrorBoundary>
      )}
    </div>
  )
}
