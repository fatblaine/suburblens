import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import AgentChat from './AgentChat'

vi.mock('../auth/AuthProvider', () => ({
  useAuth: () => ({ session: {}, isGuest: false, user: { id: 'test-account' } }),
}))
vi.mock('../lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'offline-test-token' } } }) } },
}))
vi.mock('../lib/analytics', () => ({ track: vi.fn() }))

Element.prototype.scrollIntoView ??= () => {}
afterEach(() => {
  vi.unstubAllGlobals()
})

function quotaResponse(remaining: number, limit = 12) {
  return Response.json({ remaining, limit, resetsAt: new Date(Date.now() + 3_600_000).toISOString() })
}

it('masks drafts and streamed conversation text and keeps reply data out of tracked link and metadata attributes', async () => {
  const draft = 'How did the proportion of renters in Ashfield change between census years?'
  const chunks = [
    '**Test suburb data** with a [source label](https://example.test/sample-path).\n\n',
    '```sample-language\nExample code text\n```\n\nA footnote.[^sample-note]\n\n[^sample-note]: Footnote text.',
  ]
  const encoder = new TextEncoder()
  const reply = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(
    url.endsWith('/chat/quota') ? quotaResponse(11) : new Response(reply),
  )))

  render(<MemoryRouter><AgentChat tall /></MemoryRouter>)
  const mask = '[data-clarity-mask="true"]'
  const input = screen.getByRole('textbox')
  const chatPanel = input.closest(mask)
  expect(chatPanel).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Hide AI Assistant' }).closest(mask)).toBeNull()

  fireEvent.change(input, { target: { value: draft } })
  expect(input).toHaveValue(draft)
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))

  expect(screen.getByText(draft).closest(mask)).toBe(chatPanel)
  const footnote = await screen.findByText(/^Footnote text/)
  expect(screen.getByText('Test suburb data').closest(mask)).toBe(chatPanel)
  expect(screen.getByText(/with a source label/).closest('a')).toBeNull()
  expect(chatPanel?.querySelector('a[href]')).toBeNull()
  expect(screen.getByText('Example code text').closest('code')).not.toHaveClass('language-sample-language')
  expect(footnote.closest('li')).not.toHaveAttribute('id')
})

it('reads the configured quota on open and refreshes it after a charged request fails', async () => {
  let remaining = 3
  const fetchChat = vi.fn((url: string) => {
    if (url.endsWith('/chat/quota')) return Promise.resolve(quotaResponse(remaining))
    remaining -= 1
    return Promise.resolve(new Response(null, { status: 503 }))
  })
  vi.stubGlobal('fetch', fetchChat)

  render(<MemoryRouter><AgentChat tall /></MemoryRouter>)
  expect(await screen.findByText(/3 \/ 12 AI questions left today/)).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'What is the recorded crime rate in Ashfield?' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(await screen.findByText(/2 \/ 12 AI questions left today/)).toBeInTheDocument()
  expect(fetchChat).toHaveBeenCalledTimes(3)
})

it('keeps instant FAQs available when the account quota is exhausted', async () => {
  const fetchChat = vi.fn(() => Promise.resolve(quotaResponse(0)))
  vi.stubGlobal('fetch', fetchChat)

  render(<MemoryRouter><AgentChat tall /></MemoryRouter>)
  expect(await screen.findByText(/0 \/ 12 AI questions left today/)).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'What is the recorded crime rate in Ashfield?' } })
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Where does the data come from?' }))
  expect(await screen.findByText(/Recorded crime comes from NSW BOCSAR/)).toBeInTheDocument()
  expect(fetchChat).toHaveBeenCalledTimes(1)
})

it('handles a stale positive count when the server returns 429 and refreshes on focus', async () => {
  let remaining = 1
  const fetchChat = vi.fn((url: string) => {
    if (url.endsWith('/chat/quota')) return Promise.resolve(quotaResponse(remaining))
    remaining = 0
    return Promise.resolve(new Response(null, { status: 429 }))
  })
  vi.stubGlobal('fetch', fetchChat)

  render(<MemoryRouter><AgentChat tall /></MemoryRouter>)
  expect(await screen.findByText(/1 \/ 12 AI questions left today/)).toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Compare crime in Glebe and Ashfield.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(await screen.findByText(/You've used today's AI questions/)).toBeInTheDocument()
  await waitFor(() => expect(fetchChat).toHaveBeenCalledTimes(3))
  remaining = 12
  fireEvent.focus(window)
  expect(await screen.findByText(/12 \/ 12 AI questions left today/)).toBeInTheDocument()
})
