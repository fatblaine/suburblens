import { Suspense, useLayoutEffect, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from 'react-router-dom'
import { useSuburbTenure } from '../api/suburbs'
import SuburbDetailSkeleton from './SuburbDetailSkeleton'

function DetailLayout({ salCode, children }: { salCode: string; children: ReactNode }) {
  const navigate = useNavigate()
  const { state } = useLocation()
  const navigationType = useNavigationType()
  const [entry] = useState(() => ({
    fromMap: state?.mapReturn === '/' || state?.mapReturn === '/map',
    navigationType,
  }))
  const [searchParams] = useSearchParams()
  const tab = searchParams.get('tab')
  useSuburbTenure(salCode)

  useLayoutEffect(() => {
    if (entry.navigationType !== 'POP') window.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  }, [entry.navigationType])

  return (
    <main className="min-h-screen bg-transparent">
      <div className="max-w-2xl mx-auto px-4 py-10">
        <button type="button" onClick={() => entry.fromMap ? navigate(-1) : navigate('/')}
          className="mb-8 flex items-center gap-1 text-sm text-white/50 transition-colors hover:text-white/80">
          {entry.fromMap ? '← Back to map' : '← Search again'}
        </button>
        <Suspense fallback={<SuburbDetailSkeleton overview={!tab || tab === 'overview'} />}>
          {children}
        </Suspense>
      </div>
    </main>
  )
}

export default function SuburbDetailLayout({ children }: { children: ReactNode }) {
  const { salCode } = useParams<{ salCode: string }>()
  return <DetailLayout key={salCode} salCode={salCode!}>{children}</DetailLayout>
}
