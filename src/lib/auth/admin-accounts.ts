import { dbFirst, dbQuery, dbRun, dbTransaction, type DbTransaction } from '../db/mysql'
import {
  generateTemporaryPassword,
  hashPassword,
  verifyPassword,
} from './password'
import { validateNewPassword } from './password-policy'

export type AdminRole = 'admin' | 'superadmin'

export interface AdminUserSummary {
  email: string
  fullName: string
  username: string | null
  role: AdminRole
  isActive: boolean
  mustChangePassword: boolean
  lastLoginAt: string | null
  createdAt: string | null
}

export interface AdminAuditEntry {
  id: number
  actorEmail: string
  action: string
  targetEmail: string
  details: string
  ipAddress: string
  createdAt: string
}

export interface AdminFailure {
  ok: false
  status: number
  error: string
}

export interface AdminLoginRow {
  email: string
  full_name: string
  username: string | null
  password_hash: string
  role: string
  is_active: number | string | boolean
  must_change_password: number | string | boolean
}

interface AdminUserRow {
  email: string
  full_name: string
  username: string | null
  role: string
  is_active: number | string | boolean
  must_change_password: number | string | boolean
  last_login_at: string | null
  created_at: string | Date | null
}

interface AdminAuditRow {
  id: number | string
  actor_email: string
  action: string
  target_email: string
  details: string
  ip_address: string
  created_at: string
}

const ADMIN_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ADMIN_USERNAME_RE = /^[a-z0-9._-]{3,64}$/

export function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function isValidAdminEmail(value: unknown): boolean {
  const email = normalizeEmail(value)
  return email.length > 0 && email.length <= 254 && ADMIN_EMAIL_RE.test(email)
}

export function normalizeUsername(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

export function isValidUsername(value: unknown): boolean {
  return ADMIN_USERNAME_RE.test(normalizeUsername(value))
}

export function normalizeFullName(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 100) : ''
}

export function isValidFullName(value: unknown): boolean {
  const name = normalizeFullName(value)
  return name.length > 0 && !/[\u0000-\u001f\u007f]/.test(name)
}

export function normalizeRole(value: unknown): AdminRole {
  return value === 'superadmin' ? 'superadmin' : 'admin'
}

export function isActiveValue(value: unknown): boolean {
  return Number(value) === 1
}

export function requiresPasswordChange(value: unknown): boolean {
  return Number(value) === 1
}

function nowIso(): string {
  return new Date().toISOString()
}

function isoOrNull(value: string | Date | null): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : value
}

function mapAdminRow(row: AdminUserRow): AdminUserSummary {
  return {
    email: row.email,
    fullName: row.full_name || '',
    username: row.username || null,
    role: normalizeRole(row.role),
    isActive: isActiveValue(row.is_active),
    mustChangePassword: requiresPasswordChange(row.must_change_password),
    lastLoginAt: row.last_login_at,
    createdAt: isoOrNull(row.created_at),
  }
}

function mapAuditRow(row: AdminAuditRow): AdminAuditEntry {
  return {
    id: Number(row.id),
    actorEmail: row.actor_email,
    action: row.action,
    targetEmail: row.target_email,
    details: row.details,
    ipAddress: row.ip_address,
    createdAt: row.created_at,
  }
}

function isDuplicateEntry(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ER_DUP_ENTRY'
  )
}

function duplicateMessage(error: unknown): string {
  const message =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message)
      : ''
  if (message.includes('uq_admin_username')) return 'That username is already taken.'
  if (message.includes('PRIMARY')) return 'An admin with that email already exists.'
  return 'That email or username is already in use.'
}

let ensurePromise: Promise<void> | null = null

export function ensureAdminTables(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = runEnsureAdminTables().catch((error) => {
      ensurePromise = null
      throw error
    })
  }
  return ensurePromise
}

/**
 * Required admin schema, verified read-only.
 *
 * The application never creates, alters or repairs these tables: they come from
 * mysql/schema.sql on a fresh install and from mysql/migrate_admin_management.sql
 * on an existing one. The runtime account therefore needs SELECT/INSERT/UPDATE/
 * DELETE and nothing else.
 */
