import type { CrimeResidentRate } from '../types/api'

export const CRIME_RATE_FORMAT = new Intl.NumberFormat('en-AU', { maximumFractionDigits: 1 })

const rateReasons: Partial<Record<CrimeResidentRate['status'], string>> = {
  below_population_threshold: 'Population < 2,000',
  review_required: 'Population under review',
  missing_population: 'No population estimate',
  population_period_unavailable: 'No estimate for this year',
}

export interface MapCrimeData {
  crimeTotalIncidents: number | null
  crimeYearEnding: number | null
  crimeIncidentsPer100k: number | null
  crimeRateYearEnding: number | null
  crimeRatePctRank: number | null
}

export function mapCrimeSummary(suburb: MapCrimeData, residentRate?: Pick<CrimeResidentRate, 'yearEnding' | 'status'> | null) {
  const { crimeTotalIncidents: count, crimeYearEnding: year, crimeIncidentsPer100k: rate } = suburb
  const period = year ? ` · YE ${year}` : ''
  if (rate != null) {
    return {
      value: CRIME_RATE_FORMAT.format(rate),
      rank: suburb.crimeRatePctRank,
      unit: suburb.crimeRateYearEnding ? `Per 100,000 residents · YE ${suburb.crimeRateYearEnding}` : 'Per 100,000 residents',
      detail: count == null ? undefined : `${count.toLocaleString()} incidents${period}`,
    }
  }
  if (count == null) return { value: null, rank: null, unit: 'No incident data', detail: undefined }

  const reason = residentRate?.yearEnding === year ? rateReasons[residentRate.status] : undefined
  return {
    value: count.toLocaleString('en-AU'),
    rank: null,
    unit: `Total incidents${period}`,
    detail: reason ? `Rate unavailable · ${reason}` : 'Rate unavailable',
  }
}
