import { act, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import HomePage from './HomePage'
import { createPublicQueryClient } from '../lib/queryClient'
import { publicKey } from '../lib/queryPolicy'

const fixture = vi.hoisted(() => ({ desktop: true, error: false }))
const popular = Array.from({ length: 4 }, (_, i) => ({
  sal_code: `1000${i}`, sal_name: `Test suburb ${i}`, state_name: 'New South Wales', gccsa_name: 'Greater Sydney', view_count: 10 - i,
}))

vi.mock('../lib/useMediaQuery', () => ({ SM_UP: '', useMediaQuery: () => fixture.desktop }))
vi.mock('../lib/supabase', () => ({ supabase: { from: () => ({ select: () => ({ order: () => ({ limit: () => ({
  abortSignal: async () => ({ data: popular, error: fixture.error ? new Error('offline') : null }),
}) }) }) }) } }))
vi.mock('../components/SearchBox', () => ({ default: () => <div>Search</div> }))
vi.mock('../components/AgentChat', () => ({ default: () => null }))
vi.mock('../components/AuthBadge', () => ({ default: () => null }))
vi.mock('../components/MapPreview', () => ({ default: () => null }))
vi.mock('../components/PageMeta', () => ({ default: () => null }))
vi.mock('../components/Footer', () => ({ default: () => null }))

afterEach(() => { fixture.desktop = true; fixture.error = false; vi.unstubAllGlobals() })

const years = { y2011: 30, y2016: 35, y2021: 40 }
function renderHome() {
  const client = createPublicQueryClient()
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input, 'https://example.test')
    const data = url.pathname.endsWith('/tenure/batch')
      ? url.searchParams.getAll('salCodes').map(salCode => ({ salCode, tenure: { rent: years, mortgage: years, outright: years } }))
      : url.pathname.endsWith('/language') ? { y2021: { languages: [] } } : {}
    return { ok: true, json: async () => data }
  })
  vi.stubGlobal('fetch', fetcher)
  const view = render(<QueryClientProvider client={client}><MemoryRouter><HomePage /></MemoryRouter></QueryClientProvider>)
  return { client, fetcher, dispose: () => { view.unmount(); client.clear() } }
}

it('desktop makes one tenure batch and three side-profile requests without a single-tenure duplicate', async () => {
  const { client, fetcher, dispose } = renderHome()
  await waitFor(() => expect(screen.getByText('View details →')).toBeInTheDocument())
  expect(fetcher).toHaveBeenCalledTimes(4)
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/tenure?'))).toHaveLength(0)
  for (const suburb of popular) expect(client.getQueryData(publicKey('suburb-tenure', suburb.sal_code))).toBeDefined()
  dispose()
})

it('mobile does not fetch hidden desktop cards', async () => {
  fixture.desktop = false
  const { fetcher, dispose } = renderHome()
  await screen.findByText('Test suburb 0')
  expect(fetcher).not.toHaveBeenCalled()
  dispose()
})

it('a failed leaderboard refresh preserves existing content', async () => {
  const { client, dispose } = renderHome()
  await screen.findByText('View details →')
  fixture.error = true
  await act(async () => { await client.refetchQueries({ queryKey: publicKey('popular-suburbs', 8) }) })
  expect(client.getQueryState(publicKey('popular-suburbs', 8))!.status).toBe('error')
  expect(screen.getByRole('group', { name: 'Most viewed this month' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'What others are looking at this month' })).toBeInTheDocument()
  expect(screen.getByText('View details →')).toBeInTheDocument()
  dispose()
})
