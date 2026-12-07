import { CARD } from '../lib/theme'

export const DENSITY_HEIGHT = 'min-h-[174px] sm:min-h-[154px]'
export const NARRATIVE_HEIGHT = 'min-h-[326px] sm:min-h-[258px]'

export default function SuburbDetailSkeleton({ overview = true }: { overview?: boolean }) {
  return (
    <div className="flex flex-col gap-3.5" role="status">
      <span className="sr-only">Loading suburb profile…</span>
      <div aria-hidden="true" className="flex flex-col gap-3.5 animate-pulse motion-reduce:animate-none">
        <div className="space-y-1.5">
          <div className="h-8 w-40 rounded bg-surface-3" />
          <div className="h-5 w-48 rounded bg-surface-3" />
        </div>
        <div className="flex h-10 items-start gap-2 border-b border-white/[0.07]">
          <span className="h-7 w-20 rounded-full bg-surface-3" />
          <span className="h-7 w-20 rounded-full bg-surface-3" />
          <span className="h-7 w-24 rounded-full bg-surface-3" />
        </div>
        {overview ? (
          <>
            <div className={`${CARD} ${DENSITY_HEIGHT} space-y-3 p-5`}>
              <div className="h-4 w-36 rounded bg-surface-3" />
              <div className="h-9 w-24 rounded bg-surface-3" />
              <div className="h-4 w-4/5 rounded bg-surface-3" />
            </div>
            <div className={`${CARD} ${NARRATIVE_HEIGHT} space-y-3 p-6`}>
              <div className="h-4 w-20 rounded bg-surface-3" />
              {[0, 1, 2, 3, 4].map(line => <div key={line} className="h-3.5 w-full rounded bg-surface-3" />)}
            </div>
            <div className="mt-8 h-12 rounded-xl bg-surface-2" />
          </>
        ) : <div className={`${CARD} h-80`} />}
      </div>
    </div>
  )
}
