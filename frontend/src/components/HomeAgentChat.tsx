import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/AuthProvider'
import LoadErrorBoundary from './LoadErrorBoundary'

const AgentChat = lazy(() => import('./AgentChat'))

export default function HomeAgentChat() {
  const { session, isGuest } = useAuth()
  const ref = useRef<HTMLDivElement>(null)
  const [requested, setRequested] = useState(false)
  const canChat = !!session && !isGuest

  useEffect(() => {
    if (!canChat || requested || !ref.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setRequested(true)
    }, { rootMargin: '150px' })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [canChat, requested])

  const control = 'block w-full rounded-xl border border-white/15 py-3.5 text-center text-sm font-semibold text-fg'
  if (!canChat) return <Link to="/login" className={control}>Log in to use the AI assistant</Link>

  return (
    <div ref={ref} className={requested ? undefined : "min-h-[352px] sm:min-h-[492px]"}>
      {requested ? (
        <LoadErrorBoundary>
          <Suspense fallback={<p role="status" className="min-h-[352px] p-4 text-muted sm:min-h-[492px]">Loading assistant…</p>}>
            <AgentChat tall />
          </Suspense>
        </LoadErrorBoundary>
      ) : (
        <button className={control} onClick={() => setRequested(true)}>Open AI assistant</button>
      )}
    </div>
  )
}
