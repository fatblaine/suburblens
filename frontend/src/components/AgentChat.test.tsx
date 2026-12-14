import { fireEvent, render, screen } from '@testing-library/react'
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
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(reply)))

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
