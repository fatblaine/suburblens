import { useEffect, useRef } from 'react'
import { useReactToPrint } from 'react-to-print'
import { useCompareReport } from '../api/suburbs'
import type { TenureResponse } from '../types/api'
import CompareReport from './CompareReport'

export default function CompareExport({ salCodes, tenure, onDone }: {
  salCodes: string[]
  tenure: TenureResponse[]
  onDone: () => void
}) {
  const report = useCompareReport(salCodes, tenure)
  const printRef = useRef<HTMLDivElement>(null)
  const started = useRef(false)
  const landscape = tenure.length >= 3
  const names = tenure.slice(0, 3).map(row => row.salName).join(' vs ')
  const extraNames = tenure.length > 3 ? ` +${tenure.length - 3} more` : ''
  const documentTitle = names ? `SuburbLens — ${names}${extraNames}` : 'SuburbLens Comparison'
  const print = useReactToPrint({
    contentRef: printRef,
    documentTitle,
    pageStyle: `
      @page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 12mm; }
      html, body { background: #ffffff !important; }
      * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    `,
    onAfterPrint: onDone,
    onPrintError: onDone,
  })

  useEffect(() => {
    if (report.isPending || started.current) return
    started.current = true
    print()
  }, [print, report.isPending])

  return (
    <div aria-hidden className="pointer-events-none fixed left-[-10000px] top-0">
      <div ref={printRef}><CompareReport rows={report.rows} widthPx={landscape ? 1024 : 700} /></div>
    </div>
  )
}
