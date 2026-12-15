import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, renderHook, screen, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { mapView } from '../lib/mapView'
import { useInitialMapCity } from '../lib/useInitialMapCity'
import MapPage from '../pages/MapPage'
import HomeMap from './HomeMap'
import type { MapComparison } from './MapExplorer'

vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('./MapExplorer', () => ({
  default: ({ surface, initialCity }: { surface: string; initialCity: string }) => (
    <div>{surface}: {initialCity}</div>
  ),
}))

const comparison: MapComparison = {
  suburbs: [], add: vi.fn(), remove: vi.fn(), open: vi.fn(), prefetch: vi.fn(),
}

function createWrapper() {
  const client = new QueryClient()
  return function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={client}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  mapView.clear('home')
  mapView.clear('map')
})

test('shares city detection across both map entry points and only prefetches Melbourne', async () => {
  let reply!: (response: Response) => void
  const fetchMock = vi.fn((url: string) => url.includes('/api/map/default-city')
    ? new Promise<Response>(resolve => { reply = resolve })
    : Promise.resolve(Response.json({ features: [] })))
  vi.stubGlobal('fetch', fetchMock)

  render(<><HomeMap comparison={comparison} /><MapPage /></>, { wrapper: createWrapper() })
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
  expect(screen.queryByText('home: sydney')).not.toBeInTheDocument()
  expect(screen.getAllByText('Loading the suburb map…')).toHaveLength(2)
  reply(Response.json({ city: 'melbourne' }))

  expect(await screen.findByText('home: melbourne')).toBeInTheDocument()
  expect(await screen.findByText('map: melbourne')).toBeInTheDocument()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  const urls = fetchMock.mock.calls.map(([url]) => url)
  expect(urls).toEqual([
    expect.stringContaining('/api/map/default-city'),
    expect.stringMatching(/\/api\/suburbs\/heatmap\?.*\bcity=melbourne\b/),
  ])
})

test.each([
  ['an unsupported city', () => Response.json({ city: 'brisbane' })],
  ['an unavailable route', () => new Response('', { status: 404 })],
  ['an invalid response', () => new Response('unexpected response')],
])('defaults to Sydney for %s', async (_label, response) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()))
  const { result } = renderHook(() => useInitialMapCity('home'), { wrapper: createWrapper() })

  await waitFor(() => expect(result.current).toBe('sydney'))
})

test('cancels a slow lookup and defaults to Sydney', async () => {
  const fetchMock = vi.fn((_url: string, { signal }: RequestInit) => new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  vi.stubGlobal('fetch', fetchMock)
  const { result } = renderHook(() => useInitialMapCity('map'), { wrapper: createWrapper() })

  await waitFor(() => expect(result.current).toBe('sydney'), { timeout: 1500 })
  expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(true)
})

test('retains the initial city when the mounted map clears a saved view', () => {
  mapView.save('home', { city: 'melbourne', metric: 'rsi', center: [144.96, -37.81], zoom: 10, salCode: null })
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const { result, rerender } = renderHook(() => useInitialMapCity('home'), { wrapper: createWrapper() })

  mapView.clear('home')
  rerender()
  expect(result.current).toBe('melbourne')
  expect(fetchMock).not.toHaveBeenCalled()
})

test('uses the manual city preference when opening the other map', () => {
  vi.spyOn(mapView, 'readPreferredCity').mockReturnValue('melbourne')
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const { result } = renderHook(() => useInitialMapCity('map'), { wrapper: createWrapper() })

  expect(result.current).toBe('melbourne')
  expect(fetchMock).not.toHaveBeenCalled()
})

test('uses a guide selection made while a lookup is pending', async () => {
  let reply!: (response: Response) => void
  const fetchMock = vi.fn(() => new Promise<Response>(resolve => { reply = resolve }))
  vi.stubGlobal('fetch', fetchMock)
  const { result, rerender } = renderHook(({ focus }: { focus?: string }) => useInitialMapCity('home', focus), {
    initialProps: {}, wrapper: createWrapper(),
  })
  await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())

  rerender({ focus: 'Greater Melbourne' })
  expect(result.current).toBe('melbourne')
  reply(Response.json({ city: 'sydney' }))
  rerender({})
  expect(result.current).toBe('melbourne')
})
