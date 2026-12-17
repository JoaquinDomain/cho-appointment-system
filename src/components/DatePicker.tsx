'use client'

import { useState } from 'react'
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight } from 'lucide-react'
import { holidayName, isWeekend } from '@/lib/dates/holidays'
import { useHydrated } from '@/lib/useHydrated'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]
const DOW = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

function toISO(y: number, m0: number, d: number): string {
  return `${y}-${String(m0 + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function parseISO(iso: string): { y: number; m0: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return null
  return { y: Number(m[1]), m0: Number(m[2]) - 1, d: Number(m[3]) }
}

function toDisplay(iso: string): string {
  const p = parseISO(iso)
  if (!p) return ''
  return `${String(p.m0 + 1).padStart(2, '0')}/${String(p.d).padStart(2, '0')}/${p.y}`
}

export default function DatePicker({
  value,
  min,
  max,
  onChange,
  blocked = {},
}: {
  value: string // YYYY-MM-DD or ''
  min: string // YYYY-MM-DD
  max: string // YYYY-MM-DD
  onChange: (iso: string) => void
  // dates an admin closed to new bookings: YYYY-MM-DD -> note ('' if none)
  blocked?: Record<string, string>
}) {
  const now = new Date()
  const fallback = { y: now.getFullYear(), m0: now.getMonth() }
  const todayISO = toISO(now.getFullYear(), now.getMonth(), now.getDate())
  const sel = value ? parseISO(value) : null
  const hydrated = useHydrated()
  const [view, setView] = useState<{ y: number; m0: number }>(
    sel ? { y: sel.y, m0: sel.m0 } : fallback
  )
  const viewKey = view.y * 12 + view.m0
  const minP = parseISO(min)
  const maxP = parseISO(max)
  const minKey = minP ? minP.y * 12 + minP.m0 : -Infinity
  const maxKey = maxP ? maxP.y * 12 + maxP.m0 : Infinity

  const move = (dir: 1 | -1) => {
    const next = viewKey + dir
    if (next < minKey || next > maxKey) return
    const y = Math.floor(next / 12)
    setView({ y, m0: next - y * 12 })
  }

  const leadBlanks = new Date(view.y, view.m0, 1).getDay()
  const daysInMonth = new Date(view.y, view.m0 + 1, 0).getDate()
  const cells: (number | null)[] = [
    ...Array<null>(leadBlanks).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ]

  return (
    <div>
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-soft text-brand">
          <CalendarIcon className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-[15px] font-semibold leading-tight text-navy">
            Appointment date <span className="text-danger">*</span>
          </p>
          <p className="text-xs text-muted">
            Weekdays only · 8:00 AM onwards · PH holidays excluded.
          </p>
        </div>
      </div>

      <p className="mb-2 mt-4 text-sm font-semibold text-navy">Choose your preferred date</p>
      <div className="relative">
        <input
          type="text"
          readOnly
          value={value ? toDisplay(value) : ''}
          placeholder="mm/dd/yyyy"
          aria-label="Selected appointment date"
          onClick={() => {
            if (sel) setView({ y: sel.y, m0: sel.m0 })
          }}
          className="field cursor-default pr-10"
        />
        <CalendarIcon
          className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
          aria-hidden="true"
        />
      </div>

      <div
        className={`mt-3 rounded-2xl border border-line bg-white p-3 sm:p-4 transition-opacity ${hydrated ? '' : 'opacity-60'}`}
      >
        <div className="mb-3 flex items-center justify-between">
          <button
            type="button"
            onClick={() => move(-1)}
            disabled={!hydrated || viewKey <= minKey}
            aria-label="Previous month"
            className="flex h-9 w-9 items-center justify-center rounded-full text-navy transition-colors hover:bg-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <p className="text-[16px] font-bold text-navy">
            {MONTHS[view.m0]} {view.y}
          </p>
          <button
            type="button"
            onClick={() => move(1)}
            disabled={!hydrated || viewKey >= maxKey}
            aria-label="Next month"
            className="flex h-9 w-9 items-center justify-center rounded-full text-navy transition-colors hover:bg-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </div>

        <div
          className="grid grid-cols-7 gap-1 min-[380px]:gap-1.5"
          role="grid"
          aria-label={`${MONTHS[view.m0]} ${view.y}`}
        >
          {DOW.map(d => (
            <span
              key={d}
              className="py-1 text-center text-[11px] font-semibold text-muted"
              aria-hidden="true"
            >
              {d}
            </span>
          ))}
          {cells.map((day, i) => {
            if (day === null) return <span key={`blank-${i}`} />
            const iso = toISO(view.y, view.m0, day)
            const outOfRange = iso < min || iso > max
            const weekend = isWeekend(iso)
            const holiday = holidayName(iso)
            const blockNote = Object.prototype.hasOwnProperty.call(blocked, iso) ? blocked[iso] : null
            const blockedDay = blockNote !== null
            const disabled = outOfRange || weekend || holiday !== null || blockedDay
            const selected = value === iso
            const isToday = iso === todayISO
            const blockTitle = blockedDay
              ? blockNote
                ? `Closed: ${blockNote}`
                : 'Closed — no bookings on this date'
              : null
            return (
              <button
                key={iso}
                type="button"
                role="gridcell"
                aria-selected={selected}
                disabled={!hydrated || disabled}
                title={blockTitle ?? holiday ?? (weekend ? 'Weekend — lab closed' : undefined)}
                onClick={() => onChange(iso)}
                className={`mx-auto flex aspect-square w-full max-w-[44px] items-center justify-center rounded-full text-[13px] tabular-nums transition-colors sm:text-sm ${
                  selected
                    ? 'bg-brand font-bold text-white shadow-sm'
                    : blockedDay
                      ? 'cursor-not-allowed bg-danger-surface font-semibold text-danger'
                      : holiday
                        ? 'cursor-not-allowed bg-warn-surface font-semibold text-warn'
                        : disabled
                          ? 'cursor-not-allowed bg-[#edf2f8] text-faint'
                          : `bg-[#eef4fb] font-medium text-ink hover:bg-brand hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40${isToday ? ' font-bold text-brand' : ''}`
                }`}
              >
                {day}
              </button>
            )
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line pt-3 text-[11px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-[#dbe6f3] border border-line" />
            Weekend
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-warn-surface border border-warn/40" />
            PH Holiday
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-danger-surface border border-danger/40" />
            Closed
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-brand" />
            Selected
          </span>
        </div>
      </div>
    </div>
  )
}