const REQUIRED_ADMIN_SCHEMA: { table: string; columns: string[]; hint: string }[] = [
  {
    table: 'admin_users',
    columns: [
      'email',
      'password_hash',
      'created_at',
      'full_name',
      'username',
      'role',
      'is_active',
      'must_change_password',
      'last_login_at',
    ],
    hint: 'mysql/migrate_admin_management.sql (existing install) or mysql/schema.sql (fresh install)',
  },
  {
    table: 'admin_audit_log',
    columns: ['id', 'actor_email', 'action', 'target_email', 'details', 'ip_address', 'created_at'],
    hint: 'mysql/migrate_admin_management.sql (existing install) or mysql/schema.sql (fresh install)',
  },
  {
    table: 'admin_sessions',
    columns: ['token_hash', 'email', 'expires_at', 'created_at'],
    hint: 'mysql/schema.sql',
  },
]

async function runEnsureAdminTables(): Promise<void> {
  const tables = await dbQuery<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE()
       AND table_name IN ('admin_users', 'admin_audit_log', 'admin_sessions')`
  )
  const presentTables = new Set(tables.map((row) => row.name))

  const columns = await dbQuery<{ tbl: string; name: string }>(
    `SELECT table_name AS tbl, column_name AS name FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name IN ('admin_users', 'admin_audit_log', 'admin_sessions')`
  )
  const presentColumns = new Map<string, Set<string>>()
  for (const row of columns) {
    const set = presentColumns.get(row.tbl) ?? new Set<string>()
    set.add(row.name)
    presentColumns.set(row.tbl, set)
  }

  const problems: string[] = []
  for (const spec of REQUIRED_ADMIN_SCHEMA) {
    if (!presentTables.has(spec.table)) {
      problems.push(`the ${spec.table} table is missing`)
      continue
    }
    const present = presentColumns.get(spec.table) ?? new Set<string>()
    const missing = spec.columns.filter((column) => !present.has(column))
    if (missing.length > 0) {
      problems.push(`${spec.table} is missing ${missing.join(', ')}`)
    }
  }

  if (problems.length > 0) {
    const hints = [...new Set(
      REQUIRED_ADMIN_SCHEMA
        .filter((spec) => !presentTables.has(spec.table) ||
          spec.columns.some((column) => !(presentColumns.get(spec.table) ?? new Set()).has(column)))
        .map((spec) => spec.hint)
    )]
    throw new Error(
      `Admin schema is not ready: ${problems.join('; ')}. ` +
        `Apply ${hints.join(' and ')} with a DBA account. ` +
        'The application does not create or alter admin tables at runtime.'
    )
  }
}

export async function getAdminUser(email: string): Promise<AdminUserSummary | null> {
  await ensureAdminTables()
  const row = await dbFirst<AdminUserRow>(
    `SELECT email, full_name, username, role, is_active, must_change_password,
            last_login_at, created_at
     FROM admin_users WHERE email = ?`,
    [normalizeEmail(email)]
  )
  return row ? mapAdminRow(row) : null
}

export async function findAdminForLogin(identifier: string): Promise<AdminLoginRow | null> {
  await ensureAdminTables()
  const value = typeof identifier === 'string' ? identifier.trim().toLowerCase() : ''
  if (!value) return null
  return dbFirst<AdminLoginRow>(
    `SELECT email, full_name, username, password_hash, role, is_active, must_change_password
     FROM admin_users
     WHERE email = ? OR username = ?
     LIMIT 1`,
    [value, value]
  )
}

export async function listAdminUsers(): Promise<AdminUserSummary[]> {
  await ensureAdminTables()
  const rows = await dbQuery<AdminUserRow>(
    `SELECT email, full_name, username, role, is_active, must_change_password,
            last_login_at, created_at
     FROM admin_users
     ORDER BY (role = 'superadmin') DESC, email ASC`
  )
  return rows.map(mapAdminRow)
}

export async function listAdminAudit(limit = 20, offset = 0): Promise<AdminAuditEntry[]> {
  await ensureAdminTables()
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100)
  const safeOffset = Math.max(Math.trunc(offset), 0)
  const rows = await dbQuery<AdminAuditRow>(
    `SELECT id, actor_email, action, target_email, details, ip_address, created_at
     FROM admin_audit_log ORDER BY id DESC LIMIT ${safeLimit} OFFSET ${safeOffset}`
  )
  return rows.map(mapAuditRow)
}

export async function countAdminAudit(): Promise<number> {
  await ensureAdminTables()
  const row = await dbFirst<{ total: number | string }>(
    'SELECT COUNT(*) AS total FROM admin_audit_log'
  )
  return Number(row?.total) || 0
}

/**
 * Required audit write. Deliberately has no catch: callers must run this inside
 * the same transaction as the change it describes, so a failed audit rolls the
 * change back instead of silently leaving an unlogged privileged action.
 *
 * Exported for the other privileged writers (capacity, blocked dates,
 * appointments). `targetEmail` is for admin-account events only; actions that
 * concern another object put its identifier in `details` and pass '' here, so
 * the 254-char account column is never abused. Never pass patient data.
 */
export async function insertAdminAudit(
  tx: DbTransaction,
  actorEmail: string,
  action: string,
  targetEmail = '',
  details = '',
  ipAddress = ''
): Promise<void> {
  await tx.run(
    `INSERT INTO admin_audit_log
       (actor_email, action, target_email, details, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      normalizeEmail(actorEmail),
      action.slice(0, 32),
      normalizeEmail(targetEmail),
      details.slice(0, 500),
      ipAddress.slice(0, 45),
      nowIso(),
    ]
  )
}

