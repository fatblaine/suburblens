import {
  LineChart, Line, XAxis, YAxis, Tooltip,
  ResponsiveContainer, CartesianGrid,
} from 'recharts'
import type { CrimeResidentRate, CrimeResponse } from '../types/api'
import ExternalLink from './ExternalLink'
import { CRIME_RATE_FORMAT } from '../lib/crimeRate'
import { COLORS, TOOLTIP_STYLE } from '../lib/theme'

const CATEGORY_LABEL: Record<string, string> = {
  assault:         'Assault',
  break_enter:     'Break & enter',
  theft:           'Theft',
  robbery:         'Robbery',
  property_damage: 'Property damage',
  other:           'Other',
}

// Warning-tone ramp (dark → light), most-serious first.
const CATEGORY_COLOR: Record<string, string> = {
  assault:         '#f2685c',
  break_enter:     '#f2865c',
  theft:           '#f29e54',
  robbery:         '#f2b04e',
  property_damage: '#f2c14e',
  other:           '#7d8290',
}

const RATE_STATUS: Partial<Record<CrimeResidentRate['status'], string>> = {
  below_population_threshold: 'Rates are withheld for suburbs with fewer than 2,000 residents.',
  review_required: 'The population estimate for this suburb is under review.',
  missing_population: 'A resident population estimate is unavailable for this suburb.',
  population_period_unavailable: 'A population estimate has not been selected for this reporting period.',
}

const POPULATION_DATE_FORMAT = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
})

export default function CrimeChart({ response }: { response: CrimeResponse }) {
  const periods = response.periods
  if (periods.length === 0) return null

  const latest = periods[periods.length - 1]
  const rate = response.residentRate?.yearEnding === latest.yearEnding ? response.residentRate : null
  const value = rate?.status === 'available' ? rate.incidentsPer100k : null
  const unavailableReason = (rate && RATE_STATUS[rate.status]) ?? 'A population-adjusted rate is unavailable.'
  const populationDate = rate?.populationDate && POPULATION_DATE_FORMAT.format(new Date(rate.populationDate))
  const benchmark = response.residentRateBenchmark
  const prev = periods.length > 1 ? periods[periods.length - 2] : null
  const trend = periods.map(p => ({ year: String(p.yearEnding), total: p.total }))
  const maxCat = Math.max(...latest.categories.map(c => c.incidents), 1)

  const delta = prev ? latest.total - prev.total : null
  const deltaPct = prev && prev.total > 0 ? (delta! / prev.total) * 100 : null

  return (
    <div className="space-y-6">
      <div className="space-y-3 rounded-lg border border-white/[0.07] bg-surface-2 p-4">
        <div className="space-y-1">
          <p className="text-sm font-medium text-fg">Recorded incidents per 100,000 residents</p>
          <p className="text-xs text-muted">Year ending 30 June {latest.yearEnding}</p>
          {value != null ? (
            <p className="font-display text-3xl text-fg tabular-nums">{CRIME_RATE_FORMAT.format(value)}</p>
          ) : (
            <p className="text-sm text-muted">{unavailableReason}</p>
          )}
        </div>
        {value != null && benchmark && (
          <p className="text-sm text-muted">
            <span className="font-display font-medium text-lemon">
              Percentile {Math.round(benchmark.percentileRank * 100)}
            </span>{' '}
            among {benchmark.cohortCount.toLocaleString()} {response.gccsaName} suburbs with a rate.
            Higher percentiles indicate higher recorded incident rates.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="text-sm text-muted">
            <span className="font-medium text-fg tabular-nums">{latest.total.toLocaleString()}</span> incidents recorded
          </p>
          {delta != null && (
            <span
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-xs"
              style={{
                color: delta > 0 ? COLORS.rented : COLORS.owned,
                background: (delta > 0 ? COLORS.rented : COLORS.owned) + '22',
              }}
            >
              {delta > 0 ? '▲' : '▼'} {Math.abs(delta).toLocaleString()}
              {deltaPct != null && ` (${Math.abs(deltaPct).toFixed(0)}%)`} vs {prev!.yearEnding}
            </span>
          )}
        </div>
        {populationDate && rate?.populationSource && (
          <p className="text-xs leading-5 text-muted">
            Population estimate for {populationDate} ·{' '}
            {rate.populationSourceUrl ? (
              <ExternalLink href={rate.populationSourceUrl} className="underline underline-offset-2 hover:text-lemon">
                {rate.populationSource}
              </ExternalLink>
            ) : rate.populationSource}
          </p>
        )}
      </div>

      <div>
        <p className="font-mono text-xs uppercase tracking-wider text-faint mb-2">Recorded incidents by year</p>
        <ResponsiveContainer width="100%" height={180}>
          <LineChart data={trend} margin={{ top: 8, right: 8, left: -12, bottom: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.08)" vertical={false} />
            <XAxis dataKey="year" tick={{ fontSize: 12, fill: 'rgba(255,255,255,0.4)' }}
                   axisLine={false} tickLine={false} />
            <YAxis tick={{ fontSize: 11, fill: 'rgba(255,255,255,0.4)' }}
                   axisLine={false} tickLine={false}
                   tickFormatter={v => v.toLocaleString()} width={48} />
            <Tooltip
              formatter={(value) => [Number(value).toLocaleString(), 'Incidents']}
              contentStyle={TOOLTIP_STYLE}
            />
            <Line type="monotone" dataKey="total" stroke={COLORS.rented}
                  strokeWidth={3} dot={{ r: 4, fill: COLORS.rented, strokeWidth: 0 }}
                  activeDot={{ r: 7, strokeWidth: 0 }} />
          </LineChart>
        </ResponsiveContainer>
      </div>

      {/* Latest-year breakdown by category */}
      <div>
        <p className="font-mono text-xs uppercase tracking-wider text-faint mb-3">
          By offence type · {latest.yearEnding}
        </p>
        <div className="space-y-2">
          {latest.categories.map(c => (
            <div key={c.category} className="flex items-center gap-3">
              <span className="w-28 shrink-0 text-sm text-muted">
                {CATEGORY_LABEL[c.category] ?? c.category}
              </span>
              <div className="flex-1 h-4 bg-surface-2 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full transition-all"
                  style={{
                    width: `${(c.incidents / maxCat) * 100}%`,
                    background: CATEGORY_COLOR[c.category] ?? '#7d8290',
                  }}
                />
              </div>
              <span className="w-12 text-right font-mono text-sm text-fg">
                {c.incidents.toLocaleString()}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
