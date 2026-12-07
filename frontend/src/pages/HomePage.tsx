import { useSuburbNavigation } from '../lib/suburbNavigation'
import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { mapView } from '../lib/mapView'
import HomeAgentChat from '../components/HomeAgentChat'
import MostViewedSection from '../components/MostViewedSection'
import HomeMap from '../components/HomeMap'
import type { MapFocusRequest } from '../components/MapExplorer'
import AuthBadge from '../components/AuthBadge'
import PageMeta from '../components/PageMeta'
import Footer from '../components/Footer'
import type { SuburbSearchResult } from '../types/api'
import { track } from '../lib/analytics'
import { isNativeApp } from '../lib/platform'
import { TYPOGRAPHY } from '../lib/theme'
import { useNearViewport } from '../lib/useNearViewport'

const CHROME_STORE_URL =
  'https://chromewebstore.google.com/detail/suburblens/ipibeapbfhilcffdbaeihcholjjdchej'

const HOME_COLUMN = 'mx-auto max-w-[1344px] px-4 sm:px-8'

const NAV_LINKS = [
  { to: '/map', label: 'Map' },
  { to: '/suburbs', label: 'All suburbs' },
  { to: '/methodology', label: 'Methodology' },
  { to: '/about', label: 'About' },
]

export default function HomePage() {
  const [selected, setSelected] = useState<SuburbSearchResult[]>(mapView.readComparison)
  const [mapFocus, setMapFocus] = useState<MapFocusRequest>()
  const navigate = useNavigate()
  const navigation = useSuburbNavigation()
  const [browseRef, browseVisible] = useNearViewport<HTMLDivElement>('160px')

  function handleAdd(suburb: SuburbSearchResult) {
    setSelected(prev =>
      prev.some(s => s.salCode === suburb.salCode) ? prev : [...prev, suburb]
    )
  }

  function handleRemove(salCode: string) {
    setSelected(prev => prev.filter(s => s.salCode !== salCode))
  }

  function handleCompare() {
    const params = new URLSearchParams()
    selected.forEach(s => params.append('codes', s.salCode))
    navigate(`/compare?${params}`)
  }

  useEffect(() => { mapView.saveComparison(selected) }, [selected])

  function addFromGuide(suburb: SuburbSearchResult) {
    handleAdd(suburb)
    setMapFocus({ suburb })
    document.getElementById('map-title')?.scrollIntoView?.({ block: 'start' })
  }

  return (
    <main className="min-h-screen bg-ink">
      <PageMeta
        title="SuburbLens: see what a Sydney or Melbourne suburb is actually like"
        description="Compare suburbs using ABS Census data: who owns, who rents, and how that has shifted since 2011, plus community languages, countries of birth, and education levels."
      />

      <header className="border-b border-white/[0.06]">
        <div className={`${HOME_COLUMN} flex items-center gap-4 py-4 lg:gap-6`}>
          <Link to="/" className={`flex items-center gap-2.5 text-fg ${TYPOGRAPHY.cardTitle}`}>
            <img src="/logo.svg" alt="" className="w-7 h-7" />
            SuburbLens
          </Link>
          <nav aria-label="Primary" className="hidden md:flex items-center gap-1">
            {NAV_LINKS.map(l => (
              <Link
                key={l.to}
                to={l.to}
                className="px-2 lg:px-3 py-2.5 rounded-lg text-sm font-medium text-muted whitespace-nowrap transition-colors hover:text-fg"
              >
                {l.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2 min-w-0">
            {/* Desktop-class browsers only (sm and up): mobile Chrome can't
                install extensions, and the iOS app must not link out to one. */}
            {!isNativeApp && (
              <a
                href={CHROME_STORE_URL}
                target="_blank"
                rel="noopener noreferrer"
                title="Check any suburb while you browse listings"
                onClick={() => track('extension_click', { placement: 'home_header' })}
                className="hidden sm:inline-flex shrink-0 items-center gap-2 rounded-lg border border-white/15 px-3.5 py-2.5 text-sm font-medium text-fg transition-colors hover:border-lemon/60 hover:text-lemon"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z" />
                </svg>
                <span className="hidden lg:inline">Chrome extension</span>
                <span className="lg:hidden">Extension</span>
              </a>
            )}
            <AuthBadge inline />
          </div>
        </div>
      </header>

      <div className={HOME_COLUMN}>
        <section aria-labelledby="map-title" className="pb-5 pt-4 sm:pb-8 sm:pt-7">
          <div className="mb-3 sm:mb-5">
            <h1 id="map-title" className={`text-balance text-fg ${TYPOGRAPHY.pageTitle}`}>
              Know the suburb before you decide.
            </h1>
            <p className="mt-1 hidden text-base text-muted sm:block">Explore Sydney and Melbourne by housing shift, amenities and recorded crime.</p>
          </div>
          <HomeMap focusRequest={mapFocus} comparison={{
            suburbs: selected,
            add: handleAdd,
            remove: handleRemove,
            open: handleCompare,
            prefetch: () => navigation.compare(selected.map(suburb => suburb.salCode)),
          }} />
        </section>

        <div ref={browseRef} className="min-h-12">
          {browseVisible && <MostViewedSection selected={selected} onAdd={addFromGuide} />}
        </div>

        <section aria-labelledby="ask-title" className="reveal pt-6 pb-8 sm:pt-8 sm:pb-12">
          <div className="rounded-3xl bg-surface border border-white/[0.07] p-4 sm:p-10">
            <h2 id="ask-title" className={`mb-5 px-1 text-fg sm:mb-6 sm:px-0 ${TYPOGRAPHY.sectionTitle}`}>
              Ask in your own words.
            </h2>
            <HomeAgentChat />
          </div>
        </section>

        <Footer className="pb-8 sm:pb-12" />
      </div>
    </main>
  )
}
