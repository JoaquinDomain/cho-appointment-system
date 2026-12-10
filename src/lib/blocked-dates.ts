// Admin-managed closure dates: no new online booking or walk-in on a blocked
// day. Weekends and PH holidays are separate static rules, see
// dates/holidays.ts — those are never stored here. Existing appointments on a
// blocked date are left alone; only new ones are refused.
// Server-only — do not import from client components.
import { dbFirst, dbQuery, dbRun, dbTransaction } from './db/mysql'
import { insertAdminAudit } from './auth/admin-accounts'

export const MAX_NOTE_LENGTH = 160

export type BlockedDateInfo = { blocked: true; note: string }

let ensured = false

/** Same DDL as mysql/schema.sql. Runs once per process, on first use. */
export async function ensureBlockedDatesTable(): Promise<void> {
  if (ensured) return
  await dbRun(
    `CREATE TABLE IF NOT EXISTS blocked_dates (
      blocked_date VARCHAR(10) NOT NULL,
      note VARCHAR(160) NOT NULL DEFAULT '',
      created_at VARCHAR(32) NOT NULL,
      created_by VARCHAR(254) NOT NULL DEFAULT '',
      PRIMARY KEY (blocked_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
  )
  ensured = true
}

function isMissingTable(msg: string): boolean {
  return /blocked_dates.*doesn't exist|doesn't exist.*blocked_dates/i.test(msg)
}

// ensure the table, then run the query once more if it was missing
async function withTable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (!isMissingTable(msg)) throw e
    await ensureBlockedDatesTable()
    return run()
  }
}

type Row = { blocked_date: string; note: string }

/** Every blocked date → note (empty string when the admin left it blank). */
export async function getBlockedDates(): Promise<Map<string, string>> {
  const rows = await withTable(() =>
    dbQuery<Row>('SELECT blocked_date, note FROM blocked_dates ORDER BY blocked_date')
  )
  return new Map(rows.map((r) => [r.blocked_date, r.note || '']))
}

/** null when the date is open, otherwise the note the admin left. */
export async function getDateBlockNote(date: string): Promise<string | null> {
  await ensureBlockedDatesTable()
  const row = await dbFirst<{ note: string }>('SELECT note FROM blocked_dates WHERE blocked_date = ?', [
    date,
  ])
  return row ? row.note || '' : null
}

/**
 * Blocks a date. Re-blocking replaces the NOTE only: the original created_at /
 * created_by are the record of who first closed the day and are never
 * overwritten by a later edit. The change and its audit row commit together.
 */
export async function blockDate(
  date: string,
  note: string,
  email: string,
  ipAddress = ''
): Promise<{ created: boolean; previousNote: string | null }> {
  await ensureBlockedDatesTable()
  return dbTransaction(
    async (tx) => {
      const before = await tx.first<{ note: string }>(
        'SELECT note FROM blocked_dates WHERE blocked_date = ? FOR UPDATE',
        [date]
      )
      await tx.run(
        `INSERT INTO blocked_dates (blocked_date, note, created_at, created_by)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE note = VALUES(note)`,
        [date, note, new Date().toISOString(), email]
      )
      // Never patient data: the date and the operator's note only.
      const details = before
        ? `date=${date} previous_note=${(before.note || '').slice(0, 120)} note=${note.slice(0, 120)}`
        : `date=${date} note=${note.slice(0, 120)}`
      await insertAdminAudit(
        tx,
        email,
        before ? 'blocked_date.note_updated' : 'blocked_date.created',
        '',
        details,
        ipAddress
      )
      return { created: !before, previousNote: before ? before.note : null }
    },
    { readCommitted: true }
  )
}

/**
 * Removes a block and records who removed it. Returns how many rows were
 * deleted. A failed audit write rolls the delete back.
 */
export async function unblockDate(date: string, email = '', ipAddress = ''): Promise<number> {
  await ensureBlockedDatesTable()
  return dbTransaction(
    async (tx) => {
      const before = await tx.first<{ note: string; created_by: string }>(
        'SELECT note, created_by FROM blocked_dates WHERE blocked_date = ? FOR UPDATE',
        [date]
      )
      const removed = await tx.run('DELETE FROM blocked_dates WHERE blocked_date = ?', [date])
      if (removed > 0 && email) {
        await insertAdminAudit(
          tx,
          email,
          'blocked_date.removed',
          '',
          `date=${date} note=${(before?.note || '').slice(0, 120)} created_by=${before?.created_by || ''}`,
          ipAddress
        )
      }
      return removed
    },
    { readCommitted: true }
  )
}

/** Appointments still on the books for that day (cancelled ones do not count). */
export async function countAppointmentsOn(date: string): Promise<number> {
  const row = await dbFirst<{ c: number }>(
    "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
    [date]
  )
  return Number(row?.c ?? 0)
}

/** Blocked dates with their existing-appointment counts, for the admin list. */
export async function listBlockedWithCounts(): Promise<
  Array<{ date: string; note: string; appointments: number }>
> {
  const map = await getBlockedDates()
  const dates = [...map.keys()]
  const counts = new Map<string, number>()
  if (dates.length > 0) {
    const placeholders = dates.map(() => '?').join(', ')
    const rows = await dbQuery<{ appointment_date: string; c: number }>(
      `SELECT appointment_date, COUNT(*) AS c FROM appointments
       WHERE status <> 'cancelled' AND appointment_date IN (${placeholders})
       GROUP BY appointment_date`,
      dates
    )
    for (const r of rows) counts.set(r.appointment_date, Number(r.c))
  }
  return dates.map((date) => ({ date, note: map.get(date) || '', appointments: counts.get(date) ?? 0 }))
}
