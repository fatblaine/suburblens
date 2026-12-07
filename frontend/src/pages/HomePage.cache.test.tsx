import { act, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import HomePage from './HomePage'
import { createPublicQueryClient } from '../lib/queryClient'
import { publicKey } from '../lib/queryPolicy'

const fixture = vi.hoisted(() => ({ desktop: true, error: false, waitForTenure: undefined as Promise<void> | undefined }))
const popular = Array.from({ length: 4 }, (_, i) => ({
  salCode: `1000${i}`, salName: `Test suburb ${i}`, stateName: 'New South Wales', gccsaName: 'Greater Sydney', viewCount: 10 - i,
}))

vi.mock('../lib/useMediaQuery', () => ({ SM_UP: '', useMediaQuery: () => fixture.desktop }))
vi.mock('../lib/supabase', () => ({ supabase: { from: () => { throw new Error('Homepage reads must use the public API') } } }))
vi.mock('../components/SearchBox', () => ({ default: () => <div>Search</div> }))
vi.mock('../components/HomeAgentChat', () => ({ default: () => null }))
vi.mock('../components/AuthBadge', () => ({ default: () => null }))
vi.mock('../components/MapPreview', () => ({ default: () => null }))
vi.mock('../components/PageMeta', () => ({ default: () => null }))
vi.mock('../components/Footer', () => ({ default: () => null }))

afterEach(() => { fixture.desktop = true; fixture.error = false; fixture.waitForTenure = undefined; vi.unstubAllGlobals() })

const years = { y2011: 30, y2016: 35, y2021: 40 }
function renderHome() {
  const client = createPublicQueryClient()
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input, 'https://example.test')
    if (url.pathname.endsWith('/popular'))
      return { ok: !fixture.error, status: fixture.error ? 500 : 200, json: async () => popular }
    if (url.pathname.endsWith('/tenure/batch')) await fixture.waitForTenure
    const data = url.pathname.endsWith('/tenure/batch')
      ? url.searchParams.getAll('salCodes').map(salCode => ({ salCode, tenure: { rent: years, mortgage: years, outright: years } }))
      : url.pathname.endsWith('/language') ? { y2021: { languages: [] } } : {}
    return { ok: true, json: async () => data }
  })
  vi.stubGlobal('fetch', fetcher)
  const view = render(<QueryClientProvider client={client}><MemoryRouter><HomePage /></MemoryRouter></QueryClientProvider>)
  return { client, fetcher, dispose: () => { view.unmount(); client.clear() } }
}

it('desktop shares one public leaderboard, one tenure batch and three side-profile requests', async () => {
  const { client, fetcher, dispose } = renderHome()
  await waitFor(() => expect(screen.getByRole('img', { name: /^2021: owned/ })).toBeInTheDocument())
  expect(fetcher).toHaveBeenCalledTimes(5)
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/popular?'))).toHaveLength(1)
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/tenure?'))).toHaveLength(0)
  for (const suburb of popular) expect(client.getQueryData(publicKey('suburb-tenure', suburb.salCode))).toBeDefined()
  dispose()
})

it('mobile does not fetch hidden desktop cards', async () => {
  fixture.desktop = false
  const { fetcher, dispose } = renderHome()
  await screen.findByText('Test suburb 0')
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0][0]).toContain('/api/suburbs/popular?')
  dispose()
})

it('opens the featured suburb while the shared tenure batch is still pending', async () => {
  let finish!: () => void
  fixture.waitForTenure = new Promise<void>(resolve => { finish = resolve })
  const { fetcher, dispose } = renderHome()
  await screen.findByText('View details →')
  expect(screen.queryByRole('img', { name: /^2021: owned/ })).not.toBeInTheDocument()
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/tenure?'))).toHaveLength(0)
  finish()
  await screen.findByRole('img', { name: /^2021: owned/ })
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
