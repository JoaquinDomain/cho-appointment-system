// Admin-managed daily online and walk-in capacity for every laboratory test.
// Server-only: the browser gets capacity numbers through the public quota API
// and never talks to MySQL directly.
//
// Two layers:
//   * test_capacities          - the default capacity for a test (all dates)
//   * test_capacity_overrides  - an optional capacity for ONE test on ONE date
// Resolution is always: override(test, date) ?? default(test). A date without
// an override therefore inherits the default, so applying the migration never
// changes the effective capacity of any existing date.
import { dbQuery, dbRun, dbTransaction, type DbTransaction } from './db/mysql'
import { insertAdminAudit } from './auth/admin-accounts'
import { isCreatePrivilegeDenied, isNoSuchTableError } from './db/db-errors'
import { countBookedTestsBySource } from './quota-count'
import { fetchQuotaRowsForDate } from './quota-rows'
import {
  LABORATORY_TESTS,
  MAX_ONLINE_CAPACITY,
  TEST_CONFIG,
  onlineLimitForTest,
} from './types'

export interface TestCapacityRow {
  test_label: string
  max_online_capacity: number | string
  max_walkin_capacity: number | string
}

export interface CapacityTestSummary {
  label: string
  maxOnlineCapacity: number
  maxWalkinCapacity: number
  counted: number
  available: number
  walkin: number
  walkinAvailable: number
  total: number
  /** true when this test's capacity on this date comes from an override row */
  overridden: boolean
  /** the test-level default, shown next to an override so admins can compare */
  defaultOnlineCapacity: number
  defaultWalkinCapacity: number
}

export interface CapacitySnapshot {
  date: string
  /**
   * Whether the per-date override table is actually reachable right now.
   * Deliberately probed, not taken from the in-memory cache: the table can be
   * dropped after a successful CREATE, and reporting "no overrides" for a
   * missing table would read as "this date uses the defaults".
   */
  overridesAvailable: boolean
  tests: CapacityTestSummary[]
  capacities: Record<string, number>
  walkinCapacities: Record<string, number>
  defaultCapacities: Record<string, number>
  defaultWalkinCapacities: Record<string, number>
  /** labels that have an override row for this date */
  overrides: string[]
  counts: Record<string, number>
  walkinCounts: Record<string, number>
  totalCounts: Record<string, number>
  available: Record<string, number>
  walkinAvailable: Record<string, number>
}

interface TestCapacityValues {
  online: Record<string, number>
  walkin: Record<string, number>
}

export interface ResolvedCapacityValues {
  online: Record<string, number>
  walkin: Record<string, number>
  overridden: Record<string, boolean>
}

let ensured = false

/**
 * Per-date capacity could not be read or written because the override table is
 * not there. Callers turn this into HTTP 503 instead of a silent no-op.
 */
export class CapacityOverridesUnavailableError extends Error {
  readonly code = 'CAPACITY_OVERRIDES_UNAVAILABLE'
  constructor(message: string) {
    super(message)
    this.name = 'CapacityOverridesUnavailableError'
  }
}

const OVERRIDES_HINT =
  'Apply mysql/migrate_test_capacity_overrides.sql. Test-level default capacities are still in effect.'

/**
 * The previous online share is used only to seed a test that does not have a
 * saved capacity yet. Once the row exists, MySQL is the sole source of truth.
 */
export function legacyDefaultOnlineCapacity(label: string): number {
  const config = Object.values(TEST_CONFIG).find((t) => t.label === label)
  return config ? onlineLimitForTest(config.limit, label) : 0
}

/**
 * The previous walk-in share (the held-back half of the old hardcoded limit)
 * is used only to seed tests that have no saved walk-in capacity yet.
 */
export function legacyDefaultWalkinCapacity(label: string): number {
  const config = Object.values(TEST_CONFIG).find((t) => t.label === label)
  if (!config) return 0
  return Math.max(0, config.limit - onlineLimitForTest(config.limit, label))
}

function storedCapacity(value: unknown): number {
  const parsed = Number(value)
  // Fail closed (0) if a legacy/corrupt row is unreadable rather than
  // silently allowing bookings above an unknown capacity.
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_ONLINE_CAPACITY
    ? parsed
    : 0
}

function isMissingWalkinCapacityColumn(msg: string): boolean {
  return (
    /unknown\s+column\s+'max_walkin_capacity'/i.test(msg) ||
    /no\s+(such\s+column|column named)\s*:?\s*max_walkin_capacity/i.test(msg)
  )
}

