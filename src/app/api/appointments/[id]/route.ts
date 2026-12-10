import { NextResponse } from 'next/server'
import { dbFirst, dbRun, dbTransaction } from '@/lib/db/mysql'
import { requireAdmin } from '@/lib/auth/session'
import { isValidUuid, isValidStatus, canTransitionStatus, validateAppointmentInput } from '@/lib/validation'
import { checkRateLimit, getClientIp } from '@/lib/security/rate-limit'
import { mapAppointmentRow, type AppointmentRow } from '@/lib/appointments'
import { ensureStatusColumn, isMissingStatusColumn } from '@/lib/status-column'
import { isMissingContactColumn, ensureContactColumn } from '@/lib/contact-column'
import { isMissingNameColumn, ensureNameColumns } from '@/lib/name-columns'
import {
  ensureTestCapacitiesTable,
  lockAndResolveCapacity,
} from '@/lib/test-capacities'
import { countBookedTestsBySource, type QuotaRow } from '@/lib/quota-count'
import { getDateBlockNote } from '@/lib/blocked-dates'

// Rows that count against a date's capacity. Selecting `id` lets a caller
// exclude the appointment being edited from its own count.
type CountingRow = QuotaRow & { id: string }

function sameTests(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const left = [...a].sort()
  const right = [...b].sort()
  return left.every((value, index) => value === right[index])
}

function bucketOf(source: string | null | undefined): 'online' | 'walkin' {
  return typeof source === 'string' && source.trim().toLowerCase() === 'walkin'
    ? 'walkin'
    : 'online'
}

// GET one record for admin (used by QR scan).
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(_req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const { id } = await params
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Invalid appointment ID.' }, { status: 400 })
  }

  let row: AppointmentRow | null
  try {
    row = await dbFirst<AppointmentRow>('SELECT * FROM appointments WHERE id = ?', [id])
  } catch (e) {
    console.error('Admin lookup failed:', e)
    return NextResponse.json({ error: 'Lookup failed.' }, { status: 500 })
  }
  if (!row) return NextResponse.json({ error: 'Appointment not found.' }, { status: 404 })
  return NextResponse.json({ data: mapAppointmentRow(row) })
}

