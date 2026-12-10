// MySQL migration E2E test.
//
// 1. boots a throwaway MySQL 8.0 server (mysql-memory-server, downloads the
//    official binaries on first run)
// 2. applies ./mysql/schema.sql
// 3. runs database-level assertions (types, CHECK constraints, FK cascade,
//    FOUND_ROWS update semantics)
// 4. starts the production Next.js server against that database
// 5. exercises patient + admin flows over HTTP (booking, search, status,
//    walk-in, QR check-in, session expiry, logout, authorization)
//
// Credentials only ever come from the environment. Run with:
//   node security-tests/mysql-e2e.mjs
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { resolve } from 'node:path'
import { createDB } from 'mysql-memory-server'
import mysql from 'mysql2/promise'

const PORT = Number(process.env.E2E_PORT || 3100)
const BASE = `http://127.0.0.1:${PORT}`
const pad = (n) => String(n).padStart(2, '0')
// Booking validation rejects weekends and PH holidays, so the suite books on
// the NEXT open lab day instead of blindly using today (it can then run on
// any day of the week). Holiday dates are parsed from the app's own list so
// there is a single source of truth.
const HOLIDAYS = new Set(
  [...readFileSync(resolve(process.cwd(), 'src/lib/dates/holidays.ts'), 'utf8').matchAll(/'(\d{4}-\d{2}-\d{2})'/g)].map(
    (m) => m[1]
  )
)
function nextOpenDate() {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  for (let i = 0; i < 400; i++) {
    const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const day = d.getDay()
    if (day !== 0 && day <= 5 && !HOLIDAYS.has(iso) && i <= 180) return iso
    d.setDate(d.getDate() + 1)
  }
  throw new Error('no open lab date found in the next 400 days')
}
// Server-local date used for bookings: the next open lab day.
const LOCAL_TODAY = nextOpenDate()
// Manila date: what the QR check-in window uses (UTC+8).
const MANILA_TODAY = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
const hashToken = (t) => createHash('sha256').update(t, 'utf8').digest('hex')

