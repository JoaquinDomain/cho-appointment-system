import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth/session'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { isRealDate } from '@/lib/validation'
import {
  LABORATORY_TESTS,
  MAX_ONLINE_CAPACITY,
  TEST_CONFIG,
  parseOnlineCapacity,
} from '@/lib/types'
import {
  CapacityOverridesUnavailableError,
  clearTestCapacityOverride,
  ensureTestCapacitiesTable,
  getCapacitySnapshot,
  getResolvedCapacityValues,
  getWalkinTestCapacities,
  legacyDefaultWalkinCapacity,
  setTestCapacity,
  setTestCapacityForDate,
  todayIso,
} from '@/lib/test-capacities'
import { crossOriginRejection } from '@/lib/security/origin'

// Capacity changes must be visible to the next booking immediately.
export const dynamic = 'force-dynamic'

// Accept the display label ("CBC") or the internal key ("cbc") and always
// store the canonical display label used by appointments.selected_tests.
const LABEL_BY_ALIAS = new Map<string, string>()
for (const [key, config] of Object.entries(TEST_CONFIG)) {
  LABEL_BY_ALIAS.set(key.toLowerCase(), config.label)
  LABEL_BY_ALIAS.set(config.label.toLowerCase(), config.label)
}
function canonicalLabel(value: string): string | null {
  const label = LABEL_BY_ALIAS.get(value.trim().toLowerCase())
  return label && (LABORATORY_TESTS as readonly string[]).includes(label) ? label : null
}

function rateLimited(req: Request): NextResponse | null {
  const rl = checkRateLimit(`capacities-admin:${getClientIp(req)}`, 120, 10 * 60 * 1000)
  return rl.allowed ? null : NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
}

function readDate(value: string | null): string | null {
  if (value === null || value.trim() === '') return todayIso()
  const date = value.trim()
  return isRealDate(date) ? date : null
}

