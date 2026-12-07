import {
  useSuburbTenure,
  useSuburbLanguage,
  useSuburbBirthCountry,
  useSuburbEducation,
  useSuburbCrime,
} from '../api/suburbs'
import { buildNarrative } from '../lib/narrative'
import { CARD } from '../lib/theme'
import { NARRATIVE_HEIGHT } from './SuburbDetailSkeleton'

// An editorial, data-driven paragraph shown on every suburb card. It reuses the
// exact hooks (and therefore the TanStack cache) that SuburbCard's other
// sections already populate, so it fires no extra network requests. Its job is
// to turn "charts + numbers" into readable prose — the strongest evidence for
// AdSense that these are genuine content pages, not scaled/templated filler
// (adsense-plan §8.5.1).
export default function SuburbNarrative({ salCode }: { salCode: string }) {
  const tenure = useSuburbTenure(salCode)
  const language = useSuburbLanguage(salCode)
  const birthCountry = useSuburbBirthCountry(salCode)
  const education = useSuburbEducation(salCode)
  const crime = useSuburbCrime(salCode)

  if (!tenure.data) return null

  const { paragraphs: [intro], source } = buildNarrative({ tenure: tenure.data })
  const pending = language.isPending || birthCountry.isPending || education.isPending || crime.isPending
  const profile = pending ? null : buildNarrative({
    tenure: tenure.data,
    language: language.data,
    birthCountry: birthCountry.data,
    education: education.data,
    crime: crime.data,
  })

  const extra = profile?.paragraphs.slice(1) ?? []

  return (
    <section className={`${CARD} ${NARRATIVE_HEIGHT} p-6`}>
      <div className="font-mono text-[11px] uppercase tracking-wider text-lemon mb-3">In brief</div>
      <p className="text-sm leading-relaxed text-muted">{intro}</p>
      <p className="mt-4 font-mono text-[11px] text-dim">{source}</p>
      <details className="mt-3 border-t border-white/10">
        <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium text-fg">Community, education and crime</summary>
        {pending ? <p className="pb-2 text-sm text-muted" role="status">Loading more suburb data…</p> : (
          <div className="space-y-3 pb-2 text-sm leading-relaxed text-muted">
            {extra.length ? extra.map((paragraph, i) => <p key={i}>{paragraph}</p>) : <p>Additional data is unavailable for this suburb.</p>}
            {!!crime.data?.periods.length && <p className="font-mono text-[11px] text-dim">Crime data source is listed in the Crime tab.</p>}
          </div>
        )}
      </details>
    </section>
  )
}
