import { useCallback, useState, useRef, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useAuth } from '../auth/AuthProvider'
import { supabase } from '../lib/supabase'
import { track } from '../lib/analytics'

interface Message {
  id: number
  role: 'user' | 'agent'
  text: string
}

// Monotonic id so React keys stay stable across streaming updates (which
// replace the last message in place) instead of relying on the array index.
let msgSeq = 0
const nextMsgId = () => ++msgSeq

const AGENT_BASE = import.meta.env.VITE_AGENT_BASE ?? 'http://localhost:8001'

interface ChatQuota {
  remaining: number
  limit: number
  resetsAt: string
}

const SYDNEY_RESET = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Sydney',
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
})

function useChatQuota(open: boolean) {
  const [quota, setQuota] = useState<ChatQuota>()
  const [unavailable, setUnavailable] = useState(false)
  const [exhausted, setExhausted] = useState(false)
  const request = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller

    try {
      const { data } = await supabase.auth.getSession()
      if (!data.session?.access_token) throw new Error('Session unavailable')
      const response = await fetch(`${AGENT_BASE}/chat/quota`, {
        headers: { Authorization: `Bearer ${data.session.access_token}` },
        signal: controller.signal,
        cache: 'no-store',
      })
      if (!response.ok) throw new Error('Quota unavailable')
      const result: ChatQuota = await response.json()
      if (!Number.isInteger(result.remaining) || !Number.isInteger(result.limit)
        || result.remaining < 0 || result.remaining > result.limit
        || !Number.isFinite(Date.parse(result.resetsAt))) throw new Error('Invalid quota response')
      if (!controller.signal.aborted) {
        setQuota(result)
        setExhausted(result.remaining === 0)
        setUnavailable(false)
      }
    } catch {
      if (!controller.signal.aborted) setUnavailable(true)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    const initialRefresh = window.setTimeout(() => void refresh(), 0)
    window.addEventListener('focus', refreshWhenVisible)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      window.clearTimeout(initialRefresh)
      request.current?.abort()
      window.removeEventListener('focus', refreshWhenVisible)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [open, refresh])

  const resetsAt = quota?.resetsAt
  useEffect(() => {
    if (!open || !resetsAt) return
    const delay = Date.parse(resetsAt) - Date.now()
    const timer = window.setTimeout(() => {
      setExhausted(false)
      void refresh()
    }, Math.max(0, delay) + 250)
    return () => window.clearTimeout(timer)
  }, [open, resetsAt, refresh])

  function markExhausted() {
    setQuota(current => current && { ...current, remaining: 0 })
    setExhausted(true)
  }

  return { quota, unavailable, exhausted, refresh, markExhausted }
}

// Keep Markdown text formatting without model-generated language classes or footnote IDs.
const CHAT_MARKDOWN_COMPONENTS = {
  code: ({ children }) => <code>{children}</code>,
  li: ({ children }) => <li>{children}</li>,
} satisfies Components

// Suburb-specific examples — clicking sends them to the agent (LLM + tools).
const SUGGESTIONS = [
  'What is the tenure trend in Glebe?',
  'What is the education level in Carlton?',
  'Top languages spoken at home in Box Hill?',
  'How has crime changed in Dandenong?',
  'Compare Glebe and Ashfield by rental share, housing mix and crime.',
  'Which suburbs are near Newtown?',
]

// Discovery examples — the user does NOT name a suburb, so the agent uses the
// rank_suburbs tool to find matching ones. Showcases the ranking capability.
const DISCOVERY = [
  'Find a Melbourne suburb with a big Chinese community and lots of uni grads',
  'Where in Sydney has a large Vietnamese community?',
  'Suburbs that are becoming more family-owned, not investor-rented',
]

// Generic FAQs — answered instantly, client-side. No LLM call, no network,
// and they don't count against the daily question limit.
const FAQ: { q: string; a: string }[] = [
  {
    q: 'What data can you look up?',
    a: 'I can look up housing tenure, the SuburbLens Index (SuburbLens Custom), education, languages spoken at home, country of birth, housing mix, population density, nearby suburbs, local amenities and straight-line distances to the CBD and major universities. Crime data includes annual recorded incidents and the latest number per 100,000 residents where available. Ask about one suburb or compare up to four.',
  },
  {
    q: 'Where does the data come from?',
    a: 'Tenure, education, language and birthplace trends use ABS Census data for 2011, 2016 and 2021, usually for an SA2 area that may cover multiple suburbs. Housing mix and population density use the 2021 Census at suburb level (SAL). Recorded crime comes from NSW BOCSAR and Victoria’s Crime Statistics Agency. Rates use ABS resident population estimates where available. Amenities come from OpenStreetMap. Distances are calculated from geographic coordinates and measure straight-line distance.',
  },
  {
    q: 'Which cities are covered?',
    a: 'Currently Greater Sydney and Greater Melbourne only. Other regions are out of scope for now.',
  },
]