export async function recordAdminLogin(email: string): Promise<void> {
  await dbRun('UPDATE admin_users SET last_login_at = ? WHERE email = ?', [
    nowIso(),
    normalizeEmail(email),
  ])
}

export interface CreateAdminInput {
  email: string
  fullName: string
  username: string
  password: string
}

export type CreateAdminResult = { ok: true; user: AdminUserSummary } | AdminFailure

export async function createAdminUser(
  actorEmail: string,
  input: CreateAdminInput,
  ipAddress = ''
): Promise<CreateAdminResult> {
  await ensureAdminTables()
  const email = normalizeEmail(input.email)
  const fullName = normalizeFullName(input.fullName)
  const username = normalizeUsername(input.username)

  if (!isValidAdminEmail(email)) {
    return { ok: false, status: 400, error: 'A valid email address is required.' }
  }
  if (!isValidFullName(fullName)) {
    return { ok: false, status: 400, error: 'A full name is required (max 100 characters).' }
  }
  if (!isValidUsername(username)) {
    return {
      ok: false,
      status: 400,
      error: 'Username must be 3-64 lowercase letters, digits, dots, underscores or dashes.',
    }
  }
  const passwordError = validateNewPassword(input.password)
  if (passwordError) {
    return { ok: false, status: 400, error: passwordError }
  }

  try {
    await dbTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO admin_users
           (email, password_hash, full_name, username, role, is_active, must_change_password)
         VALUES (?, ?, ?, ?, 'admin', 1, 0)`,
        [email, hashPassword(input.password), fullName, username]
      )
      await insertAdminAudit(
        tx,
        actorEmail,
        'admin.created',
        email,
        `username=${username}`,
        ipAddress
      )
    })
  } catch (error) {
    if (isDuplicateEntry(error)) {
      return { ok: false, status: 409, error: duplicateMessage(error) }
    }
    console.error('Admin creation failed:', error)
    return { ok: false, status: 500, error: 'Failed to create the admin account.' }
  }

  const user = await getAdminUser(email)
  if (!user) {
    return { ok: false, status: 500, error: 'Admin was created but could not be loaded.' }
  }
  return { ok: true, user }
}

export interface UpdateAdminInput {
  fullName?: string
  username?: string
  isActive?: boolean
}

export type UpdateAdminResult = { ok: true; user: AdminUserSummary } | AdminFailure

export async function updateAdminUser(
  actorEmail: string,
  targetEmail: string,
  input: UpdateAdminInput,
  ipAddress = ''
): Promise<UpdateAdminResult> {
  await ensureAdminTables()
  const actor = normalizeEmail(actorEmail)
  const target = normalizeEmail(targetEmail)
  if (!isValidAdminEmail(target)) {
    return { ok: false, status: 400, error: 'A valid email address is required.' }
  }

  const nextFullName =
    input.fullName === undefined ? undefined : normalizeFullName(input.fullName)
  const nextUsername =
    input.username === undefined ? undefined : normalizeUsername(input.username)

  if (nextFullName !== undefined && !isValidFullName(nextFullName)) {
    return { ok: false, status: 400, error: 'A full name is required (max 100 characters).' }
  }
  if (nextUsername !== undefined && !isValidUsername(nextUsername)) {
    return {
      ok: false,
      status: 400,
      error: 'Username must be 3-64 lowercase letters, digits, dots, underscores or dashes.',
    }
  }
  if (nextFullName === undefined && nextUsername === undefined && input.isActive === undefined) {
    return { ok: false, status: 400, error: 'Provide full_name, username and/or is_active.' }
  }

  let outcome: { ok: true; nextActive: boolean } | AdminFailure
  try {
    outcome = await dbTransaction(async (tx) => {
      const rows = await tx.query<AdminUserRow>(
        `SELECT email, full_name, username, role, is_active, must_change_password,
                last_login_at, created_at
         FROM admin_users FOR UPDATE`
      )
      const current = rows.find((row) => row.email === target)
      if (!current) {
        return { ok: false as const, status: 404, error: 'Admin account not found.' }
      }

      const previousActive = isActiveValue(current.is_active)
      const nextActive = input.isActive ?? previousActive
      const previousRole = normalizeRole(current.role)

      if (target === actor && !nextActive) {
        return { ok: false as const, status: 400, error: 'You cannot deactivate your own account.' }
      }

      if (previousRole === 'superadmin' && previousActive && !nextActive) {
        const otherActiveSuperadmins = rows.filter(
          (row) =>
            row.email !== target &&
            normalizeRole(row.role) === 'superadmin' &&
            isActiveValue(row.is_active)
        ).length
        if (otherActiveSuperadmins === 0) {
          return {
            ok: false as const,
            status: 409,
            error: 'At least one active superadmin is required.',
          }
        }
      }

      if (nextUsername !== undefined) {
        const conflict = rows.find(
          (row) => row.email !== target && row.username === nextUsername
        )
        if (conflict) {
          return { ok: false as const, status: 409, error: 'That username is already taken.' }
        }
      }

      const updates: string[] = []
      const values: unknown[] = []
      if (nextFullName !== undefined && nextFullName !== (current.full_name || '')) {
        updates.push('full_name = ?')
        values.push(nextFullName)
      }
      if (nextUsername !== undefined && nextUsername !== (current.username || '')) {
        updates.push('username = ?')
        values.push(nextUsername)
      }
      const activeChanged = nextActive !== previousActive
      if (activeChanged) {
        updates.push('is_active = ?')
        values.push(nextActive ? 1 : 0)
      }

      if (updates.length > 0) {
        values.push(target)
        await tx.run(`UPDATE admin_users SET ${updates.join(', ')} WHERE email = ?`, values)
        if (!nextActive) {
          await tx.run('DELETE FROM admin_sessions WHERE email = ?', [target])
        }
      }

      if (activeChanged) {
        await insertAdminAudit(
          tx,
          actor,
          nextActive ? 'admin.reactivated' : 'admin.deactivated',
          target,
          '',
          ipAddress
        )
      }
      if (nextFullName !== undefined || nextUsername !== undefined) {
        const changed = [
          nextFullName !== undefined ? 'full_name' : '',
          nextUsername !== undefined ? 'username' : '',
        ]
          .filter(Boolean)
          .join(',')
        await insertAdminAudit(tx, actor, 'admin.updated', target, `fields=${changed}`, ipAddress)
      }

      return { ok: true as const, nextActive }
    })
  } catch (error) {
    console.error('Admin update failed:', error)
    return { ok: false, status: 500, error: 'Failed to update the admin account.' }
  }

  if (!outcome.ok) return outcome

  const user = await getAdminUser(target)
  if (!user) {
    return { ok: false, status: 404, error: 'Admin account not found.' }
  }
  return { ok: true, user }
}

export type ResetAdminPasswordResult =
  | { ok: true; user: AdminUserSummary; temporaryPassword: string }
  | AdminFailure

export async function resetAdminPassword(
  actorEmail: string,
  targetEmail: string,
  ipAddress = ''
): Promise<ResetAdminPasswordResult> {
  await ensureAdminTables()
  const actor = normalizeEmail(actorEmail)
  const target = normalizeEmail(targetEmail)
  if (!isValidAdminEmail(target)) {
    return { ok: false, status: 400, error: 'A valid email address is required.' }
  }
  if (target === actor) {
    return {
      ok: false,
      status: 400,
      error: 'Use the Change Password form for your own account.',
    }
  }

  const temporaryPassword = generateTemporaryPassword()

  let changed: boolean
  try {
    changed = await dbTransaction(async (tx) => {
      const row = await tx.first<{ email: string }>(
        'SELECT email FROM admin_users WHERE email = ? FOR UPDATE',
        [target]
      )
      if (!row) return false
      await tx.run(
        'UPDATE admin_users SET password_hash = ?, must_change_password = 1 WHERE email = ?',
        [hashPassword(temporaryPassword), target]
      )
      await tx.run('DELETE FROM admin_sessions WHERE email = ?', [target])
      await insertAdminAudit(tx, actor, 'admin.password_reset', target, '', ipAddress)
      return true
    })
  } catch (error) {
    console.error('Admin password reset failed:', error)
    return { ok: false, status: 500, error: 'Failed to reset the admin password.' }
  }

  if (!changed) {
    return { ok: false, status: 404, error: 'Admin account not found.' }
  }

  const user = await getAdminUser(target)
  if (!user) {
    return { ok: false, status: 404, error: 'Admin account not found.' }
  }
  return { ok: true, user, temporaryPassword }
}

export type ChangeOwnPasswordResult = { ok: true } | AdminFailure

export async function changeOwnPassword(
  email: string,
  currentPassword: string,
  newPassword: string,
  ipAddress = ''
): Promise<ChangeOwnPasswordResult> {
  await ensureAdminTables()
  const target = normalizeEmail(email)
  const validation = validateNewPassword(newPassword)
  if (validation) return { ok: false, status: 400, error: validation }

  const newHash = hashPassword(newPassword)
  let result: ChangeOwnPasswordResult
  try {
    result = await dbTransaction(async (tx) => {
      const row = await tx.first<{
        password_hash: string
        is_active: number | string | boolean
      }>('SELECT password_hash, is_active FROM admin_users WHERE email = ? FOR UPDATE', [
        target,
      ])
      if (!row) return { ok: false as const, status: 401, error: 'Admin account not found.' }
      if (!isActiveValue(row.is_active)) {
        return { ok: false as const, status: 401, error: 'This admin account is inactive.' }
      }
      if (!verifyPassword(currentPassword, row.password_hash)) {
        return { ok: false as const, status: 400, error: 'Current password is incorrect.' }
      }
      if (verifyPassword(newPassword, row.password_hash)) {
        return {
          ok: false as const,
          status: 400,
          error: 'New password must be different from the current password.',
        }
      }

      await tx.run(
        'UPDATE admin_users SET password_hash = ?, must_change_password = 0 WHERE email = ?',
        [newHash, target]
      )
      await tx.run('DELETE FROM admin_sessions WHERE email = ?', [target])
      await insertAdminAudit(
        tx,
        target,
        'admin.password_changed',
        target,
        'self-service',
        ipAddress
      )
      return { ok: true as const }
    })
  } catch (error) {
    console.error('Admin password change failed:', error)
    return { ok: false, status: 500, error: 'Failed to change the password.' }
  }
  return result
}
