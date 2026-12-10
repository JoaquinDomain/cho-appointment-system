// Admin runtime privileges: the app must work with an account that has no
// CREATE, ALTER or DROP, because every admin table comes from the schema or the
// migration (migration-first, no runtime DDL).
//
//   node security-tests/admin-runtime-privileges.mjs
//
// Covers, against a disposable MySQL server:
//   * fresh install via mysql/schema.sql
//   * existing install via mysql/migrate_admin_management.sql
//   * login, session creation/validation/revocation
//   * Super Admin account management (create, edit, deactivate, reactivate reset)
//   * audit logging
//   * a missing table producing the actionable 503 instead of a runtime CREATE
//
// Exit code: 0 when every assertion passed, 1 otherwise.
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomBytes, createHash, scryptSync } from 'node:crypto'
import { resolve } from 'node:path'
import { createDB } from 'mysql-memory-server'
import mysql from 'mysql2/promise'

const PORT = 3217
const BASE = `http://127.0.0.1:${PORT}`
const results = []
const add = (name, ok, notes = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${notes ? `  (${notes})` : ''}`)
}
const note = (e) => String(e && e.message ? e.message : e).replace(/\s+/g, ' ').slice(0, 220)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hashPassword = (pw) => {
  const salt = randomBytes(16).toString('base64')
  const hash = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('base64')
  return `scrypt$v=1$n=16384$r=8$p=1$${salt}$${hash}`
}

let ip = 0
const nextIp = () => `198.18.${Math.floor(++ip / 200)}.${ip % 200}`
let server = null
let serverLog = ''

function startServer(env) {
  serverLog = ''
  server = spawn(
    process.execPath,
    [resolve(process.cwd(), 'node_modules/next/dist/bin/next'), 'start', '-p', String(PORT)],
    { env, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }
  )
  server.stdout.on('data', (d) => { serverLog += d.toString() })
  server.stderr.on('data', (d) => { serverLog += d.toString() })
}

async function stopServer() {
  if (!server) return
  server.kill('SIGTERM')
  for (let i = 0; i < 30 && server.exitCode === null; i += 1) await sleep(200)
  server = null
}

async function waitForServer(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/quotas?date=2026-12-20`, { headers: { 'X-Forwarded-For': nextIp() } })
      if (res.status < 500) return true
    } catch { /* not up yet */ }
    await sleep(750)
  }
  return false
}

const login = async (email, password) => {
  const res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': nextIp(), 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email, password }),
  })
  const cookie = (res.headers.get('set-cookie') || '').match(/cho_admin_session=[0-9a-f]{64}/)?.[0]
  return { res, json: await res.json().catch(() => ({})), cookie, token: cookie?.split('=')[1] }
}

let db = null
let appUser = 'cho_app_runtime'
let appPassword = ''

