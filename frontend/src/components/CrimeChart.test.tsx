import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { CrimeResponse } from '../types/api'
import CrimeChart from './CrimeChart'

const response: CrimeResponse = {
  salCode: '10001',
  salName: 'Example',
  gccsaName: 'Greater Sydney',
  stateName: 'New South Wales',
  periods: [{ yearEnding: 2026, total: 200, categories: [{ category: 'theft', incidents: 150 }] }],
  benchmark: { total: 200, percentileRank: 0.9, cohortCount: 300, cohortMax: 500, medianTotal: 100 },
  residentRate: {
    status: 'available',
    yearEnding: 2026,
    incidentsPer100k: 5000,
    residentPopulation: 4000,
    populationDate: '2025-06-30',
    populationSource: 'ABS SA1 estimates via QGSO',
    populationSourceUrl: 'https://www.qgso.qld.gov.au/',
    populationSourceVersion: '2025p',
  },
  residentRateBenchmark: { percentileRank: 0.4, cohortCount: 200 },
  dataNote: '',
}

describe('CrimeChart', () => {
  it('shows the rate and its city percentile alongside the recorded count and category counts', () => {
    render(<CrimeChart response={response} />)

    expect(screen.getByText('5,000')).toBeVisible()
    expect(screen.getByText('Percentile 40')).toBeVisible()
    expect(screen.getByText(/among 200 Greater Sydney suburbs with a rate/)).toBeVisible()
    expect(screen.getByText('200')).toBeVisible()
    expect(screen.getByText('Theft')).toBeVisible()
    expect(screen.getByText('150')).toBeVisible()
    expect(screen.getByRole('link', { name: 'ABS SA1 estimates via QGSO' })).toBeVisible()
  })

  it('keeps the incident count visible when the rate is withheld', () => {
    const rate = response.residentRate!
    render(<CrimeChart response={{
      ...response,
      residentRate: { ...rate, status: 'below_population_threshold', incidentsPer100k: null },
      residentRateBenchmark: null,
    }} />)

    expect(screen.getByText('Rates are withheld for suburbs with fewer than 2,000 residents.')).toBeVisible()
    expect(screen.getByText('200')).toBeVisible()
    expect(screen.queryByText(/percentile/i)).not.toBeInTheDocument()
  })
})