// GET /api/admin/capacities[?date=YYYY-MM-DD]
// Returns the effective online and walk-in capacity for every laboratory test
// on one appointment date (that date's override, else the test default), the
// counted appointments, the remaining slots, and which tests are overridden.
export async function GET(req: Request) {
  const auth = await requireAdmin(req)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const limited = rateLimited(req)
  if (limited) return limited

  const { searchParams } = new URL(req.url)
  const date = readDate(searchParams.get('date'))
  if (!date) {
    return NextResponse.json(
      { error: 'Date parameter must be a real calendar date in YYYY-MM-DD form.' },
      { status: 400 }
    )
  }

  try {
    return NextResponse.json(await getCapacitySnapshot(date), {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (e) {
    console.error('Error loading test capacities:', e)
    return NextResponse.json({ error: 'Failed to load test capacities.' }, { status: 500 })
  }
}

// PATCH /api/admin/capacities
// body: { test_label: "CBC", max_online_capacity: 20, max_walkin_capacity: 10,
//         scope: "date" | "default", date: "YYYY-MM-DD" }
//
// scope "date" (the default when a date is sent) writes a per-date override for
// that test; scope "default" writes the test-level default used by every date
// without an override. Changing one test/date never touches another test or
// another date. max_walkin_capacity is optional; when omitted the effective
// walk-in value is kept.
export async function PATCH(req: Request) {
  const auth = await requireAdmin(req)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const originError = crossOriginRejection(req)
  if (originError) return originError
  const limited = rateLimited(req)
  if (limited) return limited

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const record =
    body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const rawLabel =
    record.test_label ?? record.testLabel ?? record.test ?? record.label
  const rawCapacity =
    record.max_online_capacity ??
    record.maxOnlineCapacity ??
    record.online_capacity ??
    record.capacity ??
    record.max_capacity
  const rawWalkinCapacity =
    record.max_walkin_capacity ??
    record.maxWalkinCapacity ??
    record.walkin_capacity ??
    record.walkinCapacity
  const rawScope = record.scope
  const dateParam = typeof record.date === 'string' ? record.date.trim() : ''

  if (typeof rawLabel !== 'string' || rawLabel.trim() === '') {
    return NextResponse.json({ error: 'Test label is required.' }, { status: 400 })
  }
  const label = canonicalLabel(rawLabel)
  if (!label) {
    return NextResponse.json({ error: 'Unknown laboratory test.' }, { status: 400 })
  }

  if (rawScope !== undefined && rawScope !== 'date' && rawScope !== 'default') {
    return NextResponse.json(
      { error: "scope must be 'date' or 'default'." },
      { status: 400 }
    )
  }
  // No scope + no date keeps the historical behaviour (write the default).
  const scope: 'date' | 'default' =
    rawScope === 'default' ? 'default' : rawScope === 'date' ? 'date' : dateParam ? 'date' : 'default'

  if (scope === 'date' && dateParam === '') {
    return NextResponse.json(
      { error: 'A date is required when saving a per-date capacity.' },
      { status: 400 }
    )
  }
  if (dateParam && !isRealDate(dateParam)) {
    return NextResponse.json(
      { error: 'Date must be a real calendar date in YYYY-MM-DD form.' },
      { status: 400 }
    )
  }

  const capacity = parseOnlineCapacity(rawCapacity)
  if (capacity === null) {
    return NextResponse.json(
      {
        error: `Online capacity must be a whole number from 0 to ${MAX_ONLINE_CAPACITY}.`,
      },
      { status: 400 }
    )
  }

  let walkinCapacity: number | null = null
  if (rawWalkinCapacity !== undefined) {
    walkinCapacity = parseOnlineCapacity(rawWalkinCapacity)
    if (walkinCapacity === null) {
      return NextResponse.json(
        {
          error: `Walk-in capacity must be a whole number from 0 to ${MAX_ONLINE_CAPACITY}.`,
        },
        { status: 400 }
      )
    }
  }

  const date = dateParam || todayIso()

  try {
    // test_capacity_overrides is never created here: per-date capacity is
    // migration-first, and setTestCapacityForDate reports its absence as 503.
    await ensureTestCapacitiesTable()

    if (walkinCapacity === null) {
      if (scope === 'date') {
        const resolved = await getResolvedCapacityValues(date)
        walkinCapacity = resolved.walkin[label] ?? legacyDefaultWalkinCapacity(label)
      } else {
        const saved = await getWalkinTestCapacities()
        walkinCapacity = saved[label] ?? legacyDefaultWalkinCapacity(label)
      }
    }

    const ip = getClientIp(req)
    if (scope === 'date') {
      await setTestCapacityForDate(label, capacity, walkinCapacity, auth.email, date, ip)
    } else {
      await setTestCapacity(label, capacity, walkinCapacity, auth.email, ip)
    }

    const snapshot = await getCapacitySnapshot(date)
    return NextResponse.json(
      {
        ok: true,
        success: true,
        scope,
        date,
        test: snapshot.tests.find((test) => test.label === label),
        capacities: snapshot.capacities,
        walkinCapacities: snapshot.walkinCapacities,
        defaultCapacities: snapshot.defaultCapacities,
        defaultWalkinCapacities: snapshot.defaultWalkinCapacities,
        overrides: snapshot.overrides,
        overridesAvailable: snapshot.overridesAvailable,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (e) {
    // 503: the feature itself is missing, not the request. Never report a
    // per-date write as successful when it could not have been stored.
    if (e instanceof CapacityOverridesUnavailableError) {
      console.error('Per-date capacity unavailable:', e.message)
      return NextResponse.json(
        { error: e.message, code: e.code, overridesAvailable: false },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      )
    }
    console.error('Error updating test capacity:', e)
    return NextResponse.json({ error: 'Failed to update the test capacity.' }, { status: 500 })
  }
}

// DELETE /api/admin/capacities  body or query: { test_label, date }
// Removes a date's override so the test falls back to its default capacity.
// Bookings and existing appointments on that date are untouched.
export async function DELETE(req: Request) {
  const auth = await requireAdmin(req)
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const originError = crossOriginRejection(req)
  if (originError) return originError
  const limited = rateLimited(req)
  if (limited) return limited

  const url = new URL(req.url)
  let record: Record<string, unknown> = {}
  try {
    const text = await req.text()
    if (text.trim() !== '') {
      const parsed: unknown = JSON.parse(text)
      if (parsed && typeof parsed === 'object') record = parsed as Record<string, unknown>
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const rawLabel =
    record.test_label ??
    record.testLabel ??
    record.test ??
    url.searchParams.get('test_label') ??
    url.searchParams.get('test') ??
    ''
  const rawDate = record.date ?? url.searchParams.get('date') ?? ''

  if (typeof rawLabel !== 'string' || rawLabel.trim() === '') {
    return NextResponse.json({ error: 'Test label is required.' }, { status: 400 })
  }
  const label = canonicalLabel(rawLabel)
  if (!label) {
    return NextResponse.json({ error: 'Unknown laboratory test.' }, { status: 400 })
  }
  if (typeof rawDate !== 'string' || !isRealDate(rawDate.trim())) {
    return NextResponse.json(
      { error: 'Date must be a real calendar date in YYYY-MM-DD form.' },
      { status: 400 }
    )
  }
  const date = rawDate.trim()

  try {
    const removed = await clearTestCapacityOverride(label, date, auth.email, getClientIp(req))
    const snapshot = await getCapacitySnapshot(date)
    return NextResponse.json(
      {
        ok: true,
        removed,
        date,
        test: snapshot.tests.find((test) => test.label === label),
        capacities: snapshot.capacities,
        walkinCapacities: snapshot.walkinCapacities,
        overrides: snapshot.overrides,
        overridesAvailable: snapshot.overridesAvailable,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (e) {
    if (e instanceof CapacityOverridesUnavailableError) {
      console.error('Per-date capacity unavailable:', e.message)
      return NextResponse.json(
        { error: e.message, code: e.code, overridesAvailable: false },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      )
    }
    console.error('Error removing the date capacity override:', e)
    return NextResponse.json({ error: 'Failed to remove the date capacity override.' }, { status: 500 })
  }
}
