import MapExplorer from '../components/MapExplorer'
import PageMeta from '../components/PageMeta'
import { Link } from 'react-router-dom'
import { TYPOGRAPHY } from '../lib/theme'

export default function MapPage() {
  return (
    <main className="mx-auto max-w-[1440px] px-3 py-4 sm:px-8">
      <PageMeta title="Suburb map — SuburbLens" description="Explore Sydney and Melbourne suburbs by housing shift, amenities and recorded crime." />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h1 className={TYPOGRAPHY.pageTitle}>Explore by suburb.</h1>
        <Link to="/" className="inline-flex min-h-11 items-center text-sm text-muted hover:text-lemon">← Home</Link>
      </div>
      <MapExplorer surface="map" />
    </main>
  )
}
