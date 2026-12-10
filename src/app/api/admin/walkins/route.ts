import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { dbRun, dbTransaction } from '@/lib/db/mysql'
import { requireAdmin } from '@/lib/auth/session'
import { validateAppointmentInput } from '@/lib/validation'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { isOnlineOnly } from '@/lib/types'
import {
  ensureTestCapacitiesTable,
  lockAndResolveCapacity,
} from '@/lib/test-capacities'
import { isMissingStatusColumn } from '@/lib/status-column'
import { isMissingSourceColumn, ensureSourceColumn } from '@/lib/source-column'
import { isMissingContactColumn, ensureContactColumn } from '@/lib/contact-column'
import { isMissingNameColumn, ensureNameColumns } from '@/lib/name-columns'
import { countBookedTestsBySource, type QuotaRow } from '@/lib/quota-count'
import { getDateBlockNote } from '@/lib/blocked-dates'
import { crossOriginRejection } from '@/lib/security/origin'

// POST /api/admin/walkins, admin only. Patient is here in person.
// No turnstile, login is enough. Walk-ins use the admin-configured
// daily walk-in capacity for each test.
export async function POST(req: Request) {
  const auth = await requireAdmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const originError = crossOriginRejection(req)
  if (originError) return originError

  const ip = getClientIp(req)
  const rl = checkRateLimit(`walkin:${ip}`, 60, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const parsed = validateAppointmentInput(body)
  if (!parsed.ok) {
    return NextResponse.json({ error: 'Validation failed.', details: parsed.errors }, { status: 400 })
  }

  // same rule as online booking: an admin-blocked date takes no new patients
  try {
    const note = await getDateBlockNote(parsed.data.appointment_date)
    if (note !== null) {
      return NextResponse.json(
        {
          error: note
            ? `${note} This date is blocked for new patients.`
            : 'This date is blocked for new patients.',
        },
        { status: 409 }
      )
    }
  } catch (e) {
    console.error('Blocked date check failed:', e)
    return NextResponse.json({ error: 'Failed to validate the appointment date.' }, { status: 500 })
  }

  // ECG cannot be walkin, online only
  const onlineOnly = parsed.data.selected_tests.filter(isOnlineOnly)
  if (onlineOnly.length > 0) {
    return NextResponse.json(
      { error: `${onlineOnly.join(', ')} is available via online booking only and cannot be registered as a walk-in.` },
      { status: 400 }
    )
  }

  try {
    await ensureTestCapacitiesTable()
    // Per-date capacity is migration-first: no runtime initialisation. The
    // booking path falls back to the test defaults when the table is absent.
  } catch (e) {
    console.error('Capacity table initialization failed:', e)
    return NextResponse.json({ error: 'Failed to validate test capacities.' }, { status: 500 })
  }

  const tests = parsed.data.selected_tests
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  const params = [
    id,
    parsed.data.patient_name,
    parsed.data.last_name,
    parsed.data.first_name,
    parsed.data.middle_name,
    parsed.data.birthdate,
    parsed.data.age,
    parsed.data.contact_number,
    parsed.data.consultation_facility,
    parsed.data.yakap_registered ? 1 : 0,
    parsed.data.yakap_facility,
    JSON.stringify(tests),
    parsed.data.appointment_date,
    createdAt,
  ]
  const legacyParams = [
    id,
    parsed.data.patient_name,
    parsed.data.age,
    parsed.data.consultation_facility,
    parsed.data.yakap_registered ? 1 : 0,
    parsed.data.yakap_facility,
    JSON.stringify(tests),
    parsed.data.appointment_date,
    createdAt,
  ]
  const insertSql = `INSERT INTO appointments
    (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number, consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date, status, source, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'walkin', ?)`

  type WalkinResult = { booked: true } | { booked: false; overLimit: string[] }

  // The capacity check and the insert share one transaction. The
  // test_capacities row is the serialisation point (locked in label order, the
  // same order the online booking path uses), so two counters registering the
  // same test at the same moment cannot both take the last walk-in slot, and a
  // walk-in cannot slip past a capacity reduction that commits mid-request.
  const runWalkin = () =>
    dbTransaction<WalkinResult>(
      async (tx) => {
        // Effective walk-in capacity for this date (override ?? default),
        // with the capacity rows locked until commit.
        const resolved = await lockAndResolveCapacity(
          tx,
          tests,
          parsed.data.appointment_date
        )

        const existing = await tx.query<QuotaRow>(
          'SELECT selected_tests, status, source FROM appointments WHERE appointment_date = ? FOR UPDATE',
          [parsed.data.appointment_date]
        )
        const split = countBookedTestsBySource(existing)

        const overLimit: string[] = []
        for (const label of tests) {
          const capacity = resolved.walkin[label] ?? 0
          const booked = split.walkin[label] || 0
          if (booked >= capacity) {
            overLimit.push(`${label} (Walk-in capacity: ${capacity}, Booked: ${booked})`)
          }
        }
        if (overLimit.length > 0) return { booked: false, overLimit }

        await tx.run(insertSql, params)
        return { booked: true }
      },
      { readCommitted: true }
    )

  const legacyInsert = () =>
    dbRun(
      `INSERT INTO appointments
        (id, patient_name, age, consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      legacyParams
    )

  let result: WalkinResult
  let deadlockRetries = 0
  let healedContact = false
  let healedName = false
  let healedSource = false
  for (;;) {
    try {
      result = await runWalkin()
      break
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''

      if (/deadlock|lock wait timeout/i.test(msg) && deadlockRetries < 3) {
        deadlockRetries += 1
        await new Promise((resolve) => setTimeout(resolve, 25 * deadlockRetries))
        continue
      }

      // Very old database: add the missing columns, then re-run the whole
      // transaction so capacity is rechecked after the schema change.
      if (isMissingContactColumn(msg) && !healedContact) {
        healedContact = true
        const healed = await ensureContactColumn()
        if (healed.ok) continue
        console.error('Walk-in registration needs contact-number migration:', healed.message)
      } else if (isMissingNameColumn(msg) && !healedName) {
        healedName = true
        const healed = await ensureNameColumns()
        if (healed.ok) continue
        console.error('Walk-in registration needs names/birthday migration:', healed.message)
      } else if (isMissingSourceColumn(msg) && !healedSource) {
        healedSource = true
        const healed = await ensureSourceColumn()
        if (healed.ok) continue
        console.error('Walk-in registration needs source migration:', healed.message)
      }

      // A database that predates status/source cannot hold the walk-in split at
      // all; keep the old behaviour there (legacy insert without them).
      if (isMissingStatusColumn(msg) || isMissingSourceColumn(msg)) {
        try {
          await legacyInsert()
          return NextResponse.json({ success: true, id }, { status: 201 })
        } catch (retryErr) {
          console.error('Walk-in insert failed (legacy retry):', retryErr)
          return NextResponse.json({ error: 'Failed to register walk-in.' }, { status: 500 })
        }
      }

      // details stay in server logs — never sent to clients
      console.error('Walk-in insert failed:', e)
      if (/CHECK|constraint/i.test(msg)) {
        return NextResponse.json({ error: 'Walk-in rejected. Please check the inputs.' }, { status: 400 })
      }
      return NextResponse.json({ error: 'Failed to register walk-in.' }, { status: 500 })
    }
  }

  if (!result.booked) {
    return NextResponse.json(
      {
        error: `Daily walk-in capacity for ${parsed.data.appointment_date} is full: ${result.overLimit.join(', ')}.`,
      },
      { status: 400 }
    )
  }

  return NextResponse.json({ success: true, id }, { status: 201 })
}
