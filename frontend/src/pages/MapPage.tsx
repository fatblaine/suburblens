import MapExplorer from '../components/MapExplorer'
import PageMeta from '../components/PageMeta'
import { Link } from 'react-router-dom'
import { TYPOGRAPHY } from '../lib/theme'
import { useInitialMapCity } from '../lib/useInitialMapCity'

export default function MapPage() {
  const initialCity = useInitialMapCity('map')
  return (
    <main className="mx-auto max-w-[1440px] px-3 py-4 sm:px-8">
      <PageMeta title="Suburb map — SuburbLens" description="Explore Sydney and Melbourne suburbs by housing shift, amenities and recorded crime." />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h1 className={TYPOGRAPHY.pageTitle}>Explore by suburb.</h1>
        <Link to="/" className="inline-flex min-h-11 items-center text-sm text-muted hover:text-lemon">← Home</Link>
      </div>
      {initialCity === undefined ? (
        <div role="status" className="min-h-[25rem] rounded-2xl border border-white/10 bg-surface p-4 text-sm text-fg">
          Loading the suburb map…
        </div>
      ) : (
        <MapExplorer surface="map" initialCity={initialCity} />
      )}
    </main>
  )
}
