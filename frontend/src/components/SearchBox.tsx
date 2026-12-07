import { useState, useEffect, useId, useRef } from 'react'
import { useSuburbSearch, maybeWarmup } from '../api/suburbs'
import type { SuburbSearchResult } from '../types/api'
import { shortSuburbName } from '../lib/trend'

interface Props {
  selected: SuburbSearchResult[]
  onAdd: (suburb: SuburbSearchResult) => void
  onRemove: (salCode: string) => void
  onCompare: () => void
  onActionIntent?: () => void
  onNearby: () => void
  /** Clears every selected suburb. When given, the phone action bar shows "Clear". */
  onClear?: () => void
}

export default function SearchBox({ selected, onAdd, onRemove, onCompare, onActionIntent, onNearby, onClear }: Props) {
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeCode, setActiveCode] = useState<string>()
  const listId = useId()
  const normalized = query.trim()

  const wrapperRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(normalized), 180)
    return () => clearTimeout(timer)
  }, [normalized])

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  const settled = normalized === debouncedQuery
  const { data: results, isFetching, isError, refetch } = useSuburbSearch(normalized, open && settled)

  function handleSelect(suburb: SuburbSearchResult) {
    onAdd(suburb)
    setQuery('')
    setActiveCode(undefined)
    setOpen(false)
  }

  // One suburb → its profile with nearby suburbs open; two or more → compare.
  // shortLabel is for the narrow phone bar.
  const action =
    selected.length === 1
      ? {
          onClick: onNearby,
          label: `Details + Nearby Suburbs of ${selected[0].salName}`,
          shortLabel: `${shortSuburbName(selected[0].salName)}: details + nearby →`,
        }
      : selected.length > 1
        ? {
            onClick: onCompare,
            label: `Compare ${selected.length} suburbs →`,
            shortLabel: `Compare ${selected.length} suburbs →`,
          }
        : null

  const selectedCodes = new Set(selected.map(s => s.salCode))
  const showDropdown = open && normalized.length >= 2
  const choices = (results ?? []).filter(result => !selectedCodes.has(result.salCode))
  const active = choices.findIndex(result => result.salCode === activeCode)
  const searching = !results && (!settled || isFetching)

  return (
    <div
      ref={wrapperRef}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false)
          setActiveCode(undefined)
        }
      }}
      className="w-full rounded-2xl bg-surface border border-white/[0.07] p-2.5 shadow-[0_20px_40px_-12px_rgba(0,0,0,0.5)]"
    >
      {/* Positioning context for the dropdown: anchor it to the input, not the whole box */}
      <div className="relative">
        <div className="flex items-center gap-3 bg-surface-2 border border-white/12 rounded-xl px-4 focus-within:border-lemon/60 transition-colors">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" className="text-faint shrink-0">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            type="text"
            value={query}
            role="combobox"
            aria-label="Search a suburb"
            aria-autocomplete="list"
            aria-expanded={showDropdown}
            aria-controls={showDropdown ? listId : undefined}
            aria-activedescendant={showDropdown && active >= 0 ? `${listId}-${activeCode}` : undefined}
            placeholder="Search a suburb, e.g. Glebe…"
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveCode(undefined)
              setOpen(true)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape' && open) {
                e.preventDefault()
                setOpen(false)
                setActiveCode(undefined)
              }
              if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && normalized.length >= 2) {
                e.preventDefault()
                setOpen(true)
                if (!choices.length) return
                const next = e.key === 'ArrowDown'
                  ? (active + 1) % choices.length
                  : (active <= 0 ? choices.length - 1 : active - 1)
                const code = choices[next].salCode
                setActiveCode(code)
                document.getElementById(`${listId}-${code}`)?.scrollIntoView?.({ block: 'nearest' })
              }
              if (e.key === 'Enter' && showDropdown) {
                const choice = choices[active] ?? (choices.length === 1 ? choices[0] : undefined)
                if (choice) {
                  e.preventDefault()
                  handleSelect(choice)
                }
              }
            }}
            onFocus={() => { setOpen(true); maybeWarmup() }}
            className="flex-1 py-4 bg-transparent text-fg placeholder:text-dim focus:outline-none text-[17px]"
          />
        </div>

        {showDropdown && (
          <div className="absolute top-full left-0 right-0 mt-2 bg-surface-2 border border-white/12 rounded-xl shadow-2xl shadow-black/50 z-20 overflow-hidden">
            <div id={listId} role="listbox" aria-label="Suburb results" aria-busy={searching} className="max-h-72 overflow-y-auto">
              {results?.map(suburb => {
                const alreadyAdded = selectedCodes.has(suburb.salCode)
                const highlighted = activeCode === suburb.salCode && !alreadyAdded
                return (
                  <div
                    id={`${listId}-${suburb.salCode}`}
                    key={suburb.salCode}
                    role="option"
                    aria-selected={highlighted}
                    aria-disabled={alreadyAdded}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { if (!alreadyAdded) handleSelect(suburb) }}
                    className={`w-full px-4 py-3 border-b border-white/[0.06] last:border-0 ${alreadyAdded ? 'opacity-40' : 'cursor-pointer hover:bg-white/5'} ${highlighted ? 'bg-white/10' : ''}`}
                  >
                    <span className="font-medium text-fg">{suburb.salName}</span>
                    <span className="ml-2 text-sm text-faint">{suburb.stateName} · {suburb.gccsaName}</span>
                    {alreadyAdded && <span className="ml-2 font-mono text-xs text-lemon">Added</span>}
                  </div>
                )
              })}
            </div>
            {searching && <div role="status" className="px-4 py-3 text-sm text-faint">Searching…</div>}
            {settled && !isFetching && !isError && results?.length === 0 && (
              <div role="status" className="px-4 py-3 text-sm text-faint">No suburbs found.</div>
            )}
            {settled && isError && (
              <div role="status" className="px-4 py-3 text-sm text-muted">
                Search could not refresh. <button type="button" className="text-lemon underline" onClick={() => void refetch()}>Retry</button>
              </div>
            )}
          </div>
        )}
      </div>

      {selected.length > 0 && (
        <div className="mt-2.5 px-1 flex flex-wrap items-center gap-2">
          <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-faint mr-1">
            {selected.length} selected
          </span>
          {selected.map(suburb => (
            <span
              key={suburb.salCode}
              className="inline-flex items-center gap-1 pl-3 pr-1 bg-surface-3 border border-white/[0.08] text-fg rounded-full text-sm"
            >
              {suburb.salName}
              <button
                type="button"
                onClick={() => onRemove(suburb.salCode)}
                aria-label={`Remove ${suburb.salName}`}
                className="w-8 h-8 rounded-full flex items-center justify-center text-muted hover:text-fg"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </span>
          ))}
        </div>
      )}

      {action && (
        <>
          {/* Tablet/desktop: the action sits inside the card. */}
          <button
            onClick={action.onClick}
            onFocus={onActionIntent}
            className="hidden sm:block mt-2.5 w-full py-3.5 bg-lemon hover:brightness-95 text-ink font-display font-semibold rounded-xl transition-all"
          >
            {action.label}
          </button>

          {/* Phone: a fixed bottom bar, always within thumb reach while the
              user scrolls the guide below. Pages using this should add bottom
              padding while something is selected so the bar never hides content. */}
          <div className="sm:hidden fixed inset-x-0 bottom-0 z-40 px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+12px)] bg-ink-2/[0.97] border-t border-white/[0.08] shadow-[0_-16px_32px_rgba(0,0,0,0.45)]">
            <div className="flex items-center justify-between mb-2 font-mono text-[11px]">
              <span className="uppercase tracking-[0.1em] text-muted">{selected.length} selected</span>
              {onClear && (
                <button type="button" onClick={onClear} className="min-h-8 px-1 text-faint hover:text-fg">
                  Clear
                </button>
              )}
            </div>
            <button
              onClick={action.onClick}
              onFocus={onActionIntent}
              className="w-full min-h-[52px] px-4 bg-lemon text-ink font-display font-semibold text-base rounded-xl truncate"
            >
              {action.shortLabel}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