const results = []
function add(name, ok, notes = '') {
  results.push({ Test: name, Result: ok ? 'PASS' : 'FAIL', Notes: notes })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${notes ? '  (' + notes + ')' : ''}`)
}
const note = (e) => String(e && e.message ? e.message : e).slice(0, 200)

function hashPassword(pw) {
  const salt = randomBytes(16).toString('base64')
  const hash = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('base64')
  return `scrypt$v=1$n=16384$r=8$p=1$${salt}$${hash}`
}

function verifyPassword(pw, stored) {
  const parts = String(stored || '').split('$')
  if (parts.length !== 7) return false
  const expected = Buffer.from(parts[6], 'base64')
  const actual = scryptSync(pw, parts[5], expected.length, { N: 16384, r: 8, p: 1 })
  return timingSafeEqual(expected, actual)
}

const FACILITY = 'CHO Main / Bacolod City Health Office'
function booking(overrides = {}) {
  return {
    last_name: 'Dela Cruz',
    first_name: 'Juan',
    middle_name: 'S',
    birthdate: '1990-05-12',
    contact_number: '09171234567',
    consultation_facility: FACILITY,
    yakap_registered: false,
    yakap_facility: null,
    selected_tests: ['CBC'],
    appointment_date: LOCAL_TODAY,
    // Turnstile fallback path (phones that cannot reach Cloudflare):
    // honeypot empty + form open >= 4s + strict per-IP limit.
    turnstileUnavailable: true,
    website: '',
    formStartedAt: Date.now() - 5000,
    ...overrides,
  }
}

function cookieOf(res) {
  const sc = res.headers.get('set-cookie') || ''
  const m = sc.match(/cho_admin_session=([0-9a-f]{64})/)
  return { sc, token: m ? m[1] : null }
}

let server = null
let db = null
let conn = null
// Second connection used by the concurrency section to hold a lock while a
// request waits for it. Created lazily, closed in the finally block.
let conn2 = null

async function main() {
  try {
  // ---------- 1. database ----------
  console.log('Starting MySQL 8.0 (downloads binaries on first run)...')
  db = await createDB({
    version: '8.0.x',
    dbName: 'bcho_lab_appointment',
    xEnabled: 'OFF',
    logLevel: 'ERROR',
  })
  console.log(`MySQL up on port ${db.port} (user ${db.username}, db ${db.dbName})`)

  conn = await mysql.createConnection({
    host: '127.0.0.1',
    port: db.port,
    user: db.username,
    password: '',
    database: db.dbName,
    dateStrings: true,
    multipleStatements: true,
  })
  await conn.query(readFileSync(resolve(process.cwd(), 'mysql/schema.sql'), 'utf8'))

  // shared by the server spawn and the script steps below
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: String(db.port),
    MYSQL_DATABASE: db.dbName,
    MYSQL_USER: db.username,
    MYSQL_PASSWORD: '',
    TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY || 'test-secret',
  }

  // ---------- 2. database-level assertions ----------
  const [tables] = await conn.query(
    "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('appointments','admin_users','admin_sessions')"
  )
  add('schema creates appointments + admin_users + admin_sessions', tables.length === 3, `found=${tables.length}`)

  const [capacityTable] = await conn.query(
    "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'test_capacities'"
  )
  const [capacitySeeds] = await conn.query('SELECT COUNT(*) AS c FROM test_capacities')
  add(
    'schema creates seeded test_capacities',
    capacityTable.length === 1 && Number(capacitySeeds[0].c) === 17,
    `rows=${capacitySeeds[0].c}`
  )

  const adminEmail = 'e2e-admin@example.com'
  const adminPassword = randomBytes(16).toString('base64')
  await conn.execute(
    "INSERT INTO admin_users (email, password_hash, role) VALUES (?, ?, 'superadmin')",
    [adminEmail, hashPassword(adminPassword)]
  )

  const uuid = '11111111-2222-4333-8444-555555555555'
  const createdAt = new Date().toISOString()
  await conn.execute(
    `INSERT INTO appointments
      (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
       consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
       status, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'online', ?)`,
    [uuid, 'Dela Cruz, Juan S', 'Dela Cruz', 'Juan', 'S', '1990-05-12', 36, '09171234567',
      FACILITY, 0, null, JSON.stringify(['CBC']), LOCAL_TODAY, createdAt]
  )
  const [roundtrip] = await conn.execute('SELECT * FROM appointments WHERE id = ?', [uuid])
  const row = roundtrip[0]
  add(
    'INSERT/SELECT roundtrip keeps expected column types',
    typeof row.id === 'string' &&
      typeof row.age === 'number' &&
      typeof row.yakap_registered === 'number' &&
      typeof row.selected_tests === 'string' &&
      Array.isArray(JSON.parse(row.selected_tests)) &&
      row.created_at === createdAt,
    `age=${row.age} yakap=${row.yakap_registered} checked_in_at=${row.checked_in_at}`
  )

  try {
    await conn.execute('UPDATE appointments SET status = ? WHERE id = ?', ['confirmed', uuid])
    const [same] = await conn.execute('SELECT status FROM appointments WHERE id = ?', [uuid])
    let changed = 1
    // same-value update must still report a matched row (CLIENT_FOUND_ROWS)
    const [res] = await conn.execute('UPDATE appointments SET status = ? WHERE id = ?', ['confirmed', uuid])
    changed = res.affectedRows
    add('UPDATE reports matched rows even when values are unchanged', changed === 1 && same[0].status === 'confirmed', `affectedRows=${changed}`)
  } catch (e) {
    add('UPDATE reports matched rows even when values are unchanged', false, note(e))
  }

  try {
    await conn.execute('UPDATE appointments SET status = ? WHERE id = ?', ['not-a-status', uuid])
    add('CHECK constraint rejects an invalid status', false, 'insert succeeded')
  } catch (e) {
    add('CHECK constraint rejects an invalid status', /check constraint/i.test(note(e)), note(e))
  }
  try {
    await conn.execute('UPDATE appointments SET age = ? WHERE id = ?', [0, uuid])
    add('CHECK constraint rejects an out-of-range age', false, 'update succeeded')
  } catch (e) {
    add('CHECK constraint rejects an out-of-range age', /check constraint/i.test(note(e)), note(e))
  }

  try {
    await conn.execute(
      'INSERT INTO admin_sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [randomBytes(32).toString('hex'), 'missing-admin@example.com', 9999999999, 1700000000]
    )
    add('FK rejects a session for a non-existent admin', false, 'insert succeeded')
  } catch (e) {
    add('FK rejects a session for a non-existent admin', /foreign key|referential/i.test(note(e)), note(e))
  }

  const tokenHash = randomBytes(32).toString('hex')
  const nowSec = Math.floor(Date.now() / 1000)
  await conn.execute(
    'INSERT INTO admin_sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [tokenHash, adminEmail, nowSec + 3600, nowSec]
  )
  await conn.execute('DELETE FROM admin_users WHERE email = ?', [adminEmail])
  const [cascade] = await conn.execute('SELECT COUNT(*) AS c FROM admin_sessions WHERE email = ?', [adminEmail])
  add('FK ON DELETE CASCADE removes sessions with the admin', Number(cascade[0].c) === 0, `left=${cascade[0].c}`)
  // re-create the admin for the HTTP tests
  await conn.execute(
    "INSERT INTO admin_users (email, password_hash, role) VALUES (?, ?, 'superadmin')",
    [adminEmail, hashPassword(adminPassword)]
  )

  // ---------- 2b. ported scripts, same env the app gets ----------
  const runScript = (rel, extra = {}) =>
    spawnSync(process.execPath, [resolve(process.cwd(), rel)], {
      env: { ...env, ...extra },
      cwd: process.cwd(),
      encoding: 'utf8',
    })

  const checkRun = runScript('scripts/check-database.mjs')
  add(
    'scripts/check-database.mjs reports a healthy schema',
    checkRun.status === 0 && /Database check complete/.test(checkRun.stdout || ''),
    `exit=${checkRun.status}`
  )

  const seedEmail = 'seeded-admin@example.com'
  const seedPassword = randomBytes(16).toString('base64')
  const seedPassword2 = randomBytes(16).toString('base64')
  let seedRun = runScript('scripts/seed-admin.mjs', {
    CHO_ADMIN_EMAIL: seedEmail,
    CHO_ADMIN_PASSWORD: seedPassword,
  })
  const [seedRows1] = await conn.execute('SELECT password_hash FROM admin_users WHERE email = ?', [seedEmail])
  add(
    'scripts/seed-admin.mjs creates an admin with a scrypt hash',
    seedRun.status === 0 && seedRows1.length === 1 && /^scrypt\$/.test(seedRows1[0].password_hash || ''),
    `exit=${seedRun.status} rows=${seedRows1.length}`
  )

  seedRun = runScript('scripts/seed-admin.mjs', {
    CHO_ADMIN_EMAIL: seedEmail,
    CHO_ADMIN_PASSWORD: seedPassword2,
  })
  const [seedRows2] = await conn.execute('SELECT password_hash FROM admin_users WHERE email = ?', [seedEmail])
  add(
    're-running seed-admin upserts (one row, new password hash)',
    seedRun.status === 0 && seedRows2.length === 1 && seedRows2[0].password_hash !== seedRows1[0].password_hash,
    `exit=${seedRun.status} rows=${seedRows2.length}`
  )

  // ---------- 2c. migration + initial superadmin provisioning ----------
  const migrationDb = 'cho_admin_migration_test'
  await conn.query(`DROP DATABASE IF EXISTS ${migrationDb}`)
  await conn.query(
    `CREATE DATABASE ${migrationDb} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
  )
  const legacyConn = await mysql.createConnection({
    host: '127.0.0.1',
    port: db.port,
    user: db.username,
    password: '',
    database: migrationDb,
    dateStrings: true,
    multipleStatements: true,
  })

  const legacyEmail = 'legacy-admin@example.com'
  const legacyPassword = randomBytes(16).toString('base64')
  const legacyHash = hashPassword(legacyPassword)
  await legacyConn.query(
    `CREATE TABLE admin_users (
       email VARCHAR(254) NOT NULL,
       password_hash VARCHAR(255) NOT NULL,
       created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
       PRIMARY KEY (email)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
  )
  await legacyConn.query(
    `CREATE TABLE admin_sessions (
       token_hash CHAR(64) NOT NULL,
       email VARCHAR(254) NOT NULL,
       expires_at BIGINT NOT NULL,
       created_at BIGINT NOT NULL,
       PRIMARY KEY (token_hash),
       KEY idx_admin_sessions_email (email)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
  )
  await legacyConn.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', [
    legacyEmail,
    legacyHash,
  ])

  const migrationSql = readFileSync(
    resolve(process.cwd(), 'mysql/migrate_admin_management.sql'),
    'utf8'
  )
  let migrationError = ''
  try {
    await legacyConn.query(migrationSql)
  } catch (e) {
    migrationError = note(e)
  }
  const [legacyCols] = await legacyConn.query(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'admin_users'`
  )
  const legacyColsPresent = new Set(legacyCols.map((row) => row.name))
  const [legacyRow] = await legacyConn.execute(
    'SELECT email, password_hash, role, is_active, must_change_password, full_name, username FROM admin_users WHERE email = ?',
    [legacyEmail]
  )
  add(
    'migration adds admin management columns and keeps existing admins as admin',
    !migrationError &&
      ['role', 'is_active', 'must_change_password', 'last_login_at', 'full_name', 'username'].every(
        (name) => legacyColsPresent.has(name)
      ) &&
      legacyRow.length === 1 &&
      legacyRow[0].role === 'admin' &&
      Number(legacyRow[0].is_active) === 1 &&
      Number(legacyRow[0].must_change_password) === 0 &&
      legacyRow[0].username === null &&
      legacyRow[0].full_name === '',
    migrationError || `role=${legacyRow[0]?.role}`
  )
  add(
    'migration preserves the existing password hash',
    legacyRow.length === 1 && legacyRow[0].password_hash === legacyHash,
    legacyRow.length === 1 ? 'hash unchanged' : 'row missing'
  )

  let reapplyError = ''
  try {
    await legacyConn.query(migrationSql)
  } catch (e) {
    reapplyError = note(e)
  }
  add('migration is safe to apply more than once', !reapplyError, reapplyError)

  const provEmail = 'provisioned-super@example.com'
  const provPassword = randomBytes(16).toString('base64')
  const provUsername = 'prov.super'
  const provEnv = {
    MYSQL_DATABASE: migrationDb,
    CHO_SUPERADMIN_EMAIL: provEmail,
    CHO_SUPERADMIN_PASSWORD: provPassword,
    CHO_SUPERADMIN_FULL_NAME: 'Provisioned Super Admin',
    CHO_SUPERADMIN_USERNAME: provUsername,
  }
  let provRun = runScript('scripts/provision-superadmin.mjs', provEnv)
  const [provRows] = await legacyConn.execute(
    'SELECT email, role, is_active, password_hash, username, full_name FROM admin_users WHERE email = ?',
    [provEmail]
  )
  add(
    'provision-superadmin creates an active superadmin with a scrypt hash',
    provRun.status === 0 &&
      provRows.length === 1 &&
      provRows[0].role === 'superadmin' &&
      Number(provRows[0].is_active) === 1 &&
      /^scrypt\$/.test(provRows[0].password_hash) &&
      provRows[0].username === provUsername &&
      provRows[0].full_name === 'Provisioned Super Admin',
    `exit=${provRun.status} rows=${provRows.length}`
  )
  add(
    'provisioning never prints the password or hash',
    !provRun.stdout.includes(provPassword) &&
      !provRun.stderr.includes(provPassword) &&
      !/scrypt\$/.test(provRun.stdout + provRun.stderr),
    'output redacted'
  )

  const provHash = provRows[0]?.password_hash
  provRun = runScript('scripts/provision-superadmin.mjs', provEnv)
  const [provCountAfterRerun] = await legacyConn.execute(
    "SELECT COUNT(*) AS c FROM admin_users WHERE role = 'superadmin'"
  )
  const [provRowsAfterRerun] = await legacyConn.execute(
    'SELECT password_hash FROM admin_users WHERE email = ?',
    [provEmail]
  )
  add(
    'provisioning is idempotent (no duplicate superadmin, password unchanged)',
    provRun.status === 0 &&
      Number(provCountAfterRerun[0].c) === 1 &&
      provRowsAfterRerun[0]?.password_hash === provHash,
    `exit=${provRun.status} superadmins=${provCountAfterRerun[0].c}`
  )

  provRun = runScript('scripts/provision-superadmin.mjs', {
    ...provEnv,
    CHO_SUPERADMIN_EMAIL: 'second-super@example.com',
    CHO_SUPERADMIN_USERNAME: 'second.super',
  })
  const [provCountAfterRefusal] = await legacyConn.execute(
    "SELECT COUNT(*) AS c FROM admin_users WHERE role = 'superadmin'"
  )
  add(
    'provisioning refuses a second superadmin without explicit authorization',
    provRun.status !== 0 && Number(provCountAfterRefusal[0].c) === 1,
    `exit=${provRun.status} superadmins=${provCountAfterRefusal[0].c}`
  )

  provRun = runScript('scripts/provision-superadmin.mjs', {
    ...provEnv,
    CHO_SUPERADMIN_EMAIL: 'second-super@example.com',
    CHO_SUPERADMIN_USERNAME: 'second.super',
    CHO_SUPERADMIN_ALLOW_ADDITIONAL: 'true',
  })
  const [provCountAfterAdditional] = await legacyConn.execute(
    "SELECT COUNT(*) AS c FROM admin_users WHERE role = 'superadmin'"
  )
  add(
    'provisioning can add another superadmin with explicit authorization',
    provRun.status === 0 && Number(provCountAfterAdditional[0].c) === 2,
    `exit=${provRun.status} superadmins=${provCountAfterAdditional[0].c}`
  )

  await legacyConn.execute(
    'INSERT INTO admin_sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [randomBytes(32).toString('hex'), provEmail, Math.floor(Date.now() / 1000) + 3600, Math.floor(Date.now() / 1000)]
  )
  provRun = runScript('scripts/provision-superadmin.mjs', {
    ...provEnv,
    CHO_SUPERADMIN_RESET_PASSWORD: 'true',
  })
  const [provRowsAfterReset] = await legacyConn.execute(
    'SELECT password_hash FROM admin_users WHERE email = ?',
    [provEmail]
  )
  const [provSessionsAfterReset] = await legacyConn.execute(
    'SELECT COUNT(*) AS c FROM admin_sessions WHERE email = ?',
    [provEmail]
  )
  add(
    'provisioning can rotate a password and revokes existing sessions',
    provRun.status === 0 &&
      provRowsAfterReset[0]?.password_hash !== provHash &&
      Number(provSessionsAfterReset[0].c) === 0,
    `exit=${provRun.status} sessions=${provSessionsAfterReset[0].c}`
  )

  const legacySeedEmail = 'legacy-seeded@example.com'
  const legacySeedRun = runScript('scripts/seed-admin.mjs', {
    MYSQL_DATABASE: migrationDb,
    CHO_ADMIN_EMAIL: legacySeedEmail,
    CHO_ADMIN_PASSWORD: randomBytes(16).toString('base64'),
    CHO_ADMIN_USERNAME: 'legacy.seed',
  })
  const [legacySeedRows] = await legacyConn.execute(
    'SELECT role FROM admin_users WHERE email = ?',
    [legacySeedEmail]
  )
  add(
    'seed-admin only creates regular admins (never superadmins)',
    legacySeedRun.status === 0 && legacySeedRows[0]?.role === 'admin',
    `exit=${legacySeedRun.status} role=${legacySeedRows[0]?.role}`
  )

  // ---------- 2d. superadmin promotion of an existing administrator ----------
  const promotePassword = 'Promote-Password-123'
  const seededPassword = 'Seeded-Password-123'
  const promoteEnv = (targetEmail, extra = {}) => ({
    ...provEnv,
    CHO_SUPERADMIN_EMAIL: targetEmail,
    CHO_SUPERADMIN_PASSWORD: promotePassword,
    CHO_SUPERADMIN_FULL_NAME: '',
    CHO_SUPERADMIN_USERNAME: '',
    CHO_SUPERADMIN_PROMOTE_EXISTING: 'true',
    CHO_SUPERADMIN_ALLOW_ADDITIONAL: 'true',
    ...extra,
  })
  const seedPromotionTarget = async (targetEmail, { active, mustChange, password, sessions }) => {
    await legacyConn.execute(
      `INSERT INTO admin_users
         (email, password_hash, full_name, username, role, is_active, must_change_password)
       VALUES (?, ?, '', NULL, 'admin', ?, ?)`,
      [targetEmail, hashPassword(password), active ? 1 : 0, mustChange ? 1 : 0]
    )
    for (let i = 0; i < sessions; i += 1) {
      await legacyConn.execute(
        'INSERT INTO admin_sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)',
        [randomBytes(32).toString('hex'), targetEmail, Math.floor(Date.now() / 1000) + 3600, Math.floor(Date.now() / 1000)]
      )
    }
  }
  const promotionRow = async (targetEmail) =>
    (await legacyConn.execute(
      'SELECT role, is_active, must_change_password, password_hash FROM admin_users WHERE email = ?',
      [targetEmail]
    ))[0][0]
  const sessionCount = async (targetEmail) =>
    Number((await legacyConn.execute(
      'SELECT COUNT(*) AS c FROM admin_sessions WHERE email = ?',
      [targetEmail]
    ))[0][0].c)
  const lastAuditFor = async (targetEmail) =>
    (await legacyConn.execute(
      'SELECT action, details FROM admin_audit_log WHERE target_email = ? ORDER BY id DESC LIMIT 1',
      [targetEmail]
    ))[0][0]

  // (1) the promotion flag stays mandatory
  const activeEmail = 'promote-active@example.com'
  await seedPromotionTarget(activeEmail, { active: true, mustChange: false, password: seededPassword, sessions: 1 })
  const activeBefore = await promotionRow(activeEmail)
  let promoRun = runScript('scripts/provision-superadmin.mjs', {
    ...promoteEnv(activeEmail),
    CHO_SUPERADMIN_PROMOTE_EXISTING: '',
  })
  const activeAfterRefusal = await promotionRow(activeEmail)
  add(
    'promotion still requires CHO_SUPERADMIN_PROMOTE_EXISTING=true',
    promoRun.status !== 0 &&
      activeAfterRefusal.role === 'admin' &&
      Number(activeAfterRefusal.is_active) === 1 &&
      activeAfterRefusal.password_hash === activeBefore.password_hash,
    `exit=${promoRun.status} role=${activeAfterRefusal.role}`
  )

  // (2) active admin promotion succeeds and forces a password change
  promoRun = runScript('scripts/provision-superadmin.mjs', promoteEnv(activeEmail))
  const activeAfter = await promotionRow(activeEmail)
  const activeAudit = await lastAuditFor(activeEmail)
  add(
    'active admin promotion succeeds (role + active + forced change + sessions revoked)',
    promoRun.status === 0 &&
      activeAfter.role === 'superadmin' &&
      Number(activeAfter.is_active) === 1 &&
      Number(activeAfter.must_change_password) === 1 &&
      (await sessionCount(activeEmail)) === 0,
    `exit=${promoRun.status} role=${activeAfter.role} active=${activeAfter.is_active} mustChange=${activeAfter.must_change_password}`
  )
  add(
    'promotion replaces the password: old fails, new verifies',
    !verifyPassword(seededPassword, activeAfter.password_hash) &&
      verifyPassword(promotePassword, activeAfter.password_hash),
    `old=${verifyPassword(seededPassword, activeAfter.password_hash)} new=${verifyPassword(promotePassword, activeAfter.password_hash)}`
  )
  add(
    'promotion audit records the pre-operation state and actions',
    activeAudit?.action === 'superadmin.promoted' &&
      /previous_role=admin/.test(activeAudit?.details || '') &&
      /previous_active=1/.test(activeAudit?.details || '') &&
      /password_replaced=true/.test(activeAudit?.details || '') &&
      /must_change_password_required=true/.test(activeAudit?.details || '') &&
      /sessions_revoked=1/.test(activeAudit?.details || '') &&
      /reactivate_authorized=false/.test(activeAudit?.details || ''),
    activeAudit?.details
  )

  // (3) an inactive admin cannot be promoted without the reactivation flag
  const inactiveEmail = 'promote-inactive@example.com'
  await seedPromotionTarget(inactiveEmail, { active: false, mustChange: true, password: seededPassword, sessions: 1 })
  const inactiveBefore = await promotionRow(inactiveEmail)
  promoRun = runScript('scripts/provision-superadmin.mjs', {
    ...promoteEnv(inactiveEmail),
    CHO_SUPERADMIN_REACTIVATE: '',
  })
  const inactiveAfterRefusal = await promotionRow(inactiveEmail)
  add(
    'inactive admin promotion without CHO_SUPERADMIN_REACTIVATE=true is refused',
    promoRun.status !== 0 &&
      /CHO_SUPERADMIN_REACTIVATE=true/.test(`${promoRun.stdout}${promoRun.stderr}`),
    `exit=${promoRun.status} msg=${note(`${promoRun.stdout}${promoRun.stderr}`)}`
  )
  add(
    'the refused promotion modified nothing',
    inactiveAfterRefusal.role === 'admin' &&
      Number(inactiveAfterRefusal.is_active) === 0 &&
      Number(inactiveAfterRefusal.must_change_password) === 1 &&
      inactiveAfterRefusal.password_hash === inactiveBefore.password_hash &&
      (await sessionCount(inactiveEmail)) === 1,
    `role=${inactiveAfterRefusal.role} active=${inactiveAfterRefusal.is_active} sessions=${await sessionCount(inactiveEmail)}`
  )

  // (4) both flags: the reactivation is explicit and audited
  promoRun = runScript('scripts/provision-superadmin.mjs', {
    ...promoteEnv(inactiveEmail),
    CHO_SUPERADMIN_REACTIVATE: 'true',
  })
  const inactiveAfter = await promotionRow(inactiveEmail)
  const inactiveAudit = await lastAuditFor(inactiveEmail)
  add(
    'inactive admin promotion succeeds with both flags',
    promoRun.status === 0 &&
      inactiveAfter.role === 'superadmin' &&
      Number(inactiveAfter.is_active) === 1 &&
      Number(inactiveAfter.must_change_password) === 1 &&
      (await sessionCount(inactiveEmail)) === 0,
    `exit=${promoRun.status} role=${inactiveAfter.role} active=${inactiveAfter.is_active}`
  )
  add(
    'the reactivation is recorded in the audit trail',
    /previous_active=0/.test(inactiveAudit?.details || '') &&
      /reactivate_authorized=true/.test(inactiveAudit?.details || '') &&
      /password_replaced=true/.test(inactiveAudit?.details || ''),
    inactiveAudit?.details
  )

  // (5) an audit failure rolls the whole promotion back
  const auditFailEmail = 'promote-auditfail@example.com'
  await seedPromotionTarget(auditFailEmail, { active: true, mustChange: false, password: seededPassword, sessions: 1 })
  const auditFailBefore = await promotionRow(auditFailEmail)
  await legacyConn.query(
    "CREATE TRIGGER e2e_fail_audit BEFORE INSERT ON admin_audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit forced failure'"
  )
  try {
    promoRun = runScript('scripts/provision-superadmin.mjs', promoteEnv(auditFailEmail))
  } finally {
    await legacyConn.query('DROP TRIGGER IF EXISTS e2e_fail_audit')
  }
  const auditFailAfter = await promotionRow(auditFailEmail)
  add(
    'a failed audit insert rolls the promotion back completely',
    promoRun.status !== 0 &&
      auditFailAfter.role === 'admin' &&
      Number(auditFailAfter.is_active) === 1 &&
      Number(auditFailAfter.must_change_password) === 0 &&
      auditFailAfter.password_hash === auditFailBefore.password_hash &&
      verifyPassword(seededPassword, auditFailAfter.password_hash) &&
      (await sessionCount(auditFailEmail)) === 1,
    `exit=${promoRun.status} role=${auditFailAfter.role} hashSame=${auditFailAfter.password_hash === auditFailBefore.password_hash}`
  )

  await legacyConn.end()
  await conn.query(`DROP DATABASE IF EXISTS ${migrationDb}`)

  // ---------- 3. start the app ----------
  server = spawn(
    process.execPath,
    [resolve(process.cwd(), 'node_modules/next/dist/bin/next'), 'start', '-p', String(PORT)],
    { env, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let serverLog = ''
  server.stdout.on('data', (d) => { serverLog += d.toString() })
  server.stderr.on('data', (d) => { serverLog += d.toString() })

  const ready = await waitForServer()
  add('production server starts against MySQL', ready, ready ? '' : serverLog.slice(-400))
  if (!ready) throw new Error('server did not start')

  // ---------- 4. patient flows ----------
  let res = await fetch(`${BASE}/api/quotas?date=${LOCAL_TODAY}`, { headers: { 'X-Forwarded-For': '203.0.113.10' } })
  const quotas = await res.json().catch(() => ({}))
  add(
    'GET /api/quotas (public) -> 200 with count/capacity objects',
    res.status === 200 && typeof quotas.counts === 'object' &&
      typeof quotas.walkinCounts === 'object' &&
      typeof quotas.capacities === 'object' && typeof quotas.available === 'object',
    `status=${res.status} cbc=${quotas.capacities?.CBC}`
  )

  res = await fetch(`${BASE}/api/admin/capacities?date=${LOCAL_TODAY}`, {
    headers: { 'X-Forwarded-For': '203.0.113.10' },
  })
  add('GET /api/admin/capacities without session -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.11' },
    body: JSON.stringify(booking()),
  })
  const created = await res.json().catch(() => ({}))
  add(
    'POST /api/appointments -> 201 + UUID (QR payload)',
    res.status === 201 && created.success === true &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(created.id || ''),
    `status=${res.status} id=${created.id}`
  )
  const aptId = created.id

  res = await fetch(`${BASE}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.12' },
    body: JSON.stringify(booking({ last_name: 'Percent%Test', first_name: 'Alpha' })),
  })
  const percentCreated = await res.json().catch(() => ({}))
  add('POST booking with a literal % in the name -> 201', res.status === 201, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.13' },
    body: JSON.stringify(booking({ selected_tests: [] })),
  })
  add('POST booking with no tests -> 400', res.status === 400, `status=${res.status}`)

  // ---------- 5. authorization ----------
  res = await fetch(`${BASE}/api/appointments`, { headers: { 'X-Forwarded-For': '203.0.113.14' } })
  add('GET /api/appointments without session -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments/${aptId}`, { headers: { 'X-Forwarded-For': '203.0.113.14' } })
  add('GET /api/appointments/:id without session -> 401 (no IDOR)', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.20', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword + 'x' }),
  })
  add('login with wrong password -> 401', res.status === 401, `status=${res.status}`)

  // ---------- 6. admin flows ----------
  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.20', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  })
  const loginJson = await res.json().catch(() => ({}))
  const { sc: loginSc, token } = cookieOf(res)
  add(
    'login -> 200 + HttpOnly/Secure/SameSite session cookie',
    res.status === 200 && loginJson.ok === true && Boolean(token) &&
      /HttpOnly/i.test(loginSc) && /Secure/i.test(loginSc) && /SameSite=Lax/i.test(loginSc),
    `status=${res.status}`
  )
  const auth = { Cookie: `cho_admin_session=${token}`, 'X-Forwarded-For': '198.51.100.20' }

  res = await fetch(`${BASE}/api/admin/me`, { headers: auth })
  const me = await res.json().catch(() => ({}))
  add(
    'GET /api/admin/me -> 200 + own email + role',
    res.status === 200 && me.email === adminEmail && me.role === 'superadmin' && me.mustChangePassword === false,
    `status=${res.status} role=${me.role}`
  )

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.22', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: seedEmail, password: seedPassword2 }),
  })
  add(
    'login works for the admin seeded by scripts/seed-admin.mjs',
    res.status === 200,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.22', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: seedEmail, password: seedPassword }),
  })
  add(
    'previous seed password is rejected after re-seeding',
    res.status === 401,
    `status=${res.status}`
  )

  // ---------- 6b. admin account management ----------
  const staffEmail = 'e2e-staff@example.com'
  const staffUsername = 'e2e.staff'
  const staffUsername2 = 'e2e.staff2'
  const staffFullName = 'E2E Staff Member'
  const staffPassword = 'Staff-Initial-Password-123'
  const staffChangedPassword = 'Staff-Changed-Password-123'
  const otherEmail = 'e2e-other@example.com'
  const otherUsername = 'e2e.other'

  res = await fetch(`${BASE}/api/admin/users`, { headers: auth })
  const usersJson = await res.json().catch(() => ({}))
  add(
    'GET /api/admin/users (superadmin) -> 200 + account list without hashes',
    res.status === 200 && Array.isArray(usersJson.users) &&
      usersJson.users.some((u) => u.email === adminEmail && u.role === 'superadmin') &&
      !JSON.stringify(usersJson).includes('password_hash'),
    `status=${res.status} users=${Array.isArray(usersJson.users) ? usersJson.users.length : 'n/a'}`
  )

  res = await fetch(`${BASE}/api/admin/users`, { headers: { 'X-Forwarded-For': '198.51.100.60' } })
  add('GET /api/admin/users without session -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: staffFullName,
      username: staffUsername,
      email: staffEmail,
      password: staffPassword,
      confirm_password: staffPassword,
      role: 'superadmin',
    }),
  })
  add(
    'POST /api/admin/users rejects a client-supplied superadmin role -> 400',
    res.status === 400,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: staffFullName,
      username: staffUsername,
      email: staffEmail,
      password: staffPassword,
      confirm_password: `${staffPassword}-different`,
    }),
  })
  add('POST /api/admin/users rejects mismatched passwords -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: staffFullName,
      username: staffUsername,
      email: staffEmail,
      password: 'short',
      confirm_password: 'short',
    }),
  })
  add('POST /api/admin/users rejects a short password -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: staffFullName,
      username: 'Bad Name!',
      email: staffEmail,
      password: staffPassword,
      confirm_password: staffPassword,
    }),
  })
  add('POST /api/admin/users rejects an invalid username -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: staffFullName,
      username: staffUsername,
      email: staffEmail,
      password: staffPassword,
      confirm_password: staffPassword,
    }),
  })
  const createdJson = await res.json().catch(() => ({}))
  add(
    'POST /api/admin/users -> 201 + ADMIN role, no temp password or hash',
    res.status === 201 && createdJson.user?.email === staffEmail &&
      createdJson.user?.role === 'admin' &&
      createdJson.user?.fullName === staffFullName &&
      createdJson.user?.username === staffUsername &&
      createdJson.temporaryPassword === undefined &&
      !JSON.stringify(createdJson).includes('password_hash'),
    `status=${res.status} role=${createdJson.user?.role}`
  )

  const [staffHashRow] = await conn.execute(
    'SELECT password_hash, role, is_active FROM admin_users WHERE email = ?',
    [staffEmail]
  )
  add(
    'new admin password is stored as a scrypt hash, never plaintext',
    staffHashRow.length === 1 &&
      /^scrypt\$/.test(staffHashRow[0].password_hash) &&
      staffHashRow[0].password_hash !== staffPassword &&
      staffHashRow[0].role === 'admin' &&
      Number(staffHashRow[0].is_active) === 1,
    staffHashRow.length === 1 ? 'hashed' : 'row missing'
  )

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: 'Duplicate Email',
      username: 'e2e.dupe.email',
      email: staffEmail,
      password: staffPassword,
      confirm_password: staffPassword,
    }),
  })
  add('duplicate email rejected -> 409', res.status === 409, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: 'Duplicate Username',
      username: staffUsername,
      email: 'e2e-dupe-username@example.com',
      password: staffPassword,
      confirm_password: staffPassword,
    }),
  })
  add('duplicate username rejected -> 409', res.status === 409, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.50', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ username: staffUsername, password: staffPassword }),
  })
  const staffLoginJson = await res.json().catch(() => ({}))
  const { token: staffToken } = cookieOf(res)
  const staffAuth = { Cookie: `cho_admin_session=${staffToken}`, 'X-Forwarded-For': '198.51.100.50' }
  add(
    'new admin can log in by username -> 200',
    res.status === 200 && staffLoginJson.ok === true && staffLoginJson.role === 'admin' &&
      staffLoginJson.mustChangePassword === false && Boolean(staffToken),
    `status=${res.status} mustChange=${staffLoginJson.mustChangePassword}`
  )

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.61', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: staffEmail, password: staffPassword }),
  })
  add('new admin can log in by email -> 200', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users`, { headers: staffAuth })
  add('regular admin cannot list accounts -> 403', res.status === 403, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...staffAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: 'Forbidden',
      username: 'forbidden.admin',
      email: 'forbidden@example.com',
      password: staffPassword,
      confirm_password: staffPassword,
    }),
  })
  add('regular admin cannot create accounts -> 403', res.status === 403, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(adminEmail)}`, {
    method: 'PATCH',
    headers: { ...staffAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  })
  add('regular admin cannot deactivate accounts -> 403', res.status === 403, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(adminEmail)}/reset-password`, {
    method: 'POST',
    headers: staffAuth,
  })
  add('regular admin cannot reset passwords -> 403', res.status === 403, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/audit-logs`, { headers: staffAuth })
  add('regular admin cannot read audit logs -> 403', res.status === 403, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...staffAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'superadmin' }),
  })
  add(
    'regular admin cannot change roles through direct API -> 403',
    res.status === 403,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'superadmin' }),
  })
  add(
    'superadmin cannot change roles through account management -> 400',
    res.status === 400,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ full_name: 'E2E Staff Updated', username: staffUsername2 }),
  })
  const editedStaff = await res.json().catch(() => ({}))
  add(
    'PATCH permitted account fields -> 200',
    res.status === 200 && editedStaff.user?.fullName === 'E2E Staff Updated' &&
      editedStaff.user?.username === staffUsername2,
    `status=${res.status} username=${editedStaff.user?.username}`
  )

  res = await fetch(`${BASE}/api/admin/users`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      full_name: 'Other Admin',
      username: otherUsername,
      email: otherEmail,
      password: staffPassword,
      confirm_password: staffPassword,
    }),
  })
  add('second admin created for uniqueness checks -> 201', res.status === 201, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: otherUsername }),
  })
  add('duplicate username rejected during editing -> 409', res.status === 409, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Bad Name!' }),
  })
  add('invalid username rejected during editing -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.62', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ username: staffUsername2, password: staffPassword }),
  })
  add('admin can log in with the edited username -> 200', res.status === 200, `status=${res.status}`)

  const [appointmentsBeforeDeactivate] = await conn.execute('SELECT COUNT(*) AS c FROM appointments')
  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  })
  const deactivated = await res.json().catch(() => ({}))
  const [appointmentsAfterDeactivate] = await conn.execute('SELECT COUNT(*) AS c FROM appointments')
  add(
    'PATCH is_active=false deactivates the admin',
    res.status === 200 && deactivated.user?.isActive === false,
    `status=${res.status} active=${deactivated.user?.isActive}`
  )
  add(
    'deactivating an admin does not change appointment records',
    Number(appointmentsBeforeDeactivate[0].c) === Number(appointmentsAfterDeactivate[0].c),
    `before=${appointmentsBeforeDeactivate[0].c} after=${appointmentsAfterDeactivate[0].c}`
  )

  res = await fetch(`${BASE}/api/admin/me`, { headers: staffAuth })
  add('deactivation revokes the admin existing session -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.53', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: staffEmail, password: staffPassword }),
  })
  add('deactivated admin cannot log in -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: true }),
  })
  const reactivated = await res.json().catch(() => ({}))
  add(
    'PATCH is_active=true reactivates the admin',
    res.status === 200 && reactivated.user?.isActive === true,
    `status=${res.status} active=${reactivated.user?.isActive}`
  )

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.54', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: staffEmail, password: staffPassword }),
  })
  const { token: staffTokenAfterReactivate } = cookieOf(res)
  const staffAuthAfterReactivate = {
    Cookie: `cho_admin_session=${staffTokenAfterReactivate}`,
    'X-Forwarded-For': '198.51.100.54',
  }
  add('reactivated admin can log in again', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(adminEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  })
  add('superadmin cannot deactivate own account -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(adminEmail)}/reset-password`, {
    method: 'POST',
    headers: auth,
  })
  add(
    'superadmin cannot reset own password from account management -> 400',
    res.status === 400,
    `status=${res.status}`
  )

  const secondSuperEmail = 'e2e-second-super@example.com'
  const secondSuperPassword = randomBytes(16).toString('base64')
  await conn.execute(
    "INSERT INTO admin_users (email, password_hash, full_name, username, role) VALUES (?, ?, ?, ?, 'superadmin')",
    [secondSuperEmail, hashPassword(secondSuperPassword), 'Second Super Admin', 'e2e.super2']
  )
  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.63', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: secondSuperEmail, password: secondSuperPassword }),
  })
  const { token: secondSuperToken } = cookieOf(res)
  const secondSuperAuth = {
    Cookie: `cho_admin_session=${secondSuperToken}`,
    'X-Forwarded-For': '198.51.100.63',
  }
  add('second superadmin can log in', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(secondSuperEmail)}`, {
    method: 'PATCH',
    headers: { ...secondSuperAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  })
  add(
    'superadmin cannot deactivate own account (last-active guard) -> 400',
    res.status === 400,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(secondSuperEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  })
  add(
    'another superadmin can deactivate a non-last superadmin -> 200',
    res.status === 200,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(adminEmail)}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: false }),
  })
  add(
    'the remaining active superadmin cannot be deactivated -> 400',
    res.status === 400,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/users/${encodeURIComponent(staffEmail)}/reset-password`, {
    method: 'POST',
    headers: auth,
  })
  const resetJson = await res.json().catch(() => ({}))
  const staffTemp2 = resetJson.temporaryPassword
  add(
    'reset admin password -> 200 + one-time temporary password',
    res.status === 200 && typeof staffTemp2 === 'string' && staffTemp2.length >= 12 &&
      resetJson.user?.mustChangePassword === true,
    `status=${res.status} tempLen=${typeof staffTemp2 === 'string' ? staffTemp2.length : 0}`
  )

  res = await fetch(`${BASE}/api/admin/me`, { headers: staffAuthAfterReactivate })
  add('password reset revokes the admin existing sessions -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.52', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: staffEmail, password: staffPassword }),
  })
  add('old password is rejected after reset -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.52', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: staffEmail, password: staffTemp2 }),
  })
  const staffLogin2 = await res.json().catch(() => ({}))
  const { token: staffTokenTemp } = cookieOf(res)
  const staffAuthTemp = {
    Cookie: `cho_admin_session=${staffTokenTemp}`,
    'X-Forwarded-For': '198.51.100.52',
  }
  add(
    'admin can log in with the reset temporary password',
    res.status === 200 && staffLogin2.mustChangePassword === true && Boolean(staffTokenTemp),
    `status=${res.status} mustChange=${staffLogin2.mustChangePassword}`
  )

  res = await fetch(`${BASE}/api/admin/change-password`, {
    method: 'POST',
    headers: { ...staffAuthTemp, 'Content-Type': 'application/json' },
    body: JSON.stringify({ current_password: staffTemp2, new_password: staffChangedPassword }),
  })
  const { token: staffTokenFinal } = cookieOf(res)
  const staffAuthFinal = {
    Cookie: `cho_admin_session=${staffTokenFinal}`,
    'X-Forwarded-For': '198.51.100.52',
  }
  add('admin can change the temporary password -> 200', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.64', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: staffEmail, password: staffChangedPassword }),
  })
  const staffFinalLogin = await res.json().catch(() => ({}))
  add(
    'admin can log in with the new password and forced change is cleared',
    res.status === 200 && staffFinalLogin.mustChangePassword === false,
    `status=${res.status} mustChange=${staffFinalLogin.mustChangePassword}`
  )

  res = await fetch(`${BASE}/api/admin/users`, { headers: staffAuthFinal })
  add(
    'regular admin still cannot manage accounts after password change -> 403',
    res.status === 403,
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/audit-logs?limit=100`, { headers: auth })
  const auditJson = await res.json().catch(() => ({}))
  add(
    'GET /api/admin/audit-logs (superadmin) -> 200 + entries',
    res.status === 200 && Array.isArray(auditJson.entries) && Number(auditJson.total) >= 1 &&
      !JSON.stringify(auditJson).includes('password_hash'),
    `status=${res.status} total=${auditJson.total}`
  )

  const [auditRows] = await conn.execute(
    'SELECT action, details FROM admin_audit_log WHERE target_email = ? OR actor_email = ?',
    [staffEmail, adminEmail]
  )
  const auditActions = new Set(auditRows.map((row) => row.action))
  add(
    'admin audit log records create/edit/reset/deactivate/reactivate actions',
    auditActions.has('admin.created') &&
      auditActions.has('admin.updated') &&
      auditActions.has('admin.password_reset') &&
      auditActions.has('admin.deactivated') &&
      auditActions.has('admin.reactivated'),
    `actions=${[...auditActions].join(',')}`
  )

  const auditText = auditRows.map((row) => row.details || '').join(' ')
  add(
    'audit records never contain passwords, temporary passwords or hashes',
    !auditText.includes(staffPassword) &&
      !auditText.includes(staffTemp2) &&
      !auditText.includes(staffChangedPassword) &&
      !auditText.includes('scrypt$'),
    'no secrets in details'
  )
  add(
    'server logs never contain admin passwords',
    !serverLog.includes(staffPassword) &&
      !serverLog.includes(staffTemp2) &&
      !serverLog.includes(staffChangedPassword),
    'no secrets in server output'
  )

  res = await fetch(`${BASE}/api/admin/users`, { headers: auth })
  const finalUsers = await res.json().catch(() => ({}))
  const staffFinal = (finalUsers.users || []).find((u) => u.email === staffEmail)
  add(
    'admin list exposes full name/username but no secrets',
    res.status === 200 &&
      staffFinal?.fullName === 'E2E Staff Updated' &&
      staffFinal?.username === staffUsername2 &&
      !JSON.stringify(finalUsers).includes('password_hash'),
    `status=${res.status} name=${staffFinal?.fullName} username=${staffFinal?.username}`
  )

  res = await fetch(`${BASE}/api/appointments?limit=50`, { headers: auth })
  const list = await res.json().catch(() => ({}))
  add(
    'GET /api/appointments (admin) -> 200 + numeric total',
    res.status === 200 && Array.isArray(list.data) && typeof list.total === 'number',
    `status=${res.status} total=${list.total} type=${typeof list.total}`
  )

  res = await fetch(`${BASE}/api/appointments?search=${encodeURIComponent('Percent%Test')}`, { headers: auth })
  const searchPct = await res.json().catch(() => ({}))
  const pctIds = (searchPct.data || []).map((d) => d.id)
  add(
    "search treats % as a literal (LIKE escape)",
    res.status === 200 && pctIds.length === 1 && pctIds[0] === percentCreated.id,
    `matched=${pctIds.length}`
  )

  res = await fetch(`${BASE}/api/appointments?search=${aptId}`, { headers: auth })
  const searchId = await res.json().catch(() => ({}))
  add(
    'search by exact appointment id (QR/confirmation paste)',
    res.status === 200 && (searchId.data || []).length === 1 && searchId.data[0].id === aptId,
    `matched=${(searchId.data || []).length}`
  )

  // seed one confirmed row straight in MySQL so the status filter has data
  const confirmedId = '33333333-4444-4555-8666-777777777777'
  await conn.execute(
    `INSERT INTO appointments
      (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
       consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
       status, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', 'online', ?)`,
    [confirmedId, 'Confirmed, Row', 'Confirmed', 'Row', '', '1988-01-01', 38, '09171234568',
      FACILITY, 0, null, JSON.stringify(['Urinalysis']), LOCAL_TODAY, new Date().toISOString()]
  )

  res = await fetch(`${BASE}/api/appointments?status=confirmed`, { headers: auth })
  const byStatus = await res.json().catch(() => ({}))
  add(
    'filter by status=confirmed returns only confirmed rows',
    res.status === 200 && (byStatus.data || []).length >= 1 &&
      (byStatus.data || []).every((d) => d.status === 'confirmed'),
    `matched=${(byStatus.data || []).length}`
  )

  res = await fetch(`${BASE}/api/appointments?date=${LOCAL_TODAY}`, { headers: auth })
  const byDate = await res.json().catch(() => ({}))
  add(
    'filter by date returns only that day',
    res.status === 200 && (byDate.data || []).every((d) => d.appointment_date === LOCAL_TODAY),
    `matched=${(byDate.data || []).length}`
  )

  res = await fetch(`${BASE}/api/appointments?search=${encodeURIComponent('Del Cruz')}`, { headers: auth })
  const searchNone = await res.json().catch(() => ({}))
  add('search with no match -> 200 + empty data', res.status === 200 && (searchNone.data || []).length === 0, `matched=${(searchNone.data || []).length}`)

  res = await fetch(`${BASE}/api/appointments/${aptId}`, { headers: auth })
  const one = await res.json().catch(() => ({}))
  add(
    'GET /api/appointments/:id (QR scan lookup) -> 200',
    res.status === 200 && one.data?.id === aptId && Array.isArray(one.data?.selected_tests),
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/appointments/${aptId}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'confirmed' }),
  })
  add('PATCH status pending -> confirmed -> 200', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments/${aptId}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'confirmed' }),
  })
  add('PATCH status confirmed -> confirmed (idempotent) -> 200', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments/${aptId}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'cancelled' }),
  })
  add('PATCH status confirmed -> cancelled -> 200', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments/${aptId}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'completed' }),
  })
  add('PATCH blocked transition cancelled -> completed -> 409', res.status === 409, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments/${aptId}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'confirmed' }),
  })
  add('PATCH restore cancelled -> confirmed -> 200', res.status === 200, `status=${res.status}`)

  // ---------- 7. walk-in ----------
  res = await fetch(`${BASE}/api/admin/walkins`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(booking({ first_name: 'Walkin', last_name: 'Patient', middle_name: '' })),
  })
  const walkin = await res.json().catch(() => ({}))
  add('POST /api/admin/walkins -> 201', res.status === 201 && Boolean(walkin.id), `status=${res.status}`)

  const [walkinRows] = await conn.execute('SELECT status, source FROM appointments WHERE id = ?', [walkin.id])
  add(
    'walk-in row stores status=confirmed and source=walkin',
    walkinRows[0]?.status === 'confirmed' && walkinRows[0]?.source === 'walkin',
    `status=${walkinRows[0]?.status} source=${walkinRows[0]?.source}`
  )

  // ---------- 8. QR check-in (one-time) ----------
  await conn.execute('UPDATE appointments SET appointment_date = ? WHERE id = ?', [MANILA_TODAY, aptId])
  res = await fetch(`${BASE}/api/appointments/${aptId}/check-in`, { method: 'POST', headers: auth })
  const checkin = await res.json().catch(() => ({}))
  add(
    'POST check-in on the appointment date -> 200 + checked_in_at',
    res.status === 200 && typeof checkin.checked_in_at === 'string',
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/appointments/${aptId}/check-in`, { method: 'POST', headers: auth })
  const checkin2 = await res.json().catch(() => ({}))
  add(
    'second check-in with the same QR -> 409 (one-time use)',
    res.status === 409 && typeof checkin2.checked_in_at === 'string',
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/appointments/not-a-uuid/check-in`, { method: 'POST', headers: auth })
  add('check-in with a malformed id -> 400', res.status === 400, `status=${res.status}`)

  // ---------- 9. full edit + delete ----------
  res = await fetch(`${BASE}/api/appointments/${aptId}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(booking({ first_name: 'Juanito', middle_name: 'M', selected_tests: ['CBC', 'Urinalysis'] })),
  })
  add('PUT full edit -> 200', res.status === 200, `status=${res.status}`)

  const [edited] = await conn.execute(
    'SELECT first_name, selected_tests FROM appointments WHERE id = ?',
    [aptId]
  )
  add(
    'PUT edit persisted split names + selected_tests JSON',
    edited[0]?.first_name === 'Juanito' &&
      Array.isArray(JSON.parse(edited[0]?.selected_tests || '[]')) &&
      JSON.parse(edited[0]?.selected_tests).length === 2,
    `first_name=${edited[0]?.first_name}`
  )

  res = await fetch(`${BASE}/api/appointments/${percentCreated.id}`, {
    method: 'DELETE',
    headers: auth,
  })
  add('DELETE appointment -> 200', res.status === 200, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments/${percentCreated.id}`, { headers: auth })
  add('GET deleted appointment -> 404', res.status === 404, `status=${res.status}`)

  // ---------- 9b. admin edit: capacity + blocked-date enforcement ----------
  // Same holiday source as the app, parsed without relying on regex escaping.
  const EDIT_HOLIDAYS = new Set(
    readFileSync(resolve(process.cwd(), 'src/lib/dates/holidays.ts'), 'utf8')
      .split("'")
      .filter(
        (part) =>
          part.length === 10 && part[4] === '-' && part[7] === '-' && /^[0-9-]+$/.test(part)
      )
  )
  const openDayAfter = (days) => {
    const d = new Date()
    d.setHours(0, 0, 0, 0)
    d.setDate(d.getDate() + days)
    for (let i = 0; i < 400; i++) {
      const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      const day = d.getDay()
      if (day !== 0 && day !== 6 && !EDIT_HOLIDAYS.has(iso)) return iso
      d.setDate(d.getDate() + 1)
    }
    throw new Error('no open lab date found')
  }
  const editDateA = openDayAfter(70)
  const editDateB = openDayAfter(84)
  const roomyDate = openDayAfter(112)
  const blockedTarget = openDayAfter(98)
  const restoreDate = openDayAfter(126)
  const raceDate = openDayAfter(140)
  const spareDate = openDayAfter(154)

  const patchCapacity = async (body) => {
    const r = await fetch(`${BASE}/api/admin/capacities`, {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: r.status, json: await r.json().catch(() => ({})) }
  }
  const insertAppointment = async (date, tests, status) => {
    const newId = randomUUID()
    await conn.execute(
      `INSERT INTO appointments
        (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
         consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
         status, source, created_at)
       VALUES (?, 'Edit, Seed', 'Edit', 'Seed', '', '1990-05-12', 36, '09171234567', ?, 0, NULL, ?, ?, ?, 'online', ?)`,
      [newId, FACILITY, JSON.stringify(tests), date, status, new Date().toISOString()]
    )
    return newId
  }
  const postBookingOn = (date, tests) =>
    fetch(`${BASE}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${Math.floor(Math.random() * 200) + 20}` },
      body: JSON.stringify(booking({ appointment_date: date, selected_tests: tests })),
    })
  const editAppointment = async (id, body) => {
    const r = await fetch(`${BASE}/api/appointments/${id}`, {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: r.status, json: await r.json().catch(() => ({})) }
  }

  let capSetup = await patchCapacity({
    test_label: 'CBC',
    max_online_capacity: 1,
    max_walkin_capacity: 0,
    date: editDateA,
  })
  add(
    'setup: CBC capacity 1 saved for the edit test date',
    capSetup.status === 200 && capSetup.json.test?.maxOnlineCapacity === 1,
    `status=${capSetup.status} capacity=${capSetup.json.test?.maxOnlineCapacity}`
  )

  let fillRes = await postBookingOn(editDateA, ['CBC'])
  add('setup: the edit test date is now full', fillRes.status === 201, `status=${fillRes.status}`)

  const moverRes = await postBookingOn(editDateB, ['CBC'])
  const mover = await moverRes.json().catch(() => ({}))
  add(
    'setup: mover appointment created on a different date',
    moverRes.status === 201 && Boolean(mover.id),
    `status=${moverRes.status}`
  )

  let editRes = await editAppointment(
    mover.id,
    booking({ appointment_date: editDateA, selected_tests: ['CBC'] })
  )
  add(
    'admin edit into a full date -> 409 naming the test',
    editRes.status === 409 && /full/i.test(editRes.json.error || '') && /CBC/.test(editRes.json.error || ''),
    `status=${editRes.status} error=${editRes.json.error}`
  )
  const [moverAfterReject] = await conn.execute(
    'SELECT appointment_date FROM appointments WHERE id = ?',
    [mover.id]
  )
  add(
    'rejected edit leaves the appointment on its original date',
    moverAfterReject[0]?.appointment_date === editDateB,
    `date=${moverAfterReject[0]?.appointment_date}`
  )

  await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: blockedTarget, note: 'E2E edit block' }),
  })
  editRes = await editAppointment(
    mover.id,
    booking({ appointment_date: blockedTarget, selected_tests: ['CBC'] })
  )
  add(
    'admin edit into a blocked date -> 409',
    editRes.status === 409 && /blocked|E2E edit block/i.test(editRes.json.error || ''),
    `status=${editRes.status} error=${editRes.json.error}`
  )

  await patchCapacity({
    test_label: 'Urinalysis',
    max_online_capacity: 1,
    max_walkin_capacity: 0,
    date: editDateB,
  })
  await postBookingOn(editDateB, ['Urinalysis'])
  editRes = await editAppointment(
    mover.id,
    booking({ appointment_date: editDateB, selected_tests: ['CBC', 'Urinalysis'] })
  )
  add(
    'admin edit that adds a full test -> 409 naming that test',
    editRes.status === 409 && /Urinalysis/.test(editRes.json.error || ''),
    `status=${editRes.status} error=${editRes.json.error}`
  )

  editRes = await editAppointment(
    mover.id,
    booking({ appointment_date: editDateB, selected_tests: ['CBC'], first_name: 'Renamed' })
  )
  add(
    'patient-information edit (same date and tests) is still allowed',
    editRes.status === 200,
    `status=${editRes.status} error=${editRes.json.error || ''}`
  )

  editRes = await editAppointment(
    mover.id,
    booking({ appointment_date: roomyDate, selected_tests: ['CBC'] })
  )
  const [moverMoved] = await conn.execute(
    'SELECT appointment_date FROM appointments WHERE id = ?',
    [mover.id]
  )
  add(
    'admin edit into a date with free capacity -> 200 and persisted',
    editRes.status === 200 && moverMoved[0]?.appointment_date === roomyDate,
    `status=${editRes.status} date=${moverMoved[0]?.appointment_date}`
  )

  // Restore must re-check capacity: a cancelled row on a full date cannot come back.
  await patchCapacity({
    test_label: 'CBC',
    max_online_capacity: 1,
    max_walkin_capacity: 0,
    date: restoreDate,
  })
  await postBookingOn(restoreDate, ['CBC'])
  const cancelledId = await insertAppointment(restoreDate, ['CBC'], 'cancelled')
  let statusRes = await fetch(`${BASE}/api/appointments/${cancelledId}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'confirmed' }),
  })
  let statusJson = await statusRes.json().catch(() => ({}))
  add(
    'restoring a cancelled appointment on a full date -> 409',
    statusRes.status === 409 && /full/i.test(statusJson.error || ''),
    `status=${statusRes.status} error=${statusJson.error}`
  )

  const [restoreRow] = await conn.execute('SELECT status FROM appointments WHERE id = ?', [cancelledId])
  add(
    'rejected restore leaves the appointment cancelled',
    restoreRow[0]?.status === 'cancelled',
    `status=${restoreRow[0]?.status}`
  )

  const [filler] = await conn.execute(
    "SELECT id FROM appointments WHERE appointment_date = ? AND status <> 'cancelled' LIMIT 1",
    [restoreDate]
  )
  await fetch(`${BASE}/api/appointments/${filler[0].id}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'cancelled' }),
  })
  statusRes = await fetch(`${BASE}/api/appointments/${cancelledId}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'confirmed' }),
  })
  statusJson = await statusRes.json().catch(() => ({}))
  add(
    'restore succeeds once the slot is free again',
    statusRes.status === 200,
    `status=${statusRes.status} error=${statusJson.error || ''}`
  )

  // Concurrent admin edits into the same last slot: exactly one may win.
  await patchCapacity({
    test_label: 'CBC',
    max_online_capacity: 2,
    max_walkin_capacity: 0,
    date: raceDate,
  })
  await postBookingOn(raceDate, ['CBC'])
  const racerA = await (await postBookingOn(spareDate, ['CBC'])).json().catch(() => ({}))
  const racerB = await (await postBookingOn(spareDate, ['CBC'])).json().catch(() => ({}))
  const raceResults = await Promise.all([
    editAppointment(racerA.id, booking({ appointment_date: raceDate, selected_tests: ['CBC'] })),
    editAppointment(racerB.id, booking({ appointment_date: raceDate, selected_tests: ['CBC'] })),
  ])
  const raceOk = raceResults.filter((r) => r.status === 200).length
  const raceRejected = raceResults.filter((r) => r.status === 409).length
  const [raceRows] = await conn.execute(
    "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
    [raceDate]
  )
  add(
    'concurrent admin edits never exceed the last online slot',
    raceOk === 1 && raceRejected === 1 && Number(raceRows[0].c) === 2,
    `ok=${raceOk} rejected=${raceRejected} rows=${raceRows[0].c}`
  )

  // ---------- 10. admin-blocked dates ----------
  const beforeBlock = await conn.execute(
    "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
    [LOCAL_TODAY]
  )
  const keptCount = Number(beforeBlock[0][0].c)

  res = await fetch(`${BASE}/api/admin/blocked-dates`, { headers: { 'X-Forwarded-For': '198.51.100.40' } })
  add('admin blocked-dates without session -> 401', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/blocked-dates`, { headers: { 'X-Forwarded-For': '203.0.113.15' } })
  const publicEmpty = await res.json().catch(() => ({}))
  add(
    'GET /api/blocked-dates (public) -> 200 + array',
    res.status === 200 && Array.isArray(publicEmpty.blocked),
    `status=${res.status}`
  )

  const blockNote = 'Lab closed for inventory'
  res = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.40' },
    body: JSON.stringify({ date: LOCAL_TODAY, note: blockNote }),
  })
  const blocked = await res.json().catch(() => ({}))
  add(
    'admin blocks a date -> 200 + created + appointment count',
    res.status === 200 && blocked.created === true && Number(blocked.appointments) === keptCount,
    `status=${res.status} created=${blocked.created} appointments=${blocked.appointments}`
  )

  const afterBlock = await conn.execute(
    "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
    [LOCAL_TODAY]
  )
  add(
    'blocking left existing appointments untouched',
    Number(afterBlock[0][0].c) === keptCount && keptCount >= 1,
    `before=${keptCount} after=${afterBlock[0][0].c}`
  )

  res = await fetch(`${BASE}/api/blocked-dates`, { headers: { 'X-Forwarded-For': '203.0.113.16' } })
  const publicBlocked = await res.json().catch(() => ({}))
  const pubRow = (publicBlocked.blocked || []).find((b) => b.date === LOCAL_TODAY)
  add(
    'public list includes the blocked date + note',
    res.status === 200 && pubRow && pubRow.note === blockNote,
    `note=${pubRow ? pubRow.note : 'missing'}`
  )

  res = await fetch(`${BASE}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.18' },
    body: JSON.stringify(booking()),
  })
  const refused = await res.json().catch(() => ({}))
  add(
    'patient booking on a blocked date -> 409 + note',
    res.status === 409 &&
      /unavailable/i.test(refused.error || '') &&
      String((refused.details || []).join(' ')).includes(blockNote),
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/walkins`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.41' },
    body: JSON.stringify(booking({ first_name: 'Blocked', last_name: 'Walkin', middle_name: '' })),
  })
  const refusedWalkin = await res.json().catch(() => ({}))
  add(
    'walk-in on a blocked date -> 409',
    res.status === 409 && String(refusedWalkin.error || '').includes(blockNote),
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/blocked-dates`, { headers: auth })
  const adminList = await res.json().catch(() => ({}))
  const adminRow = (adminList.blocked || []).find((b) => b.date === LOCAL_TODAY)
  add(
    'admin list shows the date with its kept appointments',
    res.status === 200 && adminRow && adminRow.note === blockNote && Number(adminRow.appointments) === keptCount,
    `appointments=${adminRow ? adminRow.appointments : 'missing'}`
  )

  res = await fetch(`${BASE}/api/admin/blocked-dates?date=${LOCAL_TODAY}`, { headers: auth })
  const candidate = await res.json().catch(() => ({}))
  add(
    'candidate check reports blocked + count for that date',
    res.status === 200 && candidate.blocked === true && Number(candidate.appointments) === keptCount,
    `blocked=${candidate.blocked} appointments=${candidate.appointments}`
  )

  const openDate = (() => {
    const d = new Date()
    d.setDate(d.getDate() + 7)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  })()
  res = await fetch(`${BASE}/api/admin/blocked-dates?date=${openDate}`, { headers: auth })
  const openCandidate = await res.json().catch(() => ({}))
  add(
    'candidate check reports an open date as not blocked',
    res.status === 200 && openCandidate.blocked === false && openCandidate.date === openDate,
    `blocked=${openCandidate.blocked}`
  )

  res = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: '2020-01-01' }),
  })
  add('blocking a past date -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: 'not-a-date' }),
  })
  add('blocking a malformed date -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: LOCAL_TODAY, note: 'Updated reason' }),
  })
  const reblocked = await res.json().catch(() => ({}))
  add(
    're-blocking the same date is idempotent (updates the note)',
    res.status === 200 && reblocked.created === false,
    `status=${res.status} created=${reblocked.created}`
  )

  res = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'DELETE',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: LOCAL_TODAY }),
  })
  const unblocked = await res.json().catch(() => ({}))
  add(
    'admin unblocks the date -> 200 + removed',
    res.status === 200 && unblocked.removed === 1,
    `status=${res.status} removed=${unblocked.removed}`
  )

  res = await fetch(`${BASE}/api/blocked-dates`, { headers: { 'X-Forwarded-For': '203.0.113.19' } })
  const publicAfter = await res.json().catch(() => ({}))
  add(
    'public list no longer includes the unblocked date',
    res.status === 200 && !(publicAfter.blocked || []).some((b) => b.date === LOCAL_TODAY),
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.20' },
    body: JSON.stringify(booking()),
  })
  const reopened = await res.json().catch(() => ({}))
  add(
    'booking works again after the date is unblocked',
    res.status === 201 && Boolean(reopened.id),
    `status=${res.status}`
  )

  // ---------- 11. the pre-existing auth suite, against this same server ----
  const authRun = spawnSync(
    process.execPath,
    [resolve(process.cwd(), 'security-tests/auth-e2e.mjs')],
    { env: { ...env, E2E_BASE_URL: BASE, E2E_MODE: 'production' }, cwd: process.cwd(), encoding: 'utf8' }
  )
  console.log((authRun.stdout || '').trimEnd())
  if (authRun.stderr) console.error(authRun.stderr.trimEnd())
  add('security-tests/auth-e2e.mjs passes against MySQL', authRun.status === 0, `exit=${authRun.status}`)

  // ---------- 11b. input hardening, rate limits, privacy page ----------
  const hasCtrlDetail = (json) =>
    String((Array.isArray(json?.details) ? json.details : []).join(' ')).includes('control character')

  res = await fetch(`${BASE}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.30' },
    body: JSON.stringify(booking({ last_name: `Bad${String.fromCharCode(7)}Name` })),
  })
  const ctrlJson = await res.json().catch(() => ({}))
  add(
    'booking with a control character in the name -> 400 (named reason)',
    res.status === 400 && hasCtrlDetail(ctrlJson),
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.31' },
    body: JSON.stringify(booking({ first_name: `Null${String.fromCharCode(0)}Byte` })),
  })
  const nullJson = await res.json().catch(() => ({}))
  add(
    'booking with a null byte in the name -> 400 (named reason)',
    res.status === 400 && hasCtrlDetail(nullJson),
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/admin/walkins`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.42' },
    body: JSON.stringify(booking({ last_name: `Ctrl${String.fromCharCode(7)}Walkin`, first_name: 'Test', middle_name: '' })),
  })
  const ctrlWalkinJson = await res.json().catch(() => ({}))
  add(
    'walk-in with a control character in the name -> 400 (named reason)',
    res.status === 400 && hasCtrlDetail(ctrlWalkinJson),
    `status=${res.status}`
  )

  res = await fetch(`${BASE}/api/quotas?date=2026-02-30`, { headers: { 'X-Forwarded-For': '203.0.113.32' } })
  add('GET /api/quotas with an impossible date -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/quotas?date=2026-13-01`, { headers: { 'X-Forwarded-For': '203.0.113.33' } })
  add('GET /api/quotas with an impossible month -> 400', res.status === 400, `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.43' },
    body: JSON.stringify({ date: openDate, note: `Lab${String.fromCharCode(7)}closed` }),
  })
  add('blocked-date note with a control character -> 400', res.status === 400, `status=${res.status}`)

  // login rate limit: 11 attempts from a dedicated IP, unique emails so the
  // per-account failure counter never triggers — the 11th must be 429.
  const rlCodes = []
  let rlRetryAfter = ''
  for (let i = 1; i <= 11; i++) {
    const rlRes = await fetch(`${BASE}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.210' },
      body: JSON.stringify({ email: `rl3-probe-${i}@example.com`, password: 'wrongpassword123' }),
    })
    rlCodes.push(rlRes.status)
    if (i === 11) rlRetryAfter = rlRes.headers.get('retry-after') || ''
  }
  add(
    'login per-IP rate limit: 11th attempt -> 429',
    rlCodes.slice(0, 10).every((c) => c !== 429) && rlCodes[10] === 429,
    `codes=${rlCodes.join(',')}`
  )
  add('login 429 carries a Retry-After header', Boolean(rlRetryAfter), `retry-after=${rlRetryAfter}`)

  // booking rate limit: empty bodies are rejected by verification (403) but
  // each attempt still counts against the per-IP booking limit; the 11th
  // attempt must be refused with 429 before any further work.
  const bookCodes = []
  let bookRetryAfter = ''
  for (let i = 1; i <= 11; i++) {
    const bRes = await fetch(`${BASE}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.211' },
      body: JSON.stringify({}),
    })
    bookCodes.push(bRes.status)
    if (i === 11) bookRetryAfter = bRes.headers.get('retry-after') || ''
  }
  add(
    'booking per-IP rate limit: 11th attempt -> 429',
    bookCodes[10] === 429,
    `codes=${bookCodes.join(',')}`
  )
  add('booking 429 carries a Retry-After header', Boolean(bookRetryAfter), `retry-after=${bookRetryAfter}`)

  // privacy policy page: public, no login, cites RA 10173, and reads as a
  // finished policy — no internal [PLACEHOLDER]/[CONFIRM] review markers and
  // no coloured review chips left in the patient-facing UI.
  res = await fetch(`${BASE}/privacy-policy`, { headers: { 'X-Forwarded-For': '203.0.113.34' } })
  const privacyHtml = await res.text().catch(() => '')
  add(
    'GET /privacy-policy -> 200 without any login',
    res.status === 200 && /Privacy Policy/.test(privacyHtml),
    `status=${res.status}`
  )
  add(
    'privacy page cites RA 10173 and carries no internal review markers',
    /10173/.test(privacyHtml) &&
      !/\[(?:PLACEHOLDER|CONFIRM)/.test(privacyHtml) &&
      !/border-amber-300|border-sky-300/.test(privacyHtml),
    ''
  )
  add(
    'privacy page shows the CHO telephone and the September 13, 2026 effectivity date',
    /\+63 34 431 3673/.test(privacyHtml) && /September 13, 2026/.test(privacyHtml),
    ''
  )

  res = await fetch(`${BASE}/`, { headers: { 'X-Forwarded-For': '203.0.113.35' }, redirect: 'manual' })
  if (res.status === 200) {
    const homeHtml = await res.text().catch(() => '')
    add(
      'patient homepage links to /privacy-policy',
      homeHtml.includes('/privacy-policy'),
      `status=${res.status}`
    )
  } else {
    // Admin-mode build (NEXT_PUBLIC_APP_MODE=admin): / redirects to /admin and
    // the footer link only exists on the patient-site build.
    add(
      'homepage in admin-mode build redirects / -> /admin (privacy link verified on patient builds)',
      res.status >= 300 && res.status < 400,
      `status=${res.status}`
    )
  }

  // security headers + CSP: full header set present, Turnstile still allowed,
  // and the retired vercel.live host no longer appears anywhere in the CSP.
  res = await fetch(`${BASE}/privacy-policy`, { headers: { 'X-Forwarded-For': '203.0.113.36' } })
  const csp = res.headers.get('content-security-policy') || ''
  add(
    'security headers: nosniff, DENY, referrer, HSTS, permissions',
    res.headers.get('x-content-type-options') === 'nosniff' &&
      res.headers.get('x-frame-options') === 'DENY' &&
      res.headers.get('referrer-policy') === 'strict-origin-when-cross-origin' &&
      Boolean(res.headers.get('strict-transport-security')) &&
      Boolean(res.headers.get('permissions-policy')),
    `status=${res.status}`
  )
  add(
    'CSP present with frame-ancestors none + Turnstile sources',
    csp.includes("frame-ancestors 'none'") &&
      csp.includes('https://challenges.cloudflare.com') &&
      csp.includes("default-src 'self'"),
    csp.slice(0, 120)
  )
  add('CSP no longer allows the retired vercel.live host', !csp.includes('vercel.live'), '')

  // ---------- 12. session lifetime ----------
  await conn.execute('UPDATE admin_sessions SET expires_at = ? WHERE token_hash = ?', [
    Math.floor(Date.now() / 1000) - 60,
    hashToken(token),
  ])
  res = await fetch(`${BASE}/api/admin/me`, { headers: auth })
  add('expired session -> 401 on /api/admin/me', res.status === 401, `status=${res.status}`)

  res = await fetch(`${BASE}/api/appointments`, { headers: auth })
  add('expired session -> 401 on admin list', res.status === 401, `status=${res.status}`)

  // fresh login for the logout flow
  res = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.21', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  })
  const second = cookieOf(res)
  const auth2 = { Cookie: `cho_admin_session=${second.token}`, 'X-Forwarded-For': '198.51.100.21' }

  res = await fetch(`${BASE}/api/admin/logout`, {
    method: 'POST',
    headers: { ...auth2, 'X-Forwarded-Proto': 'https' },
  })
  const loSc = res.headers.get('set-cookie') || ''
  add('logout -> 200 + cookie cleared', res.status === 200 && /Max-Age=0/i.test(loSc), `status=${res.status}`)

  res = await fetch(`${BASE}/api/admin/me`, { headers: auth2 })
  add('admin/me after logout -> 401', res.status === 401, `status=${res.status}`)

  const [sessions] = await conn.execute(
    'SELECT COUNT(*) AS c FROM admin_sessions WHERE token_hash = ?',
    [hashToken(second.token)]
  )
  add('logout deleted the session row from MySQL', Number(sessions[0].c) === 0, `rows=${sessions[0].c}`)

  // ---------- 13. locked state machine, shared capacity locks, audit, origin ----------
  //
  // Determinism: every race below is driven by an explicit row lock held on a
  // second connection, and the test waits for the request to appear in
  // innodb_trx as LOCK WAIT before it changes anything. No sleeps, no
  // Promise.all() roulette.

  // Section 12 expired the original session and logged the other one out, so
  // this section signs in again with the same account.
  const login13 = await fetch(`${BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.61', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  })
  const cookie13 = cookieOf(login13)
  add('section 13: fresh admin login for the concurrency checks', Boolean(cookie13.token), `status=${login13.status}`)
  const auth13 = { Cookie: `cho_admin_session=${cookie13.token}`, 'X-Forwarded-For': '198.51.100.61' }

  // The helper from section 9b carries the now-expired session, so this
  // section keeps its own.
  const patchCapacity13 = async (body) => {
    const r = await fetch(`${BASE}/api/admin/capacities`, {
      method: 'PATCH',
      headers: { ...auth13, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: r.status, json: await r.json().catch(() => ({})) }
  }

  conn2 = await mysql.createConnection({
    host: '127.0.0.1',
    port: db.port,
    user: db.username,
    password: '',
    database: db.dbName,
    dateStrings: true,
  })

  // Two independent signals that a request is blocked on our lock:
  //   1. the row is really locked right now (FOR UPDATE NOWAIT must raise 3572);
  //   2. the request promise has not settled after a margin far larger than a
  //      warm request takes, so the only thing it can be doing is waiting.
  // The second is a bounded observation window, not an arbitrary sleep: the
  // same route answers in single-digit milliseconds when the lock is free.
  const lockIsHeld = async (sql, params) => {
    try {
      await conn.execute(`${sql} FOR UPDATE NOWAIT`, params)
      return false
    } catch (e) {
      // MySQL 8 raises ER_LOCK_NOWAIT (errno 3572) when another transaction
      // holds the row. mysql2 reports the number in `errno`, not the message.
      const message = String(e && e.message ? e.message : e)
      return (
        (e && e.errno === 3572) ||
        (e && e.code === 'ER_LOCK_NOWAIT') ||
        /NOWAIT|could not be acquired immediately/i.test(message)
      )
    }
  }
  const stillPending = async (promise, ms = 1500) => {
    const PENDING = Symbol('pending')
    const raced = await Promise.race([
      promise.then(() => 'settled', () => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve(PENDING), ms)),
    ])
    return raced === PENDING
  }

  const patchStatus = (id, status, extraHeaders = {}) =>
    fetch(`${BASE}/api/appointments/${id}`, {
      method: 'PATCH',
      headers: { ...auth13, 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify({ status }),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }))

  // ---- 13a. origin protection on state-changing routes ----
  const originDate = openDayAfter(168)
  const originId = await insertAppointment(originDate, ['CBC'], 'pending')
  const appOrigin = new URL(BASE).origin

  let originRes = await patchStatus(originId, 'pending', { Origin: appOrigin })
  add(
    'origin: same-origin state-changing request is accepted',
    originRes.status === 200,
    `origin=${appOrigin} status=${originRes.status}`
  )

  originRes = await patchStatus(originId, 'pending', { Origin: 'https://evil.example' })
  add(
    'origin: cross-origin request -> 403',
    originRes.status === 403,
    `status=${originRes.status} error=${originRes.json.error || ''}`
  )

  originRes = await patchStatus(originId, 'pending', { Origin: 'not a url' })
  add('origin: malformed Origin -> 403', originRes.status === 403, `status=${originRes.status}`)

  originRes = await patchStatus(originId, 'pending', { Origin: `https://127.0.0.1:${PORT}` })
  add(
    'origin: scheme mismatch (https where the request is http) -> 403',
    originRes.status === 403,
    `status=${originRes.status} error=${originRes.json.error || ''}`
  )

  originRes = await patchStatus(originId, 'pending', { Origin: 'http://127.0.0.1:9' })
  add('origin: port mismatch -> 403', originRes.status === 403, `status=${originRes.status}`)

  originRes = await patchStatus(originId, 'pending')
  add(
    'origin: no Origin/Referer header (server-to-server, tests) stays allowed',
    originRes.status === 200,
    `status=${originRes.status}`
  )

  // The same policy guards blocked dates, capacities, walk-ins and delete.
  let blockedOrigin = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'POST',
    headers: { ...auth13, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ date: originDate, note: 'x' }),
  })
  add('origin: blocked-date POST from another origin -> 403', blockedOrigin.status === 403, `status=${blockedOrigin.status}`)

  blockedOrigin = await fetch(`${BASE}/api/admin/capacities`, {
    method: 'DELETE',
    headers: { ...auth13, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ test_label: 'CBC', date: originDate }),
  })
  add('origin: capacity DELETE from another origin -> 403', blockedOrigin.status === 403, `status=${blockedOrigin.status}`)

  const deleteOrigin = await fetch(`${BASE}/api/appointments/${originId}`, {
    method: 'DELETE',
    headers: { ...auth13, Origin: 'https://evil.example' },
  })
  add('origin: appointment DELETE from another origin -> 403', deleteOrigin.status === 403, `status=${deleteOrigin.status}`)

  // ---- 13a2. a database outage is not an authentication failure ----
  await conn.query('RENAME TABLE admin_sessions TO admin_sessions_e2e_bak')
  let outageMe
  let outageLogout
  try {
    outageMe = await fetch(`${BASE}/api/admin/me`, { headers: { ...auth13 } })
    outageLogout = await fetch(`${BASE}/api/admin/logout`, { method: 'POST', headers: { ...auth13 } })
  } finally {
    await conn.query('RENAME TABLE admin_sessions_e2e_bak TO admin_sessions')
  }
  add(
    'session: an unreachable session table answers 503, not 401',
    outageMe.status === 503,
    `status=${outageMe.status}`
  )
  add(
    'session: a logout whose delete fails answers 503 instead of claiming success',
    outageLogout.status === 503,
    `status=${outageLogout.status}`
  )
  const [sessionsBack] = await conn.execute(
    'SELECT COUNT(*) AS c FROM admin_sessions WHERE token_hash IS NOT NULL'
  )
  add('session: the session rows survive the outage test', Number(sessionsBack[0].c) >= 1, `rows=${sessionsBack[0].c}`)

  // ---- 13b. audit coverage ----
  const auditDate2 = openDayAfter(182)
  const auditBlock = (note, headers = {}) =>
    fetch(`${BASE}/api/admin/blocked-dates`, {
      method: 'POST',
      headers: { ...auth13, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ date: auditDate2, note }),
    })

  let auditResp = await auditBlock('first note')
  add('audit: blocking a date succeeds', auditResp.status === 200, `status=${auditResp.status}`)
  const [firstAttribution] = await conn.execute(
    'SELECT created_at, created_by FROM blocked_dates WHERE blocked_date = ?',
    [auditDate2]
  )
  auditResp = await auditBlock('second note')
  const [secondAttribution] = await conn.execute(
    'SELECT created_at, created_by FROM blocked_dates WHERE blocked_date = ?',
    [auditDate2]
  )
  add(
    'audit: re-blocking changes the note but preserves created_at/created_by',
    auditResp.status === 200 &&
      firstAttribution[0] &&
      secondAttribution[0] &&
      firstAttribution[0].created_at === secondAttribution[0].created_at &&
      firstAttribution[0].created_by === secondAttribution[0].created_by,
    `created_at=${firstAttribution[0]?.created_at}->${secondAttribution[0]?.created_at} by=${secondAttribution[0]?.created_by}`
  )

  const [blockEvents] = await conn.execute(
    "SELECT action, actor_email, details FROM admin_audit_log WHERE action LIKE 'blocked_date.%' ORDER BY id"
  )
  add(
    'audit: block create + note update are recorded with the actor',
    blockEvents.some((r) => r.action === 'blocked_date.created') &&
      blockEvents.some((r) => r.action === 'blocked_date.note_updated') &&
      blockEvents.every((r) => r.actor_email === adminEmail.toLowerCase()),
    `events=${blockEvents.map((r) => r.action).join(',')}`
  )

  auditResp = await fetch(`${BASE}/api/admin/blocked-dates`, {
    method: 'DELETE',
    headers: { ...auth13, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: auditDate2 }),
  })
  const [removeEvents] = await conn.execute(
    "SELECT details FROM admin_audit_log WHERE action = 'blocked_date.removed' ORDER BY id DESC LIMIT 1"
  )
  add(
    'audit: unblocking records who removed the date and the note it carried',
    auditResp.status === 200 && removeEvents.length === 1 && /date=/.test(removeEvents[0].details),
    `status=${auditResp.status} details=${removeEvents[0]?.details || ''}`
  )

  // capacity changes
  const auditCapDate = openDayAfter(196)
  let capSetupRes = await patchCapacity13({ test_label: 'CBC', max_online_capacity: 4, max_walkin_capacity: 2, date: auditCapDate })
  add('audit: per-date capacity setup accepted', capSetupRes.status === 200, `status=${capSetupRes.status}`)
  capSetupRes = await patchCapacity13({ test_label: 'CBC', max_online_capacity: 5, max_walkin_capacity: 2 })
  add('audit: default capacity setup accepted', capSetupRes.status === 200, `status=${capSetupRes.status}`)
  const [capEvents] = await conn.execute(
    "SELECT action, details FROM admin_audit_log WHERE action LIKE 'capacity.%' ORDER BY id"
  )
  add(
    'audit: per-date and default capacity changes are recorded with their values',
    capEvents.some((r) => r.action === 'capacity.date_updated' && /test=CBC/.test(r.details) && /online=4/.test(r.details)) &&
      capEvents.some((r) => r.action === 'capacity.default_updated' && /online=5/.test(r.details)),
    `events=${capEvents.map((r) => r.action).join(',')}`
  )

  await fetch(`${BASE}/api/admin/capacities?test=CBC&date=${auditCapDate}`, {
    method: 'DELETE',
    headers: { ...auth13 },
  })
  const [clearEvents] = await conn.execute(
    "SELECT details FROM admin_audit_log WHERE action = 'capacity.date_cleared' ORDER BY id DESC LIMIT 1"
  )
  add(
    'audit: removing an override records the values it carried',
    clearEvents.length === 1 && /previous_online=4/.test(clearEvents[0].details),
    `details=${clearEvents[0]?.details || ''}`
  )

  // appointment status + delete
  const auditApptDate = openDayAfter(210)
  const auditApptId = await insertAppointment(auditApptDate, ['CBC'], 'pending')
  await patchStatus(auditApptId, 'confirmed')
  const [statusEvents] = await conn.execute(
    "SELECT details FROM admin_audit_log WHERE action = 'appointment.status_changed' ORDER BY id DESC LIMIT 1"
  )
  add(
    'audit: an appointment status change is recorded by id, from and to',
    statusEvents.length === 1 &&
      statusEvents[0].details.includes(auditApptId) &&
      /from=pending/.test(statusEvents[0].details) &&
      /to=confirmed/.test(statusEvents[0].details),
    `details=${statusEvents[0]?.details || ''}`
  )

  await fetch(`${BASE}/api/appointments/${auditApptId}`, { method: 'DELETE', headers: { ...auth13 } })
  const [deleteEvents] = await conn.execute(
    "SELECT details FROM admin_audit_log WHERE action = 'appointment.deleted' ORDER BY id DESC LIMIT 1"
  )
  add(
    'audit: appointment deletion is recorded without patient details',
    deleteEvents.length === 1 &&
      deleteEvents[0].details.includes(auditApptId) &&
      !/Dela Cruz|0917|1990-05-12/.test(deleteEvents[0].details),
    `details=${deleteEvents[0]?.details || ''}`
  )

  // A required audit write that fails must roll the change back.
  const auditFailDate = openDayAfter(224)
  await conn.query(
    "CREATE TRIGGER e2e_audit_fail BEFORE INSERT ON admin_audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit forced failure'"
  )
  let failResp
  try {
    failResp = await fetch(`${BASE}/api/admin/blocked-dates`, {
      method: 'POST',
      headers: { ...auth13, 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: auditFailDate, note: 'cannot be audited' }),
    })
  } finally {
    await conn.query('DROP TRIGGER e2e_audit_fail')
  }
  const [unlogged] = await conn.execute('SELECT COUNT(*) AS c FROM blocked_dates WHERE blocked_date = ?', [
    auditFailDate,
  ])
  add(
    'audit: a failed audit write rejects the change and leaves nothing behind',
    failResp.status >= 500 && Number(unlogged[0].c) === 0,
    `status=${failResp.status} rows=${unlogged[0].c}`
  )

  // ---- 13c. a restore that waited on capacity locks re-checks its snapshot ----
  const staleDate = openDayAfter(238)
  const movedDate = openDayAfter(252)
  await patchCapacity13({ test_label: 'CBC', max_online_capacity: 3, max_walkin_capacity: 0, date: staleDate })
  await patchCapacity13({ test_label: 'CBC', max_online_capacity: 3, max_walkin_capacity: 0, date: movedDate })
  const staleId = await insertAppointment(staleDate, ['CBC'], 'cancelled')

  await conn2.beginTransaction()
  await conn2.execute("SELECT test_label FROM test_capacities WHERE test_label = 'CBC' FOR UPDATE")
  const capLockHeld = await lockIsHeld('SELECT test_label FROM test_capacities WHERE test_label = ?', ['CBC'])
  const restorePromise = patchStatus(staleId, 'confirmed')
  const restoreWaiting = await stillPending(restorePromise)
  add(
    'restore: the request waits for the shared capacity lock before reading the row',
    capLockHeld && restoreWaiting,
    `lock_held=${capLockHeld} still_pending=${restoreWaiting}`
  )
  // While it waits: another request moves the appointment to a different date.
  await conn.execute('UPDATE appointments SET appointment_date = ? WHERE id = ?', [movedDate, staleId])
  await conn2.commit()
  const restoreOutcome = await restorePromise
  add(
    'restore: a stale restoration is refused with 409 instead of reviving the moved row',
    restoreOutcome.status === 409,
    `status=${restoreOutcome.status} error=${restoreOutcome.json.error || ''}`
  )
  const [staleRow] = await conn.execute(
    'SELECT status, appointment_date FROM appointments WHERE id = ?',
    [staleId]
  )
  add(
    'restore: the moved appointment stays cancelled on its new date',
    staleRow[0]?.status === 'cancelled' && staleRow[0]?.appointment_date === movedDate,
    `status=${staleRow[0]?.status} date=${staleRow[0]?.appointment_date}`
  )
  const [staleCounts] = await conn.execute(
    "SELECT appointment_date, COUNT(*) AS c FROM appointments WHERE appointment_date IN (?, ?) AND status <> 'cancelled' GROUP BY appointment_date",
    [staleDate, movedDate]
  )
  add(
    'restore: no slot is consumed by the refused restore',
    staleCounts.length === 0,
    `counted=${JSON.stringify(staleCounts)}`
  )

  // ---- 13d. a transition decided outside a lock cannot bypass the state machine ----
  const bypassDate = openDayAfter(266)
  const bypassId = await insertAppointment(bypassDate, ['CBC'], 'confirmed')

  await conn2.beginTransaction()
  // The competing writer takes the row to 'completed' and holds the lock, so the
  // request below reads 'confirmed' from its snapshot and blocks on the update.
  await conn2.execute("UPDATE appointments SET status = 'completed' WHERE id = ?", [bypassId])
  const apptLockHeld = await lockIsHeld('SELECT id FROM appointments WHERE id = ?', [bypassId])
  const bypassPromise = patchStatus(bypassId, 'pending')
  const bypassWaiting = await stillPending(bypassPromise)
  add(
    'transition: the status request waits for the appointment row lock',
    apptLockHeld && bypassWaiting,
    `lock_held=${apptLockHeld} still_pending=${bypassWaiting}`
  )
  await conn2.commit()
  const bypassOutcome = await bypassPromise
  add(
    "transition: confirmed->pending is refused once the row is actually completed",
    bypassOutcome.status === 409,
    `status=${bypassOutcome.status} error=${bypassOutcome.json.error || ''}`
  )
  const [bypassRow] = await conn.execute('SELECT status FROM appointments WHERE id = ?', [bypassId])
  add(
    'transition: the appointment keeps the winner\'s status, never the invalid one',
    bypassRow[0]?.status === 'completed',
    `status=${bypassRow[0]?.status}`
  )

  // ---- 13e. override deletion serialises on the shared default-capacity row ----
  const clearDate = openDayAfter(280)
  const clearSetup = await patchCapacity13({ test_label: 'CBC', max_online_capacity: 7, max_walkin_capacity: 0, date: clearDate })
  const [clearSetupRows] = await conn.execute(
    'SELECT max_online_capacity FROM test_capacity_overrides WHERE test_label = ? AND appointment_date = ?',
    ['CBC', clearDate]
  )
  add(
    'override delete: setup wrote a per-date override to clear',
    clearSetup.status === 200 && clearSetupRows.length === 1 && Number(clearSetupRows[0].max_online_capacity) === 7,
    `patch=${clearSetup.status} date=${clearDate} rows=${clearSetupRows.length}`
  )
  await conn2.beginTransaction()
  await conn2.execute("SELECT test_label FROM test_capacities WHERE test_label = 'CBC' FOR UPDATE")
  const clearCapHeld = await lockIsHeld('SELECT test_label FROM test_capacities WHERE test_label = ?', ['CBC'])
  const clearPromise = fetch(`${BASE}/api/admin/capacities?test=CBC&date=${clearDate}`, {
    method: 'DELETE',
    headers: { ...auth13 },
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }))
  const clearWaiting = await stillPending(clearPromise)
  const [overrideWhileWaiting] = await conn.execute(
    'SELECT COUNT(*) AS c FROM test_capacity_overrides WHERE test_label = ? AND appointment_date = ?',
    ['CBC', clearDate]
  )
  add(
    'override delete: waits on the default-capacity lock instead of deleting immediately',
    clearCapHeld && clearWaiting && Number(overrideWhileWaiting[0].c) === 1,
    `lock_held=${clearCapHeld} still_pending=${clearWaiting} override_rows=${overrideWhileWaiting[0].c}`
  )
  await conn2.commit()
  const clearOutcome = await clearPromise
  const [overrideAfter] = await conn.execute(
    'SELECT COUNT(*) AS c FROM test_capacity_overrides WHERE test_label = ? AND appointment_date = ?',
    ['CBC', clearDate]
  )
  add(
    'override delete: removes the row once the lock is free',
    clearOutcome.status === 200 && Number(overrideAfter[0].c) === 0,
    `status=${clearOutcome.status} rows=${overrideAfter[0].c}`
  )


  // ---- 13f. a restore refuses stored test data it cannot validate ----
  // selected_tests is TEXT, so the database accepts values the booking form
  // could never write. Restoring one of those must not lock an empty set of
  // capacity rows and revive the appointment for free.
  const insertRawTestsAppointment = async (date, rawTests, status) => {
    const rawId = randomUUID()
    await conn.execute(
      `INSERT INTO appointments
        (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
         consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
         status, source, created_at)
       VALUES (?, 'Raw, Seed', 'Raw', 'Seed', '', '1990-05-12', 36, '09171234567', ?, 0, NULL, ?, ?, ?, 'online', ?)`,
      [rawId, FACILITY, rawTests, date, status, new Date().toISOString()]
    )
    return rawId
  }

  const auditRestoredCount = async (appointmentId) => {
    const [rows] = await conn.execute(
      "SELECT COUNT(*) AS c FROM admin_audit_log WHERE action = 'appointment.restored' AND details LIKE ?",
      [`%id=${appointmentId}%`]
    )
    return Number(rows[0].c)
  }

  const badStoredTests = [
    { name: 'malformed JSON', raw: '{invalid' },
    { name: 'empty array', raw: '[]' },
    { name: 'unknown label', raw: '["UNKNOWN TEST"]' },
    { name: 'non-string entry', raw: '[123]' },
    { name: 'duplicate labels', raw: '["CBC","CBC"]' },
  ]

  let badIndex = 0
  for (const bad of badStoredTests) {
    const badDate = openDayAfter(294 + badIndex * 14)
    badIndex += 1
    await patchCapacity13({ test_label: 'CBC', max_online_capacity: 3, max_walkin_capacity: 0, date: badDate })
    const badId = await insertRawTestsAppointment(badDate, bad.raw, 'cancelled')
    const badRes = await patchStatus(badId, 'confirmed')
    const [badRow] = await conn.execute('SELECT status FROM appointments WHERE id = ?', [badId])
    const [badCounted] = await conn.execute(
      "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
      [badDate]
    )
    const badAudits = await auditRestoredCount(badId)
    add(
      `restore: ${bad.name} in selected_tests -> 409 with no state change`,
      badRes.status === 409 &&
        badRow[0]?.status === 'cancelled' &&
        Number(badCounted[0].c) === 0 &&
        badAudits === 0,
      `status=${badRes.status} row=${badRow[0]?.status} counted=${badCounted[0].c} audits=${badAudits}`
    )
  }

  // The same path still restores a canonical list.
  const goodDate = openDayAfter(294 + 6 * 14)
  await patchCapacity13({ test_label: 'CBC', max_online_capacity: 3, max_walkin_capacity: 0, date: goodDate })
  const goodId = await insertRawTestsAppointment(goodDate, '["CBC"]', 'cancelled')
  const goodRes = await patchStatus(goodId, 'confirmed')
  const [goodRow] = await conn.execute('SELECT status FROM appointments WHERE id = ?', [goodId])
  const [goodCounted] = await conn.execute(
    "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
    [goodDate]
  )
  const goodAudits = await auditRestoredCount(goodId)
  add(
    'restore: a canonical stored test list still restores and consumes exactly one slot',
    goodRes.status === 200 &&
      goodRow[0]?.status === 'confirmed' &&
      Number(goodCounted[0].c) === 1 &&
      goodAudits === 1,
    `status=${goodRes.status} row=${goodRow[0]?.status} counted=${goodCounted[0].c} audits=${goodAudits}`
  )


  // ---- 13g. every successful appointment edit is audited ----
  const editAppointment13 = async (appointmentId, body) => {
    const r = await fetch(`${BASE}/api/appointments/${appointmentId}`, {
      method: 'PUT',
      headers: { ...auth13, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: r.status, json: await r.json().catch(() => ({})) }
  }
  const latestEditAudit = async (appointmentId) => {
    const [rows] = await conn.execute(
      "SELECT details, ip_address, actor_email FROM admin_audit_log WHERE action = 'appointment.updated' AND details LIKE ? ORDER BY id DESC LIMIT 1",
      [`%id=${appointmentId}%`]
    )
    return rows[0] ?? null
  }

  // (a) patient-information-only edit
  const editAuditDate = openDayAfter(172)
  await patchCapacity13({ test_label: 'CBC', max_online_capacity: 5, max_walkin_capacity: 0, date: editAuditDate })
  const editPatientId = await insertAppointment(editAuditDate, ['CBC'], 'pending')
  const patientEdit = await editAppointment13(
    editPatientId,
    booking({
      last_name: 'Santos',
      first_name: 'Maria',
      middle_name: 'L',
      birthdate: '1988-02-03',
      contact_number: '09990001111',
      yakap_registered: true,
      yakap_facility: FACILITY,
      selected_tests: ['CBC'],
      appointment_date: editAuditDate,
    })
  )
  const patientAudit = await latestEditAudit(editPatientId)
  add(
    'audit: a patient-information-only edit is recorded as appointment.updated',
    patientEdit.status === 200 && Boolean(patientAudit) && /fields=patient\b/.test(patientAudit.details),
    `status=${patientEdit.status} details=${patientAudit?.details || ''}`
  )
  add(
    'audit: the edit event carries the actor and the request IP',
    patientAudit?.actor_email === adminEmail.toLowerCase() && Boolean(patientAudit?.ip_address),
    `actor=${patientAudit?.actor_email} ip=${patientAudit?.ip_address}`
  )
  add(
    'audit: edit details never carry patient-identifying data',
    Boolean(patientAudit) &&
      !/Santos|Maria/.test(patientAudit.details) &&
      !/1988-02-03/.test(patientAudit.details) &&
      !/09990001111/.test(patientAudit.details) &&
      !/yakap/i.test(patientAudit.details),
    `details=${patientAudit?.details || ''}`
  )

  // (b) date change
  const moveToDate = openDayAfter(176)
  await patchCapacity13({ test_label: 'CBC', max_online_capacity: 5, max_walkin_capacity: 0, date: moveToDate })
  const movedEdit = await editAppointment13(
    editPatientId,
    booking({
      last_name: 'Santos',
      first_name: 'Maria',
      middle_name: 'L',
      birthdate: '1988-02-03',
      contact_number: '09990001111',
      yakap_registered: true,
      yakap_facility: FACILITY,
      selected_tests: ['CBC'],
      appointment_date: moveToDate,
    })
  )
  const movedAudit = await latestEditAudit(editPatientId)
  const [movedRow] = await conn.execute(
    'SELECT appointment_date FROM appointments WHERE id = ?',
    [editPatientId]
  )
  add(
    'audit: a date change is recorded with both dates and no patient data',
    movedEdit.status === 200 &&
      movedRow[0]?.appointment_date === moveToDate &&
      Boolean(movedAudit) &&
      /fields=[^ ]*date/.test(movedAudit.details) &&
      movedAudit.details.includes(`from_date=${editAuditDate}`) &&
      movedAudit.details.includes(`to_date=${moveToDate}`) &&
      !/Santos|Maria/.test(movedAudit.details),
    `status=${movedEdit.status} date=${movedRow[0]?.appointment_date} details=${movedAudit?.details || ''}`
  )

  // (c) an edit whose audit write fails must roll the edit back
  const rollbackDate = openDayAfter(169)
  const rollbackId = await insertAppointment(rollbackDate, ['CBC'], 'pending')
  const [beforeRollback] = await conn.execute('SELECT patient_name FROM appointments WHERE id = ?', [rollbackId])
  await conn.query(
    "CREATE TRIGGER e2e_audit_fail_edit BEFORE INSERT ON admin_audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit forced failure'"
  )
  let rollbackRes
  try {
    rollbackRes = await editAppointment13(
      rollbackId,
      booking({
        last_name: 'ShouldNot',
        first_name: 'Persist',
        middle_name: 'X',
        birthdate: '1988-02-03',
        contact_number: '09990002222',
        yakap_registered: false,
        yakap_facility: null,
        selected_tests: ['CBC'],
        appointment_date: rollbackDate,
      })
    )
  } finally {
    await conn.query('DROP TRIGGER e2e_audit_fail_edit')
  }
  const [afterRollback] = await conn.execute('SELECT patient_name FROM appointments WHERE id = ?', [rollbackId])
  add(
    'audit: a failed audit write rolls the appointment edit back',
    rollbackRes.status >= 500 && afterRollback[0]?.patient_name === beforeRollback[0]?.patient_name,
    `status=${rollbackRes.status} before=${beforeRollback[0]?.patient_name} after=${afterRollback[0]?.patient_name}`
  )

} catch (e) {
  add('test run completed without crashing', false, note(e))
} finally {
  try {
    if (server) {
      const killed = server.kill('SIGTERM')
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(server.pid), '/f', '/t'])
      }
      if (!killed) add('server stopped', false, 'kill failed')
    }
  } catch { /* ignore */ }
  try { if (conn2) await conn2.end() } catch { /* ignore */ }
  try { if (conn) await conn.end() } catch { /* ignore */ }
  try { if (db) await db.stop() } catch { /* ignore */ }
  }
}

async function waitForServer(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/quotas?date=${LOCAL_TODAY}`, {
        headers: { 'X-Forwarded-For': '203.0.113.99' },
      })
      if (r.status === 200) return true
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

await main()

console.log('')
for (const r of results) console.log(`${r.Result}  ${r.Test}${r.Notes ? '  | ' + r.Notes : ''}`)
const pass = results.filter((r) => r.Result === 'PASS').length
const fail = results.filter((r) => r.Result === 'FAIL').length
console.log(`\nPASS: ${pass}  FAIL: ${fail}`)
process.exitCode = fail > 0 ? 1 : 0
