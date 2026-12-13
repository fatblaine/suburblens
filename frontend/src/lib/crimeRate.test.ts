import { expect, it } from 'vitest'
import { mapCrimeSummary } from './crimeRate'

const suburb = {
  crimeTotalIncidents: 118, crimeYearEnding: 2026,
  crimeIncidentsPer100k: null, crimeRateYearEnding: null, crimeRatePctRank: 0.5,
}

it('shows the count without a percentile when the rate is withheld', () => {
  expect(mapCrimeSummary(suburb, { yearEnding: 2026, status: 'below_population_threshold' })).toEqual({
    value: '118', rank: null, unit: 'Total incidents · YE 2026', detail: 'Rate unavailable · Population < 2,000',
  })
})

it('does not infer a reason from missing or outdated data', () => {
  expect(mapCrimeSummary(suburb).detail).toBe('Rate unavailable')
  expect(mapCrimeSummary(suburb, { yearEnding: 2025, status: 'review_required' }).detail).toBe('Rate unavailable')
})

it('distinguishes zero incidents from missing data', () => {
  expect(mapCrimeSummary({ ...suburb, crimeTotalIncidents: 0 }).value).toBe('0')
  expect(mapCrimeSummary({ ...suburb, crimeTotalIncidents: null }).value).toBeNull()
})

it('keeps a reported zero rate and its percentile', () => {
  expect(mapCrimeSummary({ ...suburb, crimeIncidentsPer100k: 0, crimeRateYearEnding: 2025 })).toEqual({
    value: '0', rank: 0.5, unit: 'Per 100,000 residents · YE 2025', detail: '118 incidents · YE 2026',
  })
})