// Loose match so a typed FAQ (not just a clicked chip) still short-circuits.
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, ' ').trim()
function lookupFaq(text: string): string | null {
  const n = normalize(text)
  return FAQ.find(f => normalize(f.q) === n)?.a ?? null
}

/** `tall`: the home page's full-width Ask AI section: starts open, with a taller
 *  message area (shorter on phones so the input stays on screen). */
export default function AgentChat({ tall = false }: { tall?: boolean } = {}) {
  const { session, isGuest, user } = useAuth()
  const navigate = useNavigate()
  if (!session || isGuest || !user) {
    return (
      <div className="w-full">
        <button
          onClick={() => navigate('/login')}
          className="w-full py-3.5 border border-white/15 hover:border-white/30 text-faint hover:text-fg font-display font-medium rounded-xl transition-colors"
        >
          <span aria-hidden="true">🔒</span> Log in to use the AI assistant
        </button>
      </div>
    )
  }

  return <SignedInChat key={user.id} userId={user.id} tall={tall} />
}

function SignedInChat({ userId, tall }: { userId: string; tall: boolean }) {
  const [open, setOpen] = useState(tall)
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const chatRequest = useRef<AbortController | null>(null)
  const { quota, unavailable, exhausted, refresh, markExhausted } = useChatQuota(open)
  const resetLabel = quota && `${SYDNEY_RESET.format(new Date(quota.resetsAt))} Sydney time`

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  useEffect(() => () => chatRequest.current?.abort(), [])

  async function send(textArg?: string) {
    const text = (textArg ?? input).trim()
    if (!text || chatRequest.current) return

    const canned = lookupFaq(text)
    if (exhausted && !canned) return

    setInput('')

    if (canned) {
      setMessages(prev => [...prev, { id: nextMsgId(), role: 'user', text }, { id: nextMsgId(), role: 'agent', text: canned }])
      return
    }

    // Real LLM question (FAQ short-circuits above never reach here). No text
    // content is sent — just the fact that a question was asked.
    track('agent_question')

    const controller = new AbortController()
    chatRequest.current = controller
    setLoading(true)
    setMessages(prev => [...prev, { id: nextMsgId(), role: 'user', text }])
    setMessages(prev => [...prev, { id: nextMsgId(), role: 'agent', text: '' }])

    function setLastAgent(textValue: string) {
      setMessages(prev => {
        const next = [...prev]
        next[next.length - 1] = { ...next[next.length - 1], role: 'agent', text: textValue }
        return next
      })
    }

    try {
      // Always read the current (possibly just-refreshed) access token.
      const { data } = await supabase.auth.getSession()
      const token = data.session?.access_token

      const res = await fetch(`${AGENT_BASE}/chat`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        // thread_id = user id so the agent's persisted history follows the
        // account across devices/reloads.
        body: JSON.stringify({ message: text, thread_id: userId }),
      })

      if (!res.ok || !res.body) {
        if (res.status === 429) markExhausted()
        setLastAgent(
          res.status === 401 || res.status === 403
            ? 'Please log in with an account to use the AI assistant.'
            : res.status === 429
            ? "You've used today's AI questions. The limit resets at midnight Sydney time."
            : res.status === 503 || res.status === 504
            ? 'The AI assistant is temporarily unavailable. Please try again in a moment.'
            : `Error: agent returned ${res.status}.`
        )
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()

      while (true) {
        const { done, value } = await reader.read()
        const chunk = decoder.decode(value, { stream: !done })
        if (chunk) setMessages(prev => {
          const next = [...prev]
          next[next.length - 1] = { ...next[next.length - 1], role: 'agent', text: next[next.length - 1].text + chunk }
          return next
        })
        if (done) break
      }
    } catch {
      if (!controller.signal.aborted) setLastAgent('Could not reach the AI assistant. Please try again.')
    } finally {
      chatRequest.current = null
      if (!controller.signal.aborted) {
        setLoading(false)
        void refresh()
      }
    }
  }

  return (
    <div className="w-full">

      <button
        onClick={() => setOpen(o => !o)}
        className="w-full py-3.5 bg-surface-2 hover:bg-surface-3 border border-white/10 text-fg font-display font-medium rounded-xl transition-colors"
      >
        {open ? 'Hide AI Assistant' : 'Ask AI about a suburb ✦'}
      </button>

      {open && (
        <div
          data-clarity-mask="true"
          className="mt-2 bg-surface border border-white/[0.07] rounded-xl shadow-2xl shadow-black/40 overflow-hidden"
        >

          <div className={`${tall ? 'h-[300px] sm:h-[440px]' : 'h-64'} overflow-y-auto px-4 py-3 space-y-2`}>
            {messages.length === 0 && (
              <div className="pt-3 space-y-4">
                <div>
                  <p className="font-mono text-[10px] tracking-[0.14em] uppercase text-dim mb-2">
                    Quick answers
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {FAQ.map(f => (
                      <button
                        key={f.q}
                        onClick={() => send(f.q)}
                        className="px-3 py-1.5 rounded-full bg-surface-2 hover:bg-surface-3 border border-white/10 text-faint hover:text-fg text-xs transition-colors"
                      >
                        {f.q}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <p className="font-mono text-[10px] tracking-[0.14em] uppercase text-dim mb-2">
                    Try asking
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {SUGGESTIONS.map(q => (
                      <button
                        key={q}
                        onClick={() => send(q)}
                        disabled={loading || exhausted}
                        className="px-3 py-1.5 rounded-full bg-surface-2 hover:bg-surface-3 border border-white/10 text-faint hover:text-fg text-xs transition-colors text-left"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <p className="font-mono text-[10px] tracking-[0.14em] uppercase text-dim mb-2">
                    Find a suburb
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {DISCOVERY.map(q => (
                      <button
                        key={q}
                        onClick={() => send(q)}
                        disabled={loading || exhausted}
                        className="px-3 py-1.5 rounded-full bg-surface-2 hover:bg-surface-3 border border-white/10 text-faint hover:text-fg text-xs transition-colors text-left"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
            {messages.map(m => (
  <div key={m.id} className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
    <span className={`inline-block px-3 py-2 rounded-xl text-sm max-w-[85%] leading-relaxed ${
      m.role === 'user'
        ? 'bg-lemon/15 border border-lemon/25 text-fg whitespace-pre-wrap'
        : 'bg-surface-2 border border-white/10 text-fg/90'
    }`}>
      {m.role === 'agent'
        ? (m.text
            ? <div className="markdown-body space-y-2">
                {/* Clarity can record link destinations separately from masked content. */}
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  components={CHAT_MARKDOWN_COMPONENTS}
                  disallowedElements={['a']}
                  unwrapDisallowed
                >
                  {m.text}
                </ReactMarkdown>
              </div>
            : <span className="text-faint animate-pulse">…</span>)
        : m.text}
    </span>
  </div>
))}
            <div ref={bottomRef} />
          </div>

          {messages.length > 0 && (
            <div className="px-3 pt-2 pb-1.5 flex gap-2 overflow-x-auto [scrollbar-width:thin] [scrollbar-color:rgba(255,255,255,0.18)_transparent] [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/15 hover:[&::-webkit-scrollbar-thumb]:bg-white/25">
              {[...FAQ.map(f => f.q), ...DISCOVERY, ...SUGGESTIONS].map(q => (
                <button
                  key={q}
                  onClick={() => send(q)}
                  disabled={loading || (exhausted && !lookupFaq(q))}
                  className="shrink-0 px-3 py-1.5 rounded-full bg-surface-2 hover:bg-surface-3 border border-white/10 text-faint hover:text-fg text-xs whitespace-nowrap transition-colors disabled:opacity-40"
                >
                  {q}
                </button>
              ))}
            </div>
          )}

          <p role="status" className="border-t border-white/[0.07] px-3 pt-2 font-mono text-xs text-muted">
            {unavailable
              ? (exhausted ? 'Daily AI questions used · Resets at midnight Sydney time' : 'Remaining AI questions unavailable')
              : quota
                ? `${quota.remaining} / ${quota.limit} AI questions left today · Resets ${resetLabel}`
                : exhausted ? 'Daily AI questions used · Resets at midnight Sydney time' : 'Checking remaining AI questions…'}
          </p>
          <div className="px-3 pb-3 pt-2 flex gap-2">
            <input
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && !e.shiftKey && send()}
              disabled={loading}
              placeholder="Ask about a suburb…"
              className="w-full px-4 py-3 rounded-xl bg-surface-2 border border-white/10 text-fg placeholder:text-dim focus:outline-none focus:border-lemon/60 text-base disabled:opacity-50"
            />
            <button
              onClick={() => send()}
              disabled={loading || !input.trim() || (exhausted && !lookupFaq(input))}
              className="px-5 py-3 bg-lemon hover:brightness-95 text-ink font-display font-semibold rounded-xl transition-all disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Send
            </button>
          </div>

        </div>
      )}
    </div>
  )
}
