import { NextResponse } from 'next/server'
import { dbFirst, dbTransaction, type DbTransaction } from '@/lib/db/mysql'
import { requireAdmin } from '@/lib/auth/session'
import {
  isValidUuid,
  isValidStatus,
  canTransitionStatus,
  validateAppointmentInput,
  MAX_TESTS,
} from '@/lib/validation'
import { LABORATORY_TESTS, type AppointmentStatus } from '@/lib/types'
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
import { crossOriginRejection } from '@/lib/security/origin'
import { insertAdminAudit } from '@/lib/auth/admin-accounts'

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
//
// Every transition is decided under a row lock, so a request that read the
// status seconds ago cannot act on a decision that is no longer true.
//   * ordinary transitions lock the row, re-check canTransitionStatus() on the
//     locked value and update conditionally on the state they validated;
//   * restoring a cancelled appointment additionally takes the capacity locks
//     in the same order as booking/walk-in/edit, then re-reads the row and
//     refuses the restore when the date, tests or source no longer match the
//     state the capacity locks were chosen for.
type StatusOutcome =
  | { kind: 'ok'; status: string }
  | { kind: 'notfound' }
  | { kind: 'invalid'; message: string }
  | { kind: 'stale'; message: string }
  | { kind: 'full'; message: string }
  | { kind: 'invalid-data'; message: string }

type StatusSnapshot = {
  status: string | null
  appointment_date: string
  selected_tests: string
  source: string | null
}

const STATUS_STALE_MESSAGE =
  'This appointment was changed by another request. Reload and try again.'

const CANONICAL_TESTS = new Set<string>(LABORATORY_TESTS as readonly string[])

type StoredTests = { ok: true; labels: string[] } | { ok: false; reason: string }

/**
 * Reads `appointments.selected_tests`, which the schema stores as TEXT and does
 * not validate. Fails closed: anything the booking form could not have written
 * is reported as invalid instead of being trimmed, filtered or deduplicated.
 *
 * A restore needs this list to choose which capacity rows to lock. Treating a
 * corrupt value as "no tests" would lock nothing and check nothing, so a
 * cancelled appointment could come back without consuming validated capacity.
 */
function parseStoredTestLabels(value: string): StoredTests {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return { ok: false, reason: 'not valid JSON' }
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: 'not a JSON array' }
  if (parsed.length === 0) return { ok: false, reason: 'empty test list' }
  if (parsed.length > MAX_TESTS) return { ok: false, reason: 'more tests than the booking form allows' }

  const seen = new Set<string>()
  for (const entry of parsed) {
    if (typeof entry !== 'string') return { ok: false, reason: 'a test label is not text' }
    if (!CANONICAL_TESTS.has(entry)) return { ok: false, reason: 'an unknown test label' }
    if (seen.has(entry)) return { ok: false, reason: 'a duplicated test label' }
    seen.add(entry)
  }
  return { ok: true, labels: parsed as string[] }
}

function lockStatusRow(tx: DbTransaction, id: string): Promise<StatusSnapshot | null> {
  return tx.first<StatusSnapshot>(
    'SELECT status, appointment_date, selected_tests, source FROM appointments WHERE id = ? FOR UPDATE',
    [id]
  )
}