// PATCH status only: { status }
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const ip = getClientIp(req)
  const rl = checkRateLimit(`admin-edit:${ip}`, 60, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }
  const { id } = await params
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Invalid appointment ID.' }, { status: 400 })
  }
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }
  const status = (body as Record<string, unknown>)?.status
  if (!isValidStatus(status)) {
    return NextResponse.json({ error: 'Invalid status.' }, { status: 400 })
  }

  // light state machine: no arbitrary jumps (same status is always allowed)
  let currentStatus: string | null = null
  let current: { appointment_date: string; selected_tests: string; source: string | null } | null = null
  try {
    const row = await dbFirst<{
      status: string
      appointment_date: string
      selected_tests: string
      source: string | null
    }>(
      'SELECT status, appointment_date, selected_tests, source FROM appointments WHERE id = ?',
      [id]
    )
    if (!row) return NextResponse.json({ error: 'Appointment not found.' }, { status: 404 })
    currentStatus = row.status ?? 'pending'
    current = {
      appointment_date: row.appointment_date,
      selected_tests: row.selected_tests,
      source: row.source ?? null,
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (isMissingStatusColumn(msg)) {
      // legacy DB without status column: heal, then allow the update
      await ensureStatusColumn()
    } else {
      console.error('Admin status pre-check failed:', e)
      return NextResponse.json({ error: 'Failed to update status.' }, { status: 500 })
    }
  }
  if (currentStatus !== null && !canTransitionStatus(currentStatus, status)) {
    return NextResponse.json(
      { error: `Status cannot change from '${currentStatus}' to '${status}'.` },
      { status: 409 }
    )
  }

  // Restoring a cancelled appointment puts it back into the counted total, so
  // the capacity it would consume must still be free. Cancelling (and every
  // other transition that stays counted) releases or keeps the same load and
  // needs no check.
  const restoring = currentStatus === 'cancelled' && status !== 'cancelled' && current !== null
  if (restoring && current) {
    let tests: string[] = []
    try {
      const parsedTests: unknown = JSON.parse(current.selected_tests)
      if (Array.isArray(parsedTests)) {
        tests = parsedTests.filter((value): value is string => typeof value === 'string')
      }
    } catch {
      tests = []
    }

    let outcome: { ok: true } | { ok: false; overLimit: string[] }
    try {
      await ensureTestCapacitiesTable()
      outcome = await dbTransaction(async (tx) => {
        // Locks first (same order as booking), then the date's rows.
        const resolved = await lockAndResolveCapacity(tx, tests, current!.appointment_date)
        const rows = await tx.query<CountingRow>(
          'SELECT id, selected_tests, status, source FROM appointments WHERE appointment_date = ? FOR UPDATE',
          [current!.appointment_date]
        )
        const split = countBookedTestsBySource(rows.filter((row) => row.id !== id))
        const bucket = bucketOf(current!.source)
        const counts = bucket === 'walkin' ? split.walkin : split.online
        const overLimit: string[] = []
        for (const label of tests) {
          const capacity = resolved[bucket][label] ?? 0
          const booked = counts[label] || 0
          if (booked >= capacity) {
            overLimit.push(
              `${label} (${bucket === 'walkin' ? 'Walk-in' : 'Online'} capacity: ${capacity}, Booked: ${booked})`
            )
          }
        }
        if (overLimit.length > 0) return { ok: false, overLimit }
        await tx.run('UPDATE appointments SET status = ? WHERE id = ?', [status, id])
        return { ok: true }
      }, { readCommitted: true })
    } catch (e) {
      console.error('Admin status restore failed:', e)
      return NextResponse.json({ error: 'Failed to update status.' }, { status: 500 })
    }

    if (!outcome.ok) {
      return NextResponse.json(
        {
          error: `Cannot restore this appointment: ${outcome.overLimit.join(', ')} ${
            outcome.overLimit.length === 1 ? 'is' : 'are'
          } full on ${current.appointment_date}.`,
        },
        { status: 409 }
      )
    }
    return NextResponse.json({ ok: true, status })
  }

  try {
    const changed = await dbRun('UPDATE appointments SET status = ? WHERE id = ?', [status, id])
    if (changed === 0) return NextResponse.json({ error: 'Appointment not found.' }, { status: 404 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    // old db has no status column, add it then try once
    if (isMissingStatusColumn(msg)) {
      const healed = await ensureStatusColumn()
      if (healed.ok) {
        try {
          const changed = await dbRun('UPDATE appointments SET status = ? WHERE id = ?', [status, id])
          if (changed === 0) return NextResponse.json({ error: 'Appointment not found.' }, { status: 404 })
        } catch (retryErr) {
          console.error('Admin status update failed (post-migration retry):', retryErr)
          return NextResponse.json({ error: 'Failed to update status.' }, { status: 500 })
        }
      } else {
        console.error('Admin status update failed (migration needed):', e, healed.message)
        return NextResponse.json({ error: 'Failed to update status.' }, { status: 500 })
      }
    } else {
      console.error('Admin status update failed:', e)
      return NextResponse.json({ error: 'Failed to update status.' }, { status: 500 })
    }
  }
  return NextResponse.json({ ok: true, status })
}

type EditOutcome =
  | { kind: 'ok' }
  | { kind: 'notfound' }
  | { kind: 'blocked'; message: string }
  | { kind: 'full'; message: string }
  | { kind: 'conflict' }

// PUT full edit, admin only. Patient details can always be corrected, but a
// change of date or tests is a new load on that date's capacity and must pass
// the same rules as a new booking.
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const ip = getClientIp(req)
  const rl = checkRateLimit(`admin-edit:${ip}`, 60, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }
  const { id } = await params
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Invalid appointment ID.' }, { status: 400 })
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

  const targetTests = parsed.data.selected_tests
  const targetDate = parsed.data.appointment_date

  const updateParams = [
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
    JSON.stringify(targetTests),
    targetDate,
    id,
  ]
  const updateSql = `UPDATE appointments SET patient_name = ?, last_name = ?, first_name = ?, middle_name = ?, birthdate = ?, age = ?, contact_number = ?, consultation_facility = ?,
        yakap_registered = ?, yakap_facility = ?, selected_tests = ?, appointment_date = ? WHERE id = ?`

  const editOnce = (): Promise<EditOutcome> =>
    dbTransaction<EditOutcome>(async (tx) => {
      // Unlocked snapshot: tells us whether this edit changes the load at all.
      const snapshot = await tx.first<{
        appointment_date: string
        selected_tests: string
        source: string | null
      }>(
        'SELECT appointment_date, selected_tests, source FROM appointments WHERE id = ?',
        [id]
      )
      if (!snapshot) return { kind: 'notfound' }

      let currentTests: string[] = []
      try {
        const value: unknown = JSON.parse(snapshot.selected_tests)
        if (Array.isArray(value)) {
          currentTests = value.filter((test): test is string => typeof test === 'string')
        }
      } catch {
        currentTests = []
      }

      const dateChanged = snapshot.appointment_date !== targetDate
      const testsChanged = !sameTests(currentTests, targetTests)

      // Patient-information edits only: no capacity is added, so no capacity
      // locks are needed. The WHERE clause still refuses to overwrite a row
      // that another request moved in the meantime.
      if (!dateChanged && !testsChanged) {
        const changed = await tx.run(
          `${updateSql} AND appointment_date = ? AND selected_tests = ?`,
          [...updateParams, snapshot.appointment_date, snapshot.selected_tests]
        )
        return changed === 0 ? { kind: 'conflict' } : { kind: 'ok' }
      }

      // A date move into an admin-blocked day is refused, exactly like a new
      // booking. (An appointment already sitting on a now-blocked day can still
      // be edited in place: the block only stops new patients.)
      if (dateChanged) {
        const note = await getDateBlockNote(targetDate)
        if (note !== null) {
          return {
            kind: 'blocked',
            message: note
              ? `Cannot move this appointment to ${targetDate}: ${note}`
              : `Cannot move this appointment to ${targetDate}: the date is blocked for new patients.`,
          }
        }
      }

      // Only genuinely added load is checked: a date move adds every test to
      // the new date, while an in-place test change only adds the new labels.
      const addedTests = dateChanged
        ? targetTests
        : targetTests.filter((label) => !currentTests.includes(label))

      // Lock order: capacity rows (by label), then the target date's rows, then
      // the row itself. Every other writer uses the same order.
      const bucket = bucketOf(snapshot.source)
      const resolved = await lockAndResolveCapacity(tx, targetTests, targetDate)
      const rows = await tx.query<CountingRow>(
        'SELECT id, selected_tests, status, source FROM appointments WHERE appointment_date = ? FOR UPDATE',
        [targetDate]
      )
      const split = countBookedTestsBySource(rows.filter((row) => row.id !== id))
      const counts = bucket === 'walkin' ? split.walkin : split.online

      const overLimit: string[] = []
      for (const label of addedTests) {
        const capacity = resolved[bucket][label] ?? 0
        const booked = counts[label] || 0
        if (booked >= capacity) {
          overLimit.push(
            `${label} (${bucket === 'walkin' ? 'Walk-in' : 'Online'} capacity: ${capacity}, Booked: ${booked})`
          )
        }
      }
      if (overLimit.length > 0) {
        return {
          kind: 'full',
          message: `Cannot move this appointment to ${targetDate}: ${overLimit.join(', ')} ${
            overLimit.length === 1 ? 'is' : 'are'
          } full.`,
        }
      }

      // Re-read under lock: if another request changed the row between the
      // snapshot and the locks, this edit is stale and must be retried.
      const fresh = await tx.first<{ appointment_date: string; selected_tests: string }>(
        'SELECT appointment_date, selected_tests FROM appointments WHERE id = ? FOR UPDATE',
        [id]
      )
      if (
        !fresh ||
        fresh.appointment_date !== snapshot.appointment_date ||
        fresh.selected_tests !== snapshot.selected_tests
      ) {
        return { kind: 'conflict' }
      }

      const changed = await tx.run(updateSql, updateParams)
      return changed === 0 ? { kind: 'notfound' } : { kind: 'ok' }
    }, { readCommitted: true })

  const respond = (outcome: EditOutcome) => {
    if (outcome.kind === 'ok') return NextResponse.json({ ok: true })
    if (outcome.kind === 'notfound') {
      return NextResponse.json({ error: 'Appointment not found.' }, { status: 404 })
    }
    if (outcome.kind === 'conflict') {
      return NextResponse.json(
        { error: 'This appointment was changed by another request. Reload and try again.' },
        { status: 409 }
      )
    }
    return NextResponse.json({ error: outcome.message }, { status: 409 })
  }

  try {
    await ensureTestCapacitiesTable()
  } catch (e) {
    console.error('Capacity table initialization failed:', e)
    return NextResponse.json({ error: 'Failed to validate test capacities.' }, { status: 500 })
  }

  let outcome: EditOutcome
  let healed = false
  for (;;) {
    try {
      outcome = await editOnce()
      break
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''
      if (!healed && isMissingContactColumn(msg)) {
        healed = true
        const result = await ensureContactColumn()
        if (result.ok) continue
        console.error('Admin edit needs contact-number migration:', result.message)
      } else if (!healed && isMissingNameColumn(msg)) {
        healed = true
        const result = await ensureNameColumns()
        if (result.ok) continue
        console.error('Admin edit needs names/birthday migration:', result.message)
      }
      console.error('Admin edit failed:', e)
      return NextResponse.json({ error: 'Failed to update appointment.' }, { status: 500 })
    }
  }

  return respond(outcome)
}

// DELETE one record, admin only.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  const ip = getClientIp(req)
  const rl = checkRateLimit(`admin-delete:${ip}`, 30, 60 * 1000)
  if (!rl.allowed) {
    return NextResponse.json({ error: 'Too many requests.' }, { status: 429 })
  }

  const { id } = await params
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Invalid appointment ID.' }, { status: 400 })
  }

  try {
    await dbRun('DELETE FROM appointments WHERE id = ?', [id])
  } catch (e) {
    console.error('Admin delete failed:', e)
    return NextResponse.json({ error: 'Failed to delete appointment.' }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}
