import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import HomePage from './HomePage'
import { createPublicQueryClient } from '../lib/queryClient'
import { publicKey } from '../lib/queryPolicy'
import { mapView } from '../lib/mapView'
import { BELOW_MD } from '../lib/useMediaQuery'
import type { MapFocusRequest } from '../components/MapExplorer'

let leaderboardError = false
const popular = Array.from({ length: 8 }, (_, i) => ({
  salCode: `1000${i}`, salName: `Test suburb ${i}`, stateName: 'New South Wales', gccsaName: 'Greater Sydney', viewCount: 10 - i,
}))

vi.mock('../lib/supabase', () => ({ supabase: { from: () => { throw new Error('Homepage reads must use the public API') } } }))
vi.mock('../components/HomeAgentChat', () => ({ default: () => null }))
vi.mock('../components/AuthBadge', () => ({ default: () => null }))
vi.mock('../components/HomeMap', () => ({
  default: ({ focusRequest }: { focusRequest?: MapFocusRequest }) => (
    <input type="search" aria-label="Find a suburb on the map" data-focus-code={focusRequest?.suburb.salCode} />
  ),
}))
vi.mock('../components/PageMeta', () => ({ default: () => null }))
vi.mock('../components/Footer', () => ({ default: () => null }))

afterEach(() => {
  leaderboardError = false
  mapView.saveComparison([])
  vi.unstubAllGlobals()
})

const years = { y2011: 30, y2016: 35, y2021: 40 }
function renderHome() {
  const client = createPublicQueryClient()
  const fetcher = vi.fn(async (input: string) => {
    const url = new URL(input, 'https://example.test')
    if (url.pathname.endsWith('/popular'))
      return { ok: !leaderboardError, status: leaderboardError ? 500 : 200, json: async () => popular }
    let data: unknown
    if (url.pathname.endsWith('/tenure/batch')) {
      data = url.searchParams.getAll('salCodes').map(salCode => ({ salCode, tenure: { rent: years, mortgage: years, outright: years } }))
    } else if (url.pathname.endsWith('/language')) {
      data = { y2021: { languages: [{ language: 'English only', pct: 70 }, { language: url.pathname.includes('/10003/') ? 'Italian' : 'Greek', pct: 5.2 }] } }
    } else if (url.pathname.endsWith('/education')) {
      data = { y2021: { universityPct: 52.6 }, benchmark: { medianPct: 26.9 } }
    } else if (url.pathname.endsWith('/distances')) {
      data = { distances: [{ category: 'university', distanceMeters: 5800, name: 'Test University' }] }
    }
    return { ok: true, json: async () => data }
  })
  vi.stubGlobal('fetch', fetcher)
  const view = render(<QueryClientProvider client={client}><MemoryRouter><HomePage /></MemoryRouter></QueryClientProvider>)
  return { client, fetcher, dispose: () => { view.unmount(); client.clear() } }
}

it('renders four ranked detail cards with one leaderboard and one tenure batch', async () => {
  const { client, fetcher, dispose } = renderHome()
  await waitFor(() => expect(client.getQueryData(publicKey('suburb-tenure', popular[0].salCode))).toBeDefined())
  const cards = screen.getAllByRole('article')
  expect(cards).toHaveLength(4)
  const first = within(cards[0])
  expect(first.getByText('#1')).toBeVisible()
  expect(first.getByText('10 views')).toBeVisible()
  expect(first.getByText('40.0%')).toBeVisible()
  expect(first.getByText('Greek')).toBeVisible()
  expect(first.getByText('52.6%')).toBeVisible()
  expect(first.getByText('5.8 km')).toBeVisible()
  const summary = first.getByText('More data')
  const disclosure = summary.closest('details')
  expect(disclosure).not.toHaveAttribute('open')
  fireEvent.click(summary)
  expect(disclosure).toHaveAttribute('open')
  expect(first.getAllByRole('img')).toHaveLength(3)
  expect(within(cards[3]).getByText('#4')).toBeVisible()
  expect(within(cards[3]).getByText('Italian')).toBeVisible()
  expect(within(cards[3]).getByRole('link', { name: 'View details for Test suburb 3' })).toHaveAttribute('href', '/suburb/10003')
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/popular?'))).toHaveLength(1)
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/tenure/batch?'))).toHaveLength(1)
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/tenure?'))).toHaveLength(0)
  expect(client.getQueryData(publicKey('popular-suburbs', 8))).toHaveLength(8)
  for (const suburb of popular.slice(0, 4)) expect(client.getQueryData(publicKey('suburb-tenure', suburb.salCode))).toBeDefined()
  for (const suburb of popular.slice(4)) expect(fetcher.mock.calls.some(([url]) => url.includes(suburb.salCode))).toBe(false)
  dispose()
})

