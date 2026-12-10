// Classification of MySQL driver errors.
//
// Kept in its own module so the decisions can be tested directly (see
// security-tests/capacity-privilege-classifier.mjs) without a Next server.
//
// Two questions are answered here, and they must not be confused:
//   * "is this table missing?"        -> a feature can degrade gracefully
//   * "may this account create?"      -> only relevant while a legacy install
//                                        is still bootstrapping, never for
//                                        per-date capacity (migration-first)

/** Access denied on the database, on the table, and on a named privilege. */
const CREATE_DENIED_ERRNOS = new Set([1044, 1142, 1227])

const CREATE_DENIED_CODES = new Set([
  'ER_DBACCESS_DENIED_ERROR',
  'ER_TABLEACCESS_DENIED_ERROR',
  'ER_SPECIFIC_ACCESS_DENIED_ERROR',
])

export function isCreatePrivilegeDenied(error: unknown): boolean {
  const err = error as { errno?: unknown; code?: unknown; message?: unknown } | null
  if (!err) return false
  if (typeof err.errno === 'number' && CREATE_DENIED_ERRNOS.has(err.errno)) return true
  if (typeof err.code === 'string' && CREATE_DENIED_CODES.has(err.code)) return true
  const message = typeof err.message === 'string' ? err.message : ''
  return /create command denied|command denied to user|access denied[^.]*create/i.test(message)
}

/**
 * True only for "no such table" errors naming this table.
 *
 * Scoping on the table name matters: a 1146 for a different relation, or a
 * permission/connection failure, must never be mistaken for "the feature has
 * not been migrated yet" - those are real errors.
 */
export function isNoSuchTableError(error: unknown, table: string): boolean {
  const err = error as { errno?: unknown; code?: unknown; message?: unknown } | null
  if (!err) return false
  const message = typeof err.message === 'string' ? err.message : ''
  const names = message.toLowerCase().includes(table.toLowerCase())
  if (!names) return false
  if (typeof err.errno === 'number' && err.errno === 1146) return true
  if (typeof err.code === 'string' && err.code === 'ER_NO_SUCH_TABLE') return true
  return /doesn'?t exist|unknown table|no such table/i.test(message)
}