function isMissingOverridesTable(msg: string): boolean {
  return /test_capacity_overrides.*(doesn't exist|not exist)|(doesn't exist|not exist).*test_capacity_overrides/i.test(
    msg
  )
}

/** Adds the walk-in column to databases created before this feature. */
async function ensureWalkinCapacityColumn(): Promise<void> {
  try {
    await dbQuery('SELECT max_walkin_capacity FROM test_capacities LIMIT 0')
    return
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (!isMissingWalkinCapacityColumn(msg)) throw e
  }

  console.warn(
    'test_capacities.max_walkin_capacity column missing - auto-applying migration. ' +
      'Equivalent manual step: mysql < ./mysql/migrate_test_capacities.sql'
  )
  try {
    await dbRun(
      'ALTER TABLE test_capacities ADD COLUMN max_walkin_capacity INT UNSIGNED NOT NULL DEFAULT 0 AFTER max_online_capacity'
    )
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (!/duplicate column/i.test(msg)) throw e
  }

  // Existing rows predate the column, so seed the previous walk-in share.
  for (const label of LABORATORY_TESTS) {
    await dbRun(
      'UPDATE test_capacities SET max_walkin_capacity = ? WHERE test_label = ?',
      [legacyDefaultWalkinCapacity(label), label]
    )
  }
}