it('adds a lower-ranked suburb to the comparison and asks the map to focus on it', async () => {
  const { dispose } = renderHome()
  const card = within(await screen.findByRole('article', { name: 'Test suburb 3' }))
  const add = card.getByRole('button', { name: 'Add Test suburb 3 to compare' })
  fireEvent.click(add)
  expect(add).toBeDisabled()
  expect(add).toHaveAccessibleName('Test suburb 3 is in the comparison')
  expect(card.getByText('#4')).toBeVisible()
  expect(card.getByText('7 views')).toBeVisible()
  expect(mapView.readComparison().map(item => item.salCode)).toEqual(['10003'])
  expect(screen.getByRole('searchbox')).toHaveAttribute('data-focus-code', '10003')
  dispose()
})

it('loads the compact mobile leaderboard only when opened and preserves comparison actions', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === BELOW_MD, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  const { fetcher, dispose } = renderHome()
  const toggle = screen.getByRole('button', { name: 'What others are looking at this month' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(fetcher).not.toHaveBeenCalled()

  fireEvent.click(toggle)
  const list = within(await screen.findByRole('list'))
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(list.getAllByRole('listitem')).toHaveLength(4)
  expect(list.getByText('Sydney · 7 views')).toBeVisible()
  expect(list.getByRole('link', { name: 'View details for Test suburb 3' })).toHaveAttribute('href', '/suburb/10003')
  expect(fetcher.mock.calls.map(([url]) => new URL(url, 'https://example.test').pathname)).toEqual(['/api/suburbs/popular'])

  fireEvent.click(list.getByRole('button', { name: 'Add Test suburb 3 to compare' }))
  expect(list.getByRole('button', { name: 'Test suburb 3 is in the comparison' })).toBeDisabled()
  expect(screen.getByRole('searchbox')).toHaveAttribute('data-focus-code', '10003')
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('list')).not.toBeInTheDocument()
  dispose()
})

it('waits for the grid before loading the leaderboard and for each card before loading its profiles', async () => {
  type ObserverCallback = (entries: { isIntersecting: boolean }[]) => void
  const observed = new Map<string, ObserverCallback>()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: ObserverCallback) {}
    observe(element: HTMLElement) { observed.set(element.getAttribute('aria-labelledby') ?? 'leaderboard', this.callback) }
    disconnect() {}
  })
  const { fetcher, dispose } = renderHome()
  const searches = screen.getAllByRole('searchbox')
  expect(screen.getByRole('heading', { level: 1, name: 'Know the suburb before you decide.' })).toBeInTheDocument()
  expect(searches).toHaveLength(1)
  expect(searches[0]).toHaveAccessibleName('Find a suburb on the map')
  expect(fetcher).not.toHaveBeenCalled()
  act(() => observed.get('leaderboard')!([{ isIntersecting: true }]))
  const card = within(await screen.findByRole('article', { name: 'Test suburb 3' }))
  expect(fetcher.mock.calls.filter(([url]) => /\/(language|education|distances)\?/.test(url))).toHaveLength(0)
  act(() => observed.get('popular-suburb-10003')!([{ isIntersecting: true }]))
  await card.findByText('Italian')
  const detailUrls = fetcher.mock.calls.map(([url]) => url).filter(url => /\/(language|education|distances)\?/.test(url))
  expect(detailUrls).toHaveLength(3)
  expect(detailUrls.every(url => url.includes('/10003/'))).toBe(true)
  expect(fetcher.mock.calls.filter(([url]) => url.includes('/popular?'))).toHaveLength(1)
  dispose()
})

it('a failed leaderboard refresh preserves existing content', async () => {
  const { client, dispose } = renderHome()
  await screen.findByText('Test suburb 0')
  leaderboardError = true
  await act(async () => { await client.refetchQueries({ queryKey: publicKey('popular-suburbs', 8) }) })
  expect(client.getQueryState(publicKey('popular-suburbs', 8))!.status).toBe('error')
  expect(screen.getByRole('heading', { name: 'What others are looking at this month' })).toBeInTheDocument()
  expect(screen.getByText('Test suburb 0')).toBeInTheDocument()
  dispose()
})