async function applyStatusChange(
  id: string,
  status: AppointmentStatus,
  actor: string,
  ipAddress: string
): Promise<StatusOutcome> {
  // Unlocked snapshot. It chooses the LOCK ORDER only; every branch below
  // re-reads the row with FOR UPDATE and refuses to act if it moved.
  const snapshot = await dbFirst<StatusSnapshot>(
    'SELECT status, appointment_date, selected_tests, source FROM appointments WHERE id = ?',
    [id]
  )
  if (!snapshot) return { kind: 'notfound' }
  const observed = snapshot.status ?? 'pending'

  // Same status is idempotent: no write, but still confirm the row did not move.
  if (observed === status) {
    return dbTransaction<StatusOutcome>(async (tx) => {
      const row = await lockStatusRow(tx, id)
      if (!row) return { kind: 'notfound' }
      if ((row.status ?? 'pending') !== observed) return { kind: 'stale', message: STATUS_STALE_MESSAGE }
      return { kind: 'ok', status }
    }, { readCommitted: true })
  }

  if (!canTransitionStatus(observed, status)) {
    return { kind: 'invalid', message: `Status cannot change from '${observed}' to '${status}'.` }
  }

  const restoring = observed === 'cancelled' && status !== 'cancelled'
  if (!restoring) {
    return dbTransaction<StatusOutcome>(async (tx) => {
      const row = await lockStatusRow(tx, id)
      if (!row) return { kind: 'notfound' }
      const current = row.status ?? 'pending'
      // The snapshot is what chose this lock order; if the locked row disagrees
      // the request is stale and must be retried from a fresh read.
      if (current !== observed) return { kind: 'stale', message: STATUS_STALE_MESSAGE }
      if (!canTransitionStatus(current, status)) {
        return { kind: 'invalid', message: `Status cannot change from '${current}' to '${status}'.` }
      }
      const changed = await tx.run(
        'UPDATE appointments SET status = ? WHERE id = ? AND status <=> ?',
        [status, id, row.status]
      )
      if (changed === 0) return { kind: 'stale', message: STATUS_STALE_MESSAGE }
      // Audit joins the transition, so a status can never change unlogged.
      // The appointment id and the two statuses only: no patient data.
      await insertAdminAudit(tx, actor, 'appointment.status_changed', '', `id=${id} from=${current} to=${status}`, ipAddress)
      return { kind: 'ok', status }
    }, { readCommitted: true })
  }

  // Restoration. Any other writer that can move this row (booking a new date
  // for it, editing it) takes the capacity locks first, so this path must too:
  // capacity rows (sorted by label) -> the date's appointment rows -> the row.
  //
  // The stored tests decide which capacity rows are locked, so they are checked
  // before a single lock is taken: a corrupt list must not restore anything.
  const storedTests = parseStoredTestLabels(snapshot.selected_tests)
  if (!storedTests.ok) {
    return {
      kind: 'invalid-data',
      message:
        "This appointment's stored test selection is invalid, so it cannot be restored. Correct the record first.",
    }
  }
  const lockedDate = snapshot.appointment_date
  const lockedTests = storedTests.labels
  const lockedSource = snapshot.source ?? null

  return dbTransaction<StatusOutcome>(async (tx) => {
    const resolved = await lockAndResolveCapacity(tx, lockedTests, lockedDate)
    const rows = await tx.query<CountingRow>(
      'SELECT id, selected_tests, status, source FROM appointments WHERE appointment_date = ? FOR UPDATE',
      [lockedDate]
    )
    const row = await lockStatusRow(tx, id)
    if (!row) return { kind: 'notfound' }

    // The row must still be exactly the state the capacity locks were taken for.
    if ((row.status ?? 'pending') !== 'cancelled') return { kind: 'stale', message: STATUS_STALE_MESSAGE }
    if (
      row.appointment_date !== lockedDate ||
      row.selected_tests !== snapshot.selected_tests ||
      (row.source ?? null) !== lockedSource
    ) {
      return { kind: 'stale', message: STATUS_STALE_MESSAGE }
    }

    // Count from the rows locked above, excluding this appointment, using the
    // state that was just verified rather than the stale snapshot.
    const split = countBookedTestsBySource(rows.filter((candidate) => candidate.id !== id))
    const bucket = bucketOf(row.source)
    const counts = bucket === 'walkin' ? split.walkin : split.online
    const overLimit: string[] = []
    for (const label of storedTests.labels) {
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
        message: `Cannot restore this appointment: ${overLimit.join(', ')} ${
          overLimit.length === 1 ? 'is' : 'are'
        } full on ${lockedDate}.`,
      }
    }

    const changed = await tx.run(
      "UPDATE appointments SET status = ? WHERE id = ? AND status = 'cancelled'",
      [status, id]
    )
    if (changed === 0) return { kind: 'stale', message: STATUS_STALE_MESSAGE }
    await insertAdminAudit(tx, actor, 'appointment.restored', '', `id=${id} date=${lockedDate} to=${status}`, ipAddress)
    return { kind: 'ok', status }
  }, { readCommitted: true })
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin(req)
  if ('error' in auth) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }
  const originError = crossOriginRejection(req)
  if (originError) return originError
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

  // The legacy database without a status column is healed once, then the same
  // locked state machine runs: healing never bypasses the transition checks.
  let outcome: StatusOutcome | null = null
  let healed = false
  for (;;) {
    try {
      outcome = await applyStatusChange(id, status, auth.email, ip)
      break
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''
      if (!healed && isMissingStatusColumn(msg)) {
        healed = true
        const result = await ensureStatusColumn()
        if (result.ok) continue
        console.error('Admin status update needs the status-column migration:', result.message)
      }
      console.error('Admin status update failed:', e)
      return NextResponse.json({ error: 'Failed to update status.' }, { status: 500 })
    }
  }

  if (outcome.kind === 'ok') return NextResponse.json({ ok: true, status: outcome.status })
  if (outcome.kind === 'notfound') {
    return NextResponse.json({ error: 'Appointment not found.' }, { status: 404 })
  }
  // invalid-data is a conflict with the stored state, reported like the other
  // refusals: the appointment stays exactly as it is.
  return NextResponse.json({ error: outcome.message }, { status: 409 })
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
  const originError = crossOriginRejection(req)
  if (originError) return originError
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
      // Unlocked snapshot: tells us whether this edit changes the load at all,
      // and which categories of data the operator actually changed (for the
      // audit row, which never stores the values themselves for patient data).
      const snapshot = await tx.first<{
        appointment_date: string
        selected_tests: string
        source: string | null
        patient_name: string
        last_name: string
        first_name: string
        middle_name: string
        birthdate: string
        age: number | string
        contact_number: string
        consultation_facility: string
        yakap_registered: number | string
        yakap_facility: string | null
      }>(
        `SELECT appointment_date, selected_tests, source, patient_name, last_name, first_name,
                middle_name, birthdate, age, contact_number, consultation_facility,
                yakap_registered, yakap_facility
         FROM appointments WHERE id = ?`,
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
      // Compared field by field rather than trusting the payload: the caller
      // always submits the whole record, so an unchanged save must not be
      // logged as a patient-data change.
      const patientChanged =
        snapshot.patient_name !== parsed.data.patient_name ||
        snapshot.last_name !== parsed.data.last_name ||
        snapshot.first_name !== parsed.data.first_name ||
        snapshot.middle_name !== parsed.data.middle_name ||
        snapshot.birthdate !== parsed.data.birthdate ||
        Number(snapshot.age) !== Number(parsed.data.age) ||
        snapshot.contact_number !== parsed.data.contact_number ||
        snapshot.consultation_facility !== parsed.data.consultation_facility ||
        Number(snapshot.yakap_registered) !== (parsed.data.yakap_registered ? 1 : 0) ||
        (snapshot.yakap_facility ?? null) !== (parsed.data.yakap_facility ?? null)

      // Categories and dates/tests only. Never a name, birthdate, contact
      // number, YAKAP flag or any other patient identifier.
      const editAuditDetails = () => {
        const categories = [
          ...(patientChanged ? ['patient'] : []),
          ...(dateChanged ? ['date'] : []),
          ...(testsChanged ? ['tests'] : []),
        ]
        return [
          `id=${id}`,
          `fields=${categories.length > 0 ? categories.join(',') : 'none'}`,
          ...(dateChanged ? [`from_date=${snapshot.appointment_date}`, `to_date=${targetDate}`] : []),
          ...(testsChanged ? [`from_tests=${currentTests.join(',')}`, `to_tests=${targetTests.join(',')}`] : []),
        ].join(' ')
      }

      // Patient-information edits only: no capacity is added, so no capacity
      // locks are needed. The WHERE clause still refuses to overwrite a row
      // that another request moved in the meantime.
      if (!dateChanged && !testsChanged) {
        const changed = await tx.run(
          `${updateSql} AND appointment_date = ? AND selected_tests = ?`,
          [...updateParams, snapshot.appointment_date, snapshot.selected_tests]
        )
        if (changed === 0) return { kind: 'conflict' }
        // Same transaction: a failed audit rolls the edit back.
        await insertAdminAudit(tx, auth.email, 'appointment.updated', '', editAuditDetails(), ip)
        return { kind: 'ok' }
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
      if (changed === 0) return { kind: 'notfound' }
      await insertAdminAudit(tx, auth.email, 'appointment.updated', '', editAuditDetails(), ip)
      return { kind: 'ok' }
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
  const originError = crossOriginRejection(req)
  if (originError) return originError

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
    await dbTransaction(
      async (tx) => {
        const row = await tx.first<{ appointment_date: string; status: string | null }>(
          'SELECT appointment_date, status FROM appointments WHERE id = ? FOR UPDATE',
          [id]
        )
        const removed = await tx.run('DELETE FROM appointments WHERE id = ?', [id])
        if (removed === 0) return
        // Id and date only: never the patient's name or contact details.
        await insertAdminAudit(
          tx,
          auth.email,
          'appointment.deleted',
          '',
          `id=${id} date=${row?.appointment_date ?? 'unknown'} status=${row?.status ?? 'unknown'}`,
          ip
        )
      },
      { readCommitted: true }
    )
  } catch (e) {
    console.error('Admin delete failed:', e)
    return NextResponse.json({ error: 'Failed to delete appointment.' }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}
