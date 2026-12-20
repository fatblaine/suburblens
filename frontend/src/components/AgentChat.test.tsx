import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import AgentChat from './AgentChat'
import HomeAgentChat from './HomeAgentChat'
import LoginPage from '../pages/LoginPage'
import { clearChatDraft, readChatDraft } from '../lib/chatSignIn'

const registeredAuth = { session: {}, isGuest: false, user: { id: 'test-account' }, loading: false }
const signedOutAuth = { session: null, isGuest: false, user: null, loading: false }
const guestAuth = { session: {}, isGuest: true, user: { id: 'test-guest' }, loading: false }
let auth: typeof registeredAuth | typeof signedOutAuth = registeredAuth
const signInWithPassword = vi.fn(async () => { auth = registeredAuth })

vi.mock('../auth/AuthProvider', () => ({
  useAuth: () => ({ ...auth, signInWithPassword }),
}))
vi.mock('../lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'offline-test-token' } } }) } },
}))
vi.mock('../lib/analytics', () => ({ track: vi.fn() }))

Element.prototype.scrollIntoView ??= () => {}
afterEach(() => {
  auth = registeredAuth
  clearChatDraft()
  signInWithPassword.mockClear()
  vi.unstubAllGlobals()
})

function quotaResponse(remaining: number, limit = 12) {
  return Response.json({ remaining, limit, resetsAt: new Date(Date.now() + 3_600_000).toISOString() })
}

it.each([
  { name: 'signed-out visitors', initialAuth: signedOutAuth, submitWithEnter: false },
  { name: 'anonymous guests', initialAuth: guestAuth, submitWithEnter: true },
])('prompts $name only after submitting an AI question', ({ initialAuth, submitWithEnter }) => {
  auth = initialAuth
  const fetchChat = vi.fn()
  vi.stubGlobal('fetch', fetchChat)
  render(<MemoryRouter><AgentChat /></MemoryRouter>)

  fireEvent.click(screen.getByRole('button', { name: /Ask AI about a suburb/ }))
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: '  ' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()

  const question = 'What is the tenure trend in Glebe?'
  fireEvent.change(input, { target: { value: question } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()

  if (submitWithEnter) fireEvent.keyDown(input, { key: 'Enter' })
  else fireEvent.click(screen.getByRole('button', { name: 'Send' }))

  expect(screen.getByRole('status')).toHaveTextContent('Sign in to ask the AI assistant.')
  expect(input).toHaveValue(question)
  expect(fetchChat).not.toHaveBeenCalled()
})

it('answers visitor FAQs locally and prompts on an AI suggestion', () => {
  auth = signedOutAuth
  const fetchChat = vi.fn()
  vi.stubGlobal('fetch', fetchChat)
  render(<MemoryRouter><AgentChat tall /></MemoryRouter>)

  fireEvent.click(screen.getByRole('button', { name: 'Where does the data come from?' }))
  expect(screen.getByText(/Recorded crime comes from NSW BOCSAR/)).toBeInTheDocument()
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: 'Which cities are covered?' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(screen.getByText(/Currently Greater Sydney and Greater Melbourne only/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()

  const suggestion = 'What is the tenure trend in Glebe?'
  fireEvent.click(screen.getByRole('button', { name: suggestion }))
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
  expect(input).toHaveValue(suggestion)
  expect(fetchChat).not.toHaveBeenCalled()
})

it.each([
  { name: 'after a visitor submits a question', initialAuth: signedOutAuth },
  { name: 'after the agent rejects a registered session', initialAuth: registeredAuth },
])('returns to the draft without sending it $name', async ({ initialAuth }) => {
  auth = initialAuth
  const fetchChat = vi.fn((url: string) => {
    if (url.endsWith('/chat/quota')) return Promise.resolve(quotaResponse(12))
    return Promise.resolve(auth === initialAuth && !signInWithPassword.mock.calls.length
      ? new Response(null, { status: 401 })
      : new Response('Test reply'))
  })
  const chatPosts = () => fetchChat.mock.calls.filter(([url]) => url.endsWith('/chat')).length
  vi.stubGlobal('fetch', fetchChat)
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<HomeAgentChat />} />
        <Route path="/login" element={<LoginPage />} />
      </Routes>
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Open AI assistant' }))
  const question = 'What is the recorded crime rate in Ashfield?'
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: question } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }))
  expect(readChatDraft()).toBe(question)
  const attemptsBeforeLogin = initialAuth.session ? 1 : 0
  expect(chatPosts()).toBe(attemptsBeforeLogin)

  fireEvent.change(await screen.findByPlaceholderText('you@example.com'), { target: { value: 'test@example.com' } })
  fireEvent.change(screen.getByPlaceholderText(/^•+$/), { target: { value: 'test-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect(await screen.findByPlaceholderText('Ask about a suburb…', {}, { timeout: 3000 })).toHaveValue(question)
  expect(readChatDraft()).toBe('')
  expect(chatPosts()).toBe(attemptsBeforeLogin)

  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(await screen.findByText('Test reply')).toBeInTheDocument()
  expect(chatPosts()).toBe(attemptsBeforeLogin + 1)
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