/** Local calendar date, matching the date picker on the admin/patient UI. */
export function todayIso(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Fails with an actionable message when a required table has not been migrated. */
async function requireTable(table: string, hint: string): Promise<void> {
  try {
    await dbQuery(`SELECT 1 FROM ${table} LIMIT 0`)
  } catch (e) {
    if (isNoSuchTableError(e, table)) {
      throw new Error(`The ${table} table is missing. ${hint}`)
    }
    throw e
  }
}

/**
 * Creates the default-capacity table and inserts any missing rows.
 *
 * `test_capacity_overrides` is NOT part of this: per-date capacity is
 * migration-first (mysql/migrate_test_capacity_overrides.sql). This table keeps
 * its historical behaviour for databases that predate it, but a deployment that
 * runs the app account without CREATE is fine as long as the table is there.
 */
export async function ensureTestCapacitiesTable(): Promise<void> {
  if (ensured) return
  try {
    await dbRun(
      `CREATE TABLE IF NOT EXISTS test_capacities (
        test_label VARCHAR(120) NOT NULL,
        max_online_capacity INT UNSIGNED NOT NULL,
        max_walkin_capacity INT UNSIGNED NOT NULL,
        updated_at VARCHAR(32) NOT NULL,
        updated_by VARCHAR(254) NOT NULL DEFAULT '',
        PRIMARY KEY (test_label),
        CONSTRAINT chk_test_capacities_max
          CHECK (max_online_capacity BETWEEN 0 AND ${MAX_ONLINE_CAPACITY}),
        CONSTRAINT chk_test_capacities_walkin
          CHECK (max_walkin_capacity BETWEEN 0 AND ${MAX_ONLINE_CAPACITY})
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
    )
  } catch (e) {
    // Migration-first deployment: the runtime account has no CREATE privilege.
    // If the table is already provisioned, that is all this step needed.
    if (!isCreatePrivilegeDenied(e)) throw e
    await requireTable(
      'test_capacities',
      'Apply mysql/schema.sql (fresh install) or mysql/migrate_test_capacities.sql (existing install) with a DBA account.'
    )
  }

  await ensureWalkinCapacityColumn()

  const placeholders = LABORATORY_TESTS.map(() => '(?, ?, ?, ?, ?)').join(', ')
  const now = new Date().toISOString()
  const params = LABORATORY_TESTS.flatMap((label) => [
    label,
    legacyDefaultOnlineCapacity(label),
    legacyDefaultWalkinCapacity(label),
    now,
    'system',
  ])
  await dbRun(
    `INSERT IGNORE INTO test_capacities
      (test_label, max_online_capacity, max_walkin_capacity, updated_at, updated_by)
     VALUES ${placeholders}`,
    params
  )
  ensured = true
}

/**
 * Read-only availability check for the per-date override table.
 *
 * The table is created only by mysql/migrate_test_capacity_overrides.sql (or by
 * mysql/schema.sql on a fresh install). The application never creates, alters
 * or repairs it: the runtime account needs SELECT/INSERT/UPDATE/DELETE and
 * nothing else, and a table dropped underneath a running app stays missing
 * until a human applies the migration again.
 *
 * A missing table means "per-date capacity is not enabled"; every other failure
 * (connection loss, permissions, a broken relation) propagates.
 */
export async function ensureTestCapacityOverridesTable(): Promise<boolean> {
  try {
    await dbQuery('SELECT 1 FROM test_capacity_overrides LIMIT 0')
    return true
  } catch (e) {
    if (isNoSuchTableError(e, 'test_capacity_overrides')) return false
    throw e
  }
}

/** Saved online and walk-in capacity (the per-test defaults). */
async function getTestCapacityValues(): Promise<TestCapacityValues> {
  await ensureTestCapacitiesTable()
  const rows = await dbQuery<TestCapacityRow>(
    'SELECT test_label, max_online_capacity, max_walkin_capacity FROM test_capacities'
  )
  const online = new Map<string, number>()
  const walkin = new Map<string, number>()
  for (const row of rows) {
    online.set(row.test_label, storedCapacity(row.max_online_capacity))
    walkin.set(row.test_label, storedCapacity(row.max_walkin_capacity))
  }

  const values: TestCapacityValues = { online: {}, walkin: {} }
  for (const label of LABORATORY_TESTS) {
    values.online[label] = online.get(label) ?? legacyDefaultOnlineCapacity(label)
    values.walkin[label] = walkin.get(label) ?? legacyDefaultWalkinCapacity(label)
  }
  return values
}

/** Saved online capacity for every configured test, keyed by test label. */
export async function getTestCapacities(): Promise<Record<string, number>> {
  return (await getTestCapacityValues()).online
}

/** Saved walk-in capacity for every configured test, keyed by test label. */
export async function getWalkinTestCapacities(): Promise<Record<string, number>> {
  return (await getTestCapacityValues()).walkin
}

/**
 * Override rows for one date, keyed by test label, plus whether the table was
 * actually reachable. An empty map with available=true means "this date has no
 * overrides"; an empty map with available=false means "the feature is off".
 */
async function getOverrideRowsForDate(
  date: string
): Promise<{ available: boolean; rows: Map<string, TestCapacityRow> }> {
  const ready = await ensureTestCapacityOverridesTable()
  if (!ready) return { available: false, rows: new Map() }
  try {
    const rows = await dbQuery<TestCapacityRow>(
      `SELECT test_label, max_online_capacity, max_walkin_capacity
       FROM test_capacity_overrides
       WHERE appointment_date = ?`,
      [date]
    )
    return { available: true, rows: new Map(rows.map((row) => [row.test_label, row])) }
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    // The table was verified a moment ago and is gone now; report it instead
    // of recreating it behind the operator's back.
    if (isMissingOverridesTable(msg)) return { available: false, rows: new Map() }
    throw e
  }
}

/** override(test, date) ?? default(test) for every configured test. */
function resolveCapacityValues(
  defaults: TestCapacityValues,
  overrides: Map<string, TestCapacityRow>
): ResolvedCapacityValues {
  const online: Record<string, number> = {}
  const walkin: Record<string, number> = {}
  const overridden: Record<string, boolean> = {}
  for (const label of LABORATORY_TESTS) {
    const override = overrides.get(label)
    online[label] = override
      ? storedCapacity(override.max_online_capacity)
      : defaults.online[label]
    walkin[label] = override
      ? storedCapacity(override.max_walkin_capacity)
      : defaults.walkin[label]
    overridden[label] = Boolean(override)
  }
  return { online, walkin, overridden }
}

/**
 * Effective capacity for every configured test on one date:
 * the date's override when present, otherwise the test-level default.
 */
export async function getResolvedCapacityValues(date: string): Promise<ResolvedCapacityValues> {
  const defaults = await getTestCapacityValues()
  const { rows } = await getOverrideRowsForDate(date)
  return resolveCapacityValues(defaults, rows)
}

/**
 * Lock the capacity rows that decide `date` for `labels` and return the
 * effective values. Must be called inside a transaction so the locks are held
 * until commit.
 *
 * Lock order is fixed (test_capacities by label, then the date's override rows
 * by label) and is the same in online booking, walk-in registration and admin
 * edits, so those paths queue instead of deadlocking. Always locking the
 * default row - even when an override exists - gives every writer for a test a
 * single serialisation point.
 */
export async function lockAndResolveCapacity(
  tx: DbTransaction,
  labels: string[],
  date: string
): Promise<ResolvedCapacityValues> {
  const sorted = [...new Set(labels)].sort()
  if (sorted.length === 0) return { online: {}, walkin: {}, overridden: {} }
  const placeholders = sorted.map(() => '?').join(', ')

  const defaultRows = await tx.query<TestCapacityRow>(
    `SELECT test_label, max_online_capacity, max_walkin_capacity
     FROM test_capacities
     WHERE test_label IN (${placeholders})
     ORDER BY test_label
     FOR UPDATE`,
    sorted
  )

  let overrideRows: TestCapacityRow[] = []
  try {
    overrideRows = await tx.query<TestCapacityRow>(
      `SELECT test_label, max_online_capacity, max_walkin_capacity
       FROM test_capacity_overrides
       WHERE appointment_date = ? AND test_label IN (${placeholders})
       ORDER BY test_label
       FOR UPDATE`,
      [date, ...sorted]
    )
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    // Un-migrated database: behave exactly like the previous release.
    if (!isMissingOverridesTable(msg)) throw e
  }

  const defaults = new Map(defaultRows.map((row) => [row.test_label, row]))
  const overrides = new Map(overrideRows.map((row) => [row.test_label, row]))

  const online: Record<string, number> = {}
  const walkin: Record<string, number> = {}
  const overridden: Record<string, boolean> = {}
  for (const label of sorted) {
    const override = overrides.get(label)
    const fallback = defaults.get(label)
    online[label] = override
      ? storedCapacity(override.max_online_capacity)
      : fallback
        ? storedCapacity(fallback.max_online_capacity)
        : legacyDefaultOnlineCapacity(label)
    walkin[label] = override
      ? storedCapacity(override.max_walkin_capacity)
      : fallback
        ? storedCapacity(fallback.max_walkin_capacity)
        : legacyDefaultWalkinCapacity(label)
    overridden[label] = Boolean(override)
  }
  return { online, walkin, overridden }
}

/**
 * Capacity, counted appointments and availability for one date, using that
 * date's overrides where they exist. Counted follows the existing rules in
 * quota-count.ts: cancelled appointments are excluded, old rows without a
 * status count, and old rows without a source count as online. Walk-ins are
 * tracked separately and do not consume online capacity.
 */
export async function getCapacitySnapshot(date: string): Promise<CapacitySnapshot> {
  const defaults = await getTestCapacityValues()
  const overrideLookup = await getOverrideRowsForDate(date)
  const resolved = resolveCapacityValues(defaults, overrideLookup.rows)
  const rows = await fetchQuotaRowsForDate(date)
  const split = countBookedTestsBySource(rows)

  const tests: CapacityTestSummary[] = LABORATORY_TESTS.map((label) => {
    const maxOnlineCapacity = resolved.online[label] ?? 0
    const maxWalkinCapacity = resolved.walkin[label] ?? 0
    const counted = split.online[label] ?? 0
    const walkin = split.walkin[label] ?? 0
    return {
      label,
      maxOnlineCapacity,
      maxWalkinCapacity,
      counted,
      available: Math.max(0, maxOnlineCapacity - counted),
      walkin,
      walkinAvailable: Math.max(0, maxWalkinCapacity - walkin),
      total: split.total[label] ?? 0,
      overridden: Boolean(resolved.overridden[label]),
      defaultOnlineCapacity: defaults.online[label] ?? 0,
      defaultWalkinCapacity: defaults.walkin[label] ?? 0,
    }
  })

  const available: Record<string, number> = {}
  const walkinAvailable: Record<string, number> = {}
  for (const test of tests) {
    available[test.label] = test.available
    walkinAvailable[test.label] = test.walkinAvailable
  }

  return {
    date,
    overridesAvailable: overrideLookup.available,
    tests,
    capacities: resolved.online,
    walkinCapacities: resolved.walkin,
    defaultCapacities: defaults.online,
    defaultWalkinCapacities: defaults.walkin,
    overrides: tests.filter((test) => test.overridden).map((test) => test.label),
    counts: split.online,
    walkinCounts: split.walkin,
    totalCounts: split.total,
    available,
    walkinAvailable,
  }
}

/**
 * Persist one test's DEFAULT online and walk-in capacity (all dates without an
 * override). The caller must have validated both values.
 */
export async function setTestCapacity(
  label: string,
  capacity: number,
  walkinCapacity: number,
  email: string,
  ipAddress = ''
): Promise<void> {
  await ensureTestCapacitiesTable()
  // The default row is the serialisation point every booking path takes, so
  // this write queues behind an in-flight booking and the audit row lands in
  // the same transaction as the change.
  await dbTransaction(
    async (tx) => {
      await tx.query('SELECT test_label FROM test_capacities WHERE test_label = ? FOR UPDATE', [label])
      await tx.run(
        `INSERT INTO test_capacities
          (test_label, max_online_capacity, max_walkin_capacity, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           max_online_capacity = VALUES(max_online_capacity),
           max_walkin_capacity = VALUES(max_walkin_capacity),
           updated_at = VALUES(updated_at),
           updated_by = VALUES(updated_by)`,
        [label, capacity, walkinCapacity, new Date().toISOString(), email]
      )
      await insertAdminAudit(
        tx,
        email,
        'capacity.default_updated',
        '',
        `test=${label} online=${capacity} walkin=${walkinCapacity}`,
        ipAddress
      )
    },
    { readCommitted: true }
  )
}

/**
 * Persist one test's capacity for ONE appointment date. The write takes the
 * same default-row lock the booking paths take, so it cannot interleave with a
 * booking that is counting this test.
 */
export async function setTestCapacityForDate(
  label: string,
  capacity: number,
  walkinCapacity: number,
  email: string,
  date: string,
  ipAddress = ''
): Promise<void> {
  const ready = await ensureTestCapacityOverridesTable()
  if (!ready) {
    throw new CapacityOverridesUnavailableError(
      `Per-date capacity is unavailable: the test_capacity_overrides table is missing. ${OVERRIDES_HINT}`
    )
  }

  try {
    await dbTransaction(
      async (tx) => {
        // Same first lock as every booking path (the default row), then the
        // override row itself.
        await tx.query('SELECT test_label FROM test_capacities WHERE test_label = ? FOR UPDATE', [label])
        await tx.run(
          `INSERT INTO test_capacity_overrides
            (test_label, appointment_date, max_online_capacity, max_walkin_capacity, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             max_online_capacity = VALUES(max_online_capacity),
             max_walkin_capacity = VALUES(max_walkin_capacity),
             updated_at = VALUES(updated_at),
             updated_by = VALUES(updated_by)`,
          [label, date, capacity, walkinCapacity, new Date().toISOString(), email]
        )
        await insertAdminAudit(
          tx,
          email,
          'capacity.date_updated',
          '',
          `test=${label} date=${date} online=${capacity} walkin=${walkinCapacity}`,
          ipAddress
        )
      },
      { readCommitted: true }
    )
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    // The table was there when the cache was set and is gone now.
    if (isMissingOverridesTable(msg)) {
      throw new CapacityOverridesUnavailableError(
        `Per-date capacity is unavailable: the test_capacity_overrides table is missing. ${OVERRIDES_HINT}`
      )
    }
    throw e
  }
}

/** Remove a date's override so the test falls back to its default capacity. */
export async function clearTestCapacityOverride(
  label: string,
  date: string,
  email = '',
  ipAddress = ''
): Promise<number> {
  const ready = await ensureTestCapacityOverridesTable()
  if (!ready) {
    throw new CapacityOverridesUnavailableError(
      `Per-date capacity is unavailable: the test_capacity_overrides table is missing. ${OVERRIDES_HINT}`
    )
  }
  try {
    return await dbTransaction(
      async (tx) => {
        // Same first lock and order as booking and capacity updates: the
        // default row for this test. Without it the delete could interleave
        // with a booking that is counting against the override it removes.
        await tx.query('SELECT test_label FROM test_capacities WHERE test_label = ? FOR UPDATE', [label])
        const existing = await tx.first<{ max_online_capacity: number | string; max_walkin_capacity: number | string }>(
          `SELECT max_online_capacity, max_walkin_capacity
           FROM test_capacity_overrides
           WHERE test_label = ? AND appointment_date = ?`,
          [label, date]
        )
        const removed = await tx.run(
          'DELETE FROM test_capacity_overrides WHERE test_label = ? AND appointment_date = ?',
          [label, date]
        )
        if (removed > 0 && email) {
          const previous = existing
            ? ` previous_online=${storedCapacity(existing.max_online_capacity)} previous_walkin=${storedCapacity(existing.max_walkin_capacity)}`
            : ''
          await insertAdminAudit(
            tx,
            email,
            'capacity.date_cleared',
            '',
            `test=${label} date=${date}${previous}`,
            ipAddress
          )
        }
        return removed
      },
      { readCommitted: true }
    )
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (isMissingOverridesTable(msg)) {
      throw new CapacityOverridesUnavailableError(
        `Per-date capacity is unavailable: the test_capacity_overrides table is missing. ${OVERRIDES_HINT}`
      )
    }
    throw e
  }
}
