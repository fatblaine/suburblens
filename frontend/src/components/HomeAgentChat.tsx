import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { CHAT_RETURN_HASH } from '../lib/chatSignIn'
import LoadErrorBoundary from './LoadErrorBoundary'

const AgentChat = lazy(() => import('./AgentChat'))

export default function HomeAgentChat() {
  const { hash } = useLocation()
  const ref = useRef<HTMLDivElement>(null)
  const [requested, setRequested] = useState(false)
  const returningFromSignIn = hash === CHAT_RETURN_HASH
  const shouldLoad = requested || returningFromSignIn

  useEffect(() => {
    if (shouldLoad || !ref.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setRequested(true)
    }, { rootMargin: '150px' })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [shouldLoad])

  const control = 'block w-full rounded-xl border border-white/15 py-3.5 text-center text-sm font-semibold text-fg'
  return (
    <div ref={ref} className={shouldLoad ? undefined : "min-h-[352px] sm:min-h-[492px]"}>
      {shouldLoad ? (
        <LoadErrorBoundary>
          <Suspense fallback={<p role="status" className="min-h-[352px] p-4 text-muted sm:min-h-[492px]">Loading assistant…</p>}>
            <AgentChat tall restoreDraft={returningFromSignIn} />
          </Suspense>
        </LoadErrorBoundary>
      ) : (
        <button className={control} onClick={() => setRequested(true)}>Open AI assistant</button>
      )}
    </div>
  )
}