async function main() {
  console.log('Starting a disposable MySQL server (mysql-memory-server)...')
  db = await createDB({ version: '8.0.x', dbName: 'admin_priv', xEnabled: 'OFF', logLevel: 'ERROR' })
  const admin = await mysql.createConnection({
    host: '127.0.0.1', port: db.port, user: db.username, password: '', multipleStatements: true,
  })

  const connectTo = async (dbName) => mysql.createConnection({
    host: '127.0.0.1', port: db.port, user: db.username, password: '', database: dbName,
    multipleStatements: true, dateStrings: true,
  })

  // ---- runtime account: no CREATE, no ALTER, no DROP ---------------------
  appPassword = randomBytes(16).toString('base64')
  await admin.query(`CREATE USER '${appUser}'@'%' IDENTIFIED WITH mysql_native_password BY '${appPassword}'`)
  const [grants] = await admin.query(`SHOW GRANTS FOR '${appUser}'@'%'`)
  const grantText = grants.map((g) => Object.values(g)[0]).join(' | ')

  // ---- scenario A: fresh install via mysql/schema.sql -------------------
  const freshDb = 'admin_fresh'
  await admin.query(`CREATE DATABASE \`${freshDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${freshDb}\`.* TO '${appUser}'@'%'`)
  const fresh = await connectTo(freshDb)
  await fresh.query(readFileSync('mysql/schema.sql', 'utf8'))

  const superEmail = 'runtime-super@example.com'
  const superPassword = 'Runtime-Super-123'
  await fresh.execute(
    "INSERT INTO admin_users (email, password_hash, role) VALUES (?, ?, 'superadmin')",
    [superEmail, hashPassword(superPassword)]
  )

  add(
    'the runtime account is granted no CREATE, ALTER or DROP',
    !/\bCREATE\b|\bALTER\b|\bDROP\b/.test(grantText),
    grantText.slice(0, 120)
  )

  const env = (dbName) => ({
    ...process.env,
    NODE_ENV: 'production',
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: String(db.port),
    MYSQL_DATABASE: dbName,
    MYSQL_USER: appUser,
    MYSQL_PASSWORD: appPassword,
    TURNSTILE_SECRET_KEY: 'test-secret',
    RL_BOOK_UNVERIFIED_IP: '1000',
  })

  startServer(env(freshDb))
  add('app starts on a schema.sql install with the restricted account', await waitForServer(), serverLog.slice(-200))

  const first = await login(superEmail, superPassword)
  add('superadmin login succeeds', first.res.status === 200 && Boolean(first.token), `status=${first.res.status}`)
  const auth = { Cookie: `cho_admin_session=${first.token}`, 'X-Forwarded-For': nextIp() }

  const [sessionRows] = await fresh.execute(
    'SELECT token_hash, email FROM admin_sessions WHERE email = ?',
    [superEmail]
  )
  add(
    'the login created a session row',
    sessionRows.length === 1 && sessionRows[0].token_hash === createHash('sha256').update(first.token, 'utf8').digest('hex'),
    `rows=${sessionRows.length}`
  )

  let res = await fetch(`${BASE}/api/admin/me`, { headers: auth })
  let json = await res.json().catch(() => ({}))
  add(
    'session validation works (/api/admin/me)',
    res.status === 200 && json.email === superEmail && json.role === 'superadmin',
    `status=${res.status} role=${json.role}`
  )

  const staffEmail = 'runtime-staff@example.com'
  const staffPassword = 'Runtime-Staff-123'
  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: 'Runtime Staff',
      username: 'runtime.staff',
      email: staffEmail,
      password: staffPassword,
      confirm_password: staffPassword,
    }),
  })
  json = await res.json().catch(() => ({}))
  add('Super Admin creates an administrator', res.status === 200 || res.status === 201, `status=${res.status} error=${json.error}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ full_name: 'Runtime Staff Renamed' }),
  })
  add('Super Admin edits an administrator', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  })
  const [deactivated] = await fresh.execute('SELECT is_active FROM admin_users WHERE email = ?', [staffEmail])
  add(
    'Super Admin deactivates an administrator',
    res.status === 200 && Number(deactivated[0]?.is_active) === 0,
    `status=${res.status} is_active=${deactivated[0]?.is_active}`
  )

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: true }),
  })
  add('Super Admin reactivates an administrator', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}/reset-password`, {
    method: 'POST',
    headers: auth,
  })
  add('Super Admin resets a password', res.status === 200, `status=${res.status}`)

  const [auditRows] = await fresh.query(
    'SELECT action, actor_email FROM admin_audit_log ORDER BY id'
  )
  const actions = auditRows.map((r) => r.action)
  add(
    'audit logging records the account changes',
    actions.includes('admin.created') &&
      actions.includes('admin.updated') &&
      actions.some((a) => /deactivat|active/.test(a)) &&
      actions.some((a) => /password/.test(a)) &&
      auditRows.every((r) => r.actor_email === superEmail),
    actions.join(',')
  )

  res = await fetch(`${BASE}/api/admin/logout`, { method: 'POST', headers: auth })
  const [afterLogout] = await fresh.execute('SELECT COUNT(*) AS c FROM admin_sessions WHERE email = ?', [superEmail])
  add(
    'logout revokes the session row',
    res.status === 200 && Number(afterLogout[0].c) === 0,
    `status=${res.status} sessions=${afterLogout[0].c}`
  )

  const second = await login(superEmail, superPassword)
  add('the superadmin can log in again after logout', second.res.status === 200 && Boolean(second.token), `status=${second.res.status}`)

  await stopServer()

  // ---- missing table: actionable 503, never a runtime CREATE -----------
  await fresh.query('DROP TABLE admin_audit_log')
  startServer(env(freshDb))
  const up = await waitForServer()
  const blocked = await login(superEmail, superPassword)
  add(
    'a missing audit table yields 503 instead of a runtime CREATE',
    up && blocked.res.status === 503,
    `status=${blocked.res.status} error=${String(blocked.json.error ?? '').slice(0, 80)}`
  )
  add(
    'the failure names the missing table and the SQL to apply',
    /admin_audit_log/.test(serverLog) && /migrate_admin_management\.sql|schema\.sql/.test(serverLog),
    (serverLog.split('\n').find((l) => /admin_audit_log|Admin schema is not ready/.test(l)) || '').trim().slice(0, 160)
  )
  const [stillMissing] = await fresh.query(
    "SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'"
  )
  add('the runtime did not create the missing table', Number(stillMissing[0].c) === 0, `tables=${stillMissing[0].c}`)
  await stopServer()

  // ---- restore through the migration ----------------------------------
  await fresh.query(readFileSync('mysql/migrate_admin_management.sql', 'utf8'))
  startServer(env(freshDb))
  await waitForServer()
  const restored = await login(superEmail, superPassword)
  add(
    'applying the migration restores admin access',
    restored.res.status === 200 && Boolean(restored.token),
    `status=${restored.res.status}`
  )
  await stopServer()

  // ---- scenario B: existing install via the migration only -------------
  const legacyDb = 'admin_legacy'
  await admin.query(`CREATE DATABASE \`${legacyDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${legacyDb}\`.* TO '${appUser}'@'%'`)
  const legacy = await connectTo(legacyDb)
  await legacy.query(`CREATE TABLE admin_users (
    email VARCHAR(254) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (email)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
  await legacy.query(`CREATE TABLE admin_sessions (
    token_hash CHAR(64) NOT NULL,
    email VARCHAR(254) NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (token_hash),
    KEY idx_admin_sessions_email (email)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
  const legacyEmail = 'legacy-super@example.com'
  const legacyPassword = 'Legacy-Super-123'
  await legacy.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', [legacyEmail, hashPassword(legacyPassword)])
  await legacy.query(readFileSync('mysql/migrate_admin_management.sql', 'utf8'))
  await legacy.execute("UPDATE admin_users SET role = 'superadmin' WHERE email = ?", [legacyEmail])

  startServer(env(legacyDb))
  await waitForServer()
  const legacyLogin = await login(legacyEmail, legacyPassword)
  add(
    'an existing install migrated with migrate_admin_management.sql logs in',
    legacyLogin.res.status === 200 && Boolean(legacyLogin.token),
    `status=${legacyLogin.res.status}`
  )
  const legacyAuth = { Cookie: `cho_admin_session=${legacyLogin.token}`, 'X-Forwarded-For': nextIp() }
  res = await fetch(`${BASE}/api/admin/me`, { headers: legacyAuth })
  add('the migrated install validates the session', res.status === 200, `status=${res.status}`)
  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...legacyAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: 'Legacy Staff',
      username: 'legacy.staff',
      email: 'legacy-staff@example.com',
      password: 'Legacy-Staff-123',
      confirm_password: 'Legacy-Staff-123',
    }),
  })
  const [legacyAudit] = await legacy.query('SELECT action FROM admin_audit_log ORDER BY id')
  add(
    'audit logging works on the migrated install',
    (res.status === 200 || res.status === 201) && legacyAudit.length >= 1 && legacyAudit.some((r) => r.action === 'admin.created'),
    `status=${res.status} actions=${legacyAudit.map((r) => r.action).join(',')}`
  )
  await stopServer()

  await fresh.end()
  await legacy.end()
  await admin.end()
}

try {
  await main()
} catch (e) {
  add('test run completed without crashing', false, note(e))
} finally {
  await stopServer()
  try { if (db) await db.stop() } catch { /* ignore */ }
  const pass = results.filter((r) => r.ok).length
  const fail = results.length - pass
  console.log(`\nPASS: ${pass}  FAIL: ${fail}`)
  if (fail > 0) for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}`)
  process.exitCode = fail > 0 ? 1 : 0
}
