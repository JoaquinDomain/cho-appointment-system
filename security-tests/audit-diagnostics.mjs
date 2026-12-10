// AUDIT DIAGNOSTICS — admin audit atomicity, capacity model, walk-in concurrency,
// appointment-edit capacity bypass.
//
// This is a DIAGNOSTIC, not a release gate: every check prints PASS, FINDING or
// INFO, and the process exits 0 when the diagnostics ran to completion. A
// FINDING means the implementation does not meet the documented/required rule —
// it does not mean this script is broken.
//
// It uses only a disposable MySQL 8.0 (mysql-memory-server) and a locally built
// Next.js server. It never touches production, and it prints no secrets.
//
//   node security-tests/audit-diagnostics.mjs
//
// Requires `npm run build` first (it starts `next start`).
/* eslint-disable @typescript-eslint/no-unused-expressions --
   Reporting idiom in this file is `condition ? pass(...) : finding(...)`;
   the call is the side effect and the expression value is intentionally unused. */
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { resolve } from 'node:path'
import { createDB } from 'mysql-memory-server'
import mysql from 'mysql2/promise'

const PORT = Number(process.env.E2E_AUDIT_PORT || 3102)
const BASE = `http://127.0.0.1:${PORT}`
const pad = (n) => String(n).padStart(2, '0')
const HOLIDAYS = new Set(
  readFileSync(resolve(process.cwd(), 'src/lib/dates/holidays.ts'), 'utf8')
    .split("'")
    .filter((part) => part.length === 10 && part[4] === '-' && part[7] === '-' && /^[0-9-]+$/.test(part))
)

function openDateAfter(days) {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + days)
  for (let i = 0; i < 400; i++) {
    const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const day = d.getDay()
    if (day !== 0 && day !== 6 && !HOLIDAYS.has(iso)) return iso
    d.setDate(d.getDate() + 1)
  }
  throw new Error('no open lab date found')
}

const DATE_A = openDateAfter(0)
const DATE_B = openDateAfter(14)
const DATE_C = openDateAfter(21)
const DATE_D = openDateAfter(28)
const DATE_E = openDateAfter(35)
const DATE_F = openDateAfter(42)
const DATE_G = openDateAfter(49)
const FACILITY = 'CHO Main / Bacolod City Health Office'

const results = { pass: 0, finding: 0, info: 0 }
function pass(name, notes = '') {
  results.pass += 1
  console.log(`PASS     ${name}${notes ? `  (${notes})` : ''}`)
}
function finding(name, notes = '') {
  results.finding += 1
  console.log(`FINDING  ${name}${notes ? `  (${notes})` : ''}`)
}
function info(name, notes = '') {
  results.info += 1
  console.log(`INFO     ${name}${notes ? `  (${notes})` : ''}`)
}

function hashPassword(pw) {
  const salt = randomBytes(16).toString('base64')
  const hash = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('base64')
  return `scrypt$v=1$n=16384$r=8$p=1$${salt}$${hash}`
}

let ipCounter = 0
function nextIp() {
  ipCounter += 1
  return `198.19.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`
}

let server = null
let serverLog = ''
let db = null
let conn = null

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
  try {
    server.kill('SIGTERM')
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/f', '/t'])
  } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 750))
  server = null
}

async function waitForServer(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/quotas?date=${DATE_A}`, { headers: { 'X-Forwarded-For': nextIp() } })
      if (r.status === 200) return true
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

function tokenOf(res) {
  const sc = res.headers.get('set-cookie') || ''
  const m = sc.match(/cho_admin_session=([0-9a-f]{64})/)
  return m ? m[1] : null
}

async function call(method, path, { body, token, ip, extraHeaders } = {}) {
  const headers = { 'X-Forwarded-For': ip || nextIp(), ...(extraHeaders || {}) }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Cookie = `cho_admin_session=${token}`
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  })
  let json = null
  try { json = await res.json() } catch { /* no body */ }
  return { status: res.status, json, res }
}

function bookingPayload(overrides = {}) {
  return {
    last_name: 'Audit',
    first_name: 'Patient',
    middle_name: '',
    birthdate: '1990-05-12',
    contact_number: '09171234567',
    consultation_facility: FACILITY,
    yakap_registered: false,
    yakap_facility: null,
    selected_tests: ['CBC'],
    appointment_date: DATE_A,
    turnstileUnavailable: true,
    website: '',
    formStartedAt: Date.now() - 5000,
    ...overrides,
  }
}

function walkinPayload(overrides = {}) {
  return {
    last_name: 'Walkin',
    first_name: 'Patient',
    middle_name: '',
    birthdate: '1985-03-04',
    contact_number: '09179998888',
    consultation_facility: FACILITY,
    yakap_registered: false,
    yakap_facility: null,
    selected_tests: ['CBC'],
    appointment_date: DATE_C,
    ...overrides,
  }
}

async function count(sql, params = []) {
  const [rows] = await conn.execute(sql, params)
  return Number(rows[0]?.c ?? 0)
}

async function adminRow(email) {
  const [rows] = await conn.execute(
    'SELECT email, role, is_active, must_change_password, password_hash, full_name FROM admin_users WHERE email = ?',
    [email]
  )
  return rows[0] || null
}

async function installAuditTrigger() {
  await conn.query('DROP TRIGGER IF EXISTS audit_forced_failure')
  await conn.query(
    `CREATE TRIGGER audit_forced_failure BEFORE INSERT ON admin_audit_log
     FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit forced failure (diagnostic)'`
  )
}

async function dropAuditTrigger() {
  await conn.query('DROP TRIGGER IF EXISTS audit_forced_failure')
}

function runProvisioning(env, extra) {
  return spawnSync(process.execPath, [resolve(process.cwd(), 'scripts/provision-superadmin.mjs')], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 120000,
    env: { ...env, ...extra },
  })
}

async function main() {
  try {
    console.log('Starting disposable MySQL 8.0...')
    db = await createDB({ version: '8.0.x', dbName: 'bcho_lab_appointment', xEnabled: 'OFF', logLevel: 'ERROR' })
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

    const superEmail = 'super@audit.test'
    const staffEmail = 'staff@audit.test'
    const inactiveEmail = 'inactive@audit.test'
    const superPassword = randomBytes(12).toString('base64') + 'Aa1'
    const staffPassword = randomBytes(12).toString('base64') + 'Aa1'

    await conn.execute(
      `INSERT INTO admin_users (email, password_hash, full_name, username, role, is_active, must_change_password)
       VALUES (?, ?, 'Super Auditor', 'super.audit', 'superadmin', 1, 0)`,
      [superEmail, hashPassword(superPassword)]
    )
    await conn.execute(
      `INSERT INTO admin_users (email, password_hash, full_name, username, role, is_active, must_change_password)
       VALUES (?, ?, 'Staff Auditor', 'staff.audit', 'admin', 1, 0)`,
      [staffEmail, hashPassword(staffPassword)]
    )
    await conn.execute(
      `INSERT INTO admin_users (email, password_hash, full_name, username, role, is_active, must_change_password)
       VALUES (?, ?, 'Inactive Auditor', 'inactive.audit', 'admin', 0, 0)`,
      [inactiveEmail, hashPassword(staffPassword)]
    )

    const env = {
      ...process.env,
      NODE_ENV: 'production',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_PORT: String(db.port),
      MYSQL_DATABASE: db.dbName,
      MYSQL_USER: db.username,
      MYSQL_PASSWORD: '',
      TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY || 'test-secret',
      RL_BOOK_UNVERIFIED_IP: '1000',
      CHO_SUPERADMIN_LOCK_TIMEOUT_SEC: '5',
    }
    startServer(env)
    if (!(await waitForServer())) throw new Error(`server did not start: ${serverLog.slice(-400)}`)

    const saLogin = await call('POST', '/api/admin/login', { body: { email: superEmail, password: superPassword } })
    const superToken = tokenOf(saLogin.res)
    const staffLogin = await call('POST', '/api/admin/login', { body: { email: staffEmail, password: staffPassword } })
    const staffToken = tokenOf(staffLogin.res)
    if (!superToken || !staffToken) throw new Error(`login failed: sa=${saLogin.status} staff=${staffLogin.status}`)
    pass('superadmin and admin sessions established', `sa=${saLogin.status} staff=${staffLogin.status}`)

    // =====================================================================
    // A. AUDIT ATOMICITY — fault injection on admin_audit_log
    // =====================================================================
    console.log('\n=== A. Audit-log atomicity (audit insert forced to fail) ===')
    const auditBefore = await count('SELECT COUNT(*) AS c FROM admin_audit_log')
    await installAuditTrigger()
    info('forced-failure trigger installed on admin_audit_log', 'SIGNAL SQLSTATE 45000')

    // A1 create
    const newEmail = 'created@audit.test'
    const createdPw = randomBytes(12).toString('base64') + 'Aa1'
    let r = await call('POST', '/api/admin/users', {
      token: superToken,
      body: {
        email: newEmail,
        full_name: 'Created Auditor',
        username: 'created.audit',
        password: createdPw,
        confirm_password: createdPw,
      },
    })
    const created = await adminRow(newEmail)
    r.status >= 500 && !created
      ? pass('admin creation rolls back when the audit insert fails', `status=${r.status} row=${created ? 'present' : 'absent'}`)
      : finding('admin creation did not roll back on audit failure', `status=${r.status} row=${created ? 'present' : 'absent'}`)

    // A2 profile edit
    const staffBefore = await adminRow(staffEmail)
    r = await call('PATCH', `/api/admin/users/${encodeURIComponent(staffEmail)}`, {
      token: superToken,
      body: { full_name: 'Renamed Auditor' },
    })
    const staffAfter = await adminRow(staffEmail)
    r.status >= 500 && staffAfter.full_name === staffBefore.full_name
      ? pass('profile edit rolls back when the audit insert fails', `status=${r.status} name="${staffAfter.full_name}"`)
      : finding('profile edit did not roll back on audit failure', `status=${r.status} name="${staffAfter.full_name}"`)

    // A3 deactivate (with a live session that must survive)
    r = await call('PATCH', `/api/admin/users/${encodeURIComponent(staffEmail)}`, {
      token: superToken,
      body: { is_active: false },
    })
    const staffAfterDeact = await adminRow(staffEmail)
    const staffSessions = await count('SELECT COUNT(*) AS c FROM admin_sessions WHERE email = ?', [staffEmail])
    const staffMe = await call('GET', '/api/admin/me', { token: staffToken })
    r.status >= 500 && Number(staffAfterDeact.is_active) === 1 && staffSessions >= 1 && staffMe.status === 200
      ? pass('deactivation rolls back and keeps sessions intact', `status=${r.status} active=${staffAfterDeact.is_active} sessions=${staffSessions} me=${staffMe.status}`)
      : finding('deactivation did not roll back cleanly', `status=${r.status} active=${staffAfterDeact.is_active} sessions=${staffSessions} me=${staffMe.status}`)

    // A4 reactivation
    r = await call('PATCH', `/api/admin/users/${encodeURIComponent(inactiveEmail)}`, {
      token: superToken,
      body: { is_active: true },
    })
    const inactiveAfter = await adminRow(inactiveEmail)
    r.status >= 500 && Number(inactiveAfter.is_active) === 0
      ? pass('reactivation rolls back when the audit insert fails', `status=${r.status} active=${inactiveAfter.is_active}`)
      : finding('reactivation did not roll back on audit failure', `status=${r.status} active=${inactiveAfter.is_active}`)

    // A5 reset password
    const hashBeforeReset = (await adminRow(staffEmail)).password_hash
    r = await call('POST', `/api/admin/users/${encodeURIComponent(staffEmail)}/reset-password`, { token: superToken })
    const hashAfterReset = (await adminRow(staffEmail)).password_hash
    const sessionsAfterReset = await count('SELECT COUNT(*) AS c FROM admin_sessions WHERE email = ?', [staffEmail])
    r.status >= 500 && hashAfterReset === hashBeforeReset && sessionsAfterReset >= 1
      ? pass('password reset rolls back (hash + sessions unchanged)', `status=${r.status} sessions=${sessionsAfterReset}`)
      : finding('password reset did not roll back', `status=${r.status} hashChanged=${hashAfterReset !== hashBeforeReset} sessions=${sessionsAfterReset}`)

    // A6 self-service change
    const hashBeforeChange = (await adminRow(staffEmail)).password_hash
    const newPw = randomBytes(12).toString('base64') + 'Aa1'
    r = await call('POST', '/api/admin/change-password', {
      token: staffToken,
      body: { current_password: staffPassword, new_password: newPw },
    })
    const hashAfterChange = (await adminRow(staffEmail)).password_hash
    const meAfterChange = await call('GET', '/api/admin/me', { token: staffToken })
    r.status >= 500 && hashAfterChange === hashBeforeChange && meAfterChange.status === 200
      ? pass('self-service password change rolls back and keeps the session', `status=${r.status} hashChanged=${hashAfterChange !== hashBeforeChange} me=${meAfterChange.status}`)
      : finding('self-service password change did not roll back', `status=${r.status} hashChanged=${hashAfterChange !== hashBeforeChange} me=${meAfterChange.status}`)

    const auditDuring = await count('SELECT COUNT(*) AS c FROM admin_audit_log')
    auditDuring === auditBefore
      ? pass('no audit rows were written while inserts were failing', `rows=${auditDuring}`)
      : finding('audit rows appeared despite the forced failure', `before=${auditBefore} after=${auditDuring}`)

    // A7-A9 provisioning script under the same fault
    const provNew = runProvisioning(env, {
      CHO_SUPERADMIN_EMAIL: 'prov@audit.test',
      CHO_SUPERADMIN_PASSWORD: randomBytes(12).toString('base64') + 'Aa1',
      CHO_SUPERADMIN_FULL_NAME: 'Provisioned Auditor',
      CHO_SUPERADMIN_USERNAME: 'prov.audit',
    })
    const provRow = await adminRow('prov@audit.test')
    provNew.status !== 0 && !provRow
      ? pass('initial superadmin provisioning rolls back on audit failure', `exit=${provNew.status}`)
      : finding('provisioning committed without its audit row', `exit=${provNew.status} row=${provRow ? 'present' : 'absent'}`)

    const promoteRowBefore = await adminRow(staffEmail)
    const provPromote = runProvisioning(env, {
      CHO_SUPERADMIN_EMAIL: staffEmail,
      CHO_SUPERADMIN_PASSWORD: randomBytes(12).toString('base64') + 'Aa1',
      CHO_SUPERADMIN_PROMOTE_EXISTING: 'true',
      CHO_SUPERADMIN_ALLOW_ADDITIONAL: 'true',
    })
    const promoteRowAfter = await adminRow(staffEmail)
    provPromote.status !== 0 && promoteRowAfter.role === promoteRowBefore.role
      ? pass('admin promotion rolls back on audit failure', `exit=${provPromote.status} role=${promoteRowAfter.role}`)
      : finding('promotion committed without its audit row', `exit=${provPromote.status} role=${promoteRowAfter.role}`)

    const superHashBefore = (await adminRow(superEmail)).password_hash
    const provRotate = runProvisioning(env, {
      CHO_SUPERADMIN_EMAIL: superEmail,
      CHO_SUPERADMIN_PASSWORD: randomBytes(12).toString('base64') + 'Aa1',
      CHO_SUPERADMIN_RESET_PASSWORD: 'true',
    })
    const superHashAfter = (await adminRow(superEmail)).password_hash
    provRotate.status !== 0 && superHashAfter === superHashBefore
      ? pass('superadmin password rotation rolls back on audit failure', `exit=${provRotate.status}`)
      : finding('password rotation committed without its audit row', `exit=${provRotate.status} hashChanged=${superHashAfter !== superHashBefore}`)

    await dropAuditTrigger()
    info('forced-failure trigger removed')

    // control: with the trigger gone, the same operations must succeed and log
    const controlEmail = 'control@audit.test'
    const controlPw = randomBytes(12).toString('base64') + 'Aa1'
    r = await call('POST', '/api/admin/users', {
      token: superToken,
      body: {
        email: controlEmail,
        full_name: 'Control Auditor',
        username: 'control.audit',
        password: controlPw,
        confirm_password: controlPw,
      },
    })
    const controlAudit = await count("SELECT COUNT(*) AS c FROM admin_audit_log WHERE action = 'admin.created' AND target_email = ?", [controlEmail])
    r.status === 201 && controlAudit === 1
      ? pass('control: creation succeeds and writes exactly one audit row', `status=${r.status} audit=${controlAudit}`)
      : finding('control creation/audit mismatch', `status=${r.status} audit=${controlAudit}`)

    // =====================================================================
    // B. CAPACITY MODEL
    // =====================================================================
    console.log('\n=== B. Capacity model (per test, per date) ===')
    const setCap = (label, online, walkin, date = DATE_A) =>
      call('PATCH', '/api/admin/capacities', {
        token: superToken,
        body: { test_label: label, max_online_capacity: online, max_walkin_capacity: walkin, date },
      })
    const quotas = (date) => call('GET', `/api/quotas?date=${date}`)

    const capRes = await setCap('CBC', 20, 0, DATE_A)
    const qA = await quotas(DATE_A)
    const qB = await quotas(DATE_B)
    capRes.status === 200 && qA.json?.capacities?.CBC === 20 && qB.json?.capacities?.CBC === 50
      ? pass(
          'capacity override applies to its own date only',
          `${DATE_A}=${qA.json?.capacities?.CBC} ${DATE_B}=${qB.json?.capacities?.CBC} (default)`
        )
      : finding(
          'capacity is not scoped to one date',
          `status=${capRes.status} ${DATE_A}=${qA.json?.capacities?.CBC} ${DATE_B}=${qB.json?.capacities?.CBC}`
        )

    const overrides = (await quotas(DATE_A)).json?.overrides
    Array.isArray(overrides) && overrides.includes('CBC')
      ? pass('quota payload reports which tests are overridden on the date', `overrides=${overrides.join(',')}`)
      : finding('quota payload does not report overrides', `overrides=${JSON.stringify(overrides)}`)

    // per-test isolation
    const fbsBefore = (await quotas(DATE_A)).json?.capacities?.['Glucose (FBS)']
    await setCap('CBC', 5, 0, DATE_A)
    const fbsAfter = (await quotas(DATE_A)).json?.capacities?.['Glucose (FBS)']
    fbsBefore === fbsAfter
      ? pass('changing one test does not change another test', `FBS=${fbsAfter}`)
      : finding('capacity change leaked across tests', `before=${fbsBefore} after=${fbsAfter}`)

    // fill DATE_A with 10 online CBC rows
    for (let i = 0; i < 10; i += 1) {
      const id = randomUUID()
      await conn.execute(
        `INSERT INTO appointments
          (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
           consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
           status, source, created_at)
         VALUES (?, 'Audit, Seeded', 'Audit', 'Seeded', '', '1990-05-12', 36, '09171234567', ?, 0, NULL, ?, ?, 'pending', 'online', ?)`,
        [id, FACILITY, JSON.stringify(['CBC']), DATE_A, new Date().toISOString()]
      )
    }
    const qFull = await quotas(DATE_A)
    qFull.json?.available?.CBC === 0
      ? pass('availability clamps to 0 when counted >= capacity', `counted=${qFull.json?.counts?.CBC} available=0`)
      : finding('availability did not clamp at 0', `available=${qFull.json?.available?.CBC}`)

    // reduce below the existing count
    await setCap('CBC', 8, 0, DATE_A)
    const qReduced = await quotas(DATE_A)
    const preserved = await count('SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ?', [DATE_A])
    qReduced.json?.available?.CBC === 0 && preserved === 10
      ? pass('reducing capacity preserves existing appointments (10 kept, 0 available)', `rows=${preserved}`)
      : finding('reduction changed existing appointments', `rows=${preserved} available=${qReduced.json?.available?.CBC}`)

    const reject = await call('POST', '/api/appointments', { body: bookingPayload({ appointment_date: DATE_A }) })
    reject.status === 400
      ? pass('new booking is rejected while over capacity', `status=${reject.status}`)
      : finding('booking was accepted while over capacity', `status=${reject.status}`)

    // removing an override restores the default for that date
    await setCap('CBC', 9, 0, DATE_B)
    const beforeDelete = (await quotas(DATE_B)).json?.capacities?.CBC
    const del = await call('DELETE', '/api/admin/capacities', {
      token: superToken,
      body: { test_label: 'CBC', date: DATE_B },
    })
    const qAfterDelete = await quotas(DATE_B)
    del.status === 200 && beforeDelete === 9 && del.json?.removed === 1 &&
    qAfterDelete.json?.capacities?.CBC === 50
      ? pass(
          'deleting an override falls back to the test default',
          `before=${beforeDelete} removed=${del.json?.removed} after=${qAfterDelete.json?.capacities?.CBC}`
        )
      : finding(
          'deleting an override did not restore the default',
          `before=${beforeDelete} status=${del.status} removed=${del.json?.removed} after=${qAfterDelete.json?.capacities?.CBC}`
        )

    // missing capacity row: quota and booking must agree
    await conn.execute("DELETE FROM test_capacities WHERE test_label = 'BUN'")
    const qMissing = await quotas(DATE_A)
    const bunFallback = qMissing.json?.capacities?.BUN
    const missBook = await call('POST', '/api/appointments', {
      body: bookingPayload({ appointment_date: DATE_B, selected_tests: ['BUN'] }),
    })
    bunFallback !== undefined && missBook.status === 201
      ? pass('missing capacity row falls back to the default for quota and booking', `quota BUN=${bunFallback} booking=${missBook.status}`)
      : finding('quota and booking disagree when a capacity row is missing', `quota BUN=${bunFallback} booking=${missBook.status}`)

    // =====================================================================
    // C. WALK-IN CONCURRENCY
    // =====================================================================
    console.log('\n=== C. Walk-in concurrency ===')
    await setCap('CBC', 50, 1, DATE_C)
    let maxWalkinAccepted = 0
    let lastWalkinStatuses = ''
    for (let round = 0; round < 6; round += 1) {
      await conn.execute(
        "DELETE FROM appointments WHERE appointment_date = ? AND source = 'walkin'",
        [DATE_C]
      )
      const walkins = await Promise.all(
        Array.from({ length: 8 }, () =>
          call('POST', '/api/admin/walkins', {
            token: staffToken,
            body: walkinPayload({ appointment_date: DATE_C }),
          })
        )
      )
      const accepted = walkins.filter((x) => x.status === 201).length
      if (accepted > maxWalkinAccepted) {
        maxWalkinAccepted = accepted
        lastWalkinStatuses = walkins.map((x) => x.status).join(',')
      }
    }
    const walkinRows = await count(
      "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND source = 'walkin'",
      [DATE_C]
    )
    maxWalkinAccepted === 1 && walkinRows === 1
      ? pass('8 concurrent walk-ins against walk-in capacity 1 -> exactly 1 accepted', `rounds=6 maxAccepted=${maxWalkinAccepted}`)
      : finding(
          'walk-in capacity is exceeded by concurrent registrations',
          `rounds=6 maxAccepted=${maxWalkinAccepted}/${8} capacity=1 rows=${walkinRows} statuses=${lastWalkinStatuses}`
        )

    // =====================================================================
    // D. MIXED ONLINE + WALK-IN
    // =====================================================================
    console.log('\n=== D. Mixed online and walk-in concurrency ===')
    await setCap('CBC', 1, 1, DATE_D)
    const mixed = await Promise.all([
      ...Array.from({ length: 4 }, () =>
        call('POST', '/api/appointments', { body: bookingPayload({ appointment_date: DATE_D }) })
      ),
      ...Array.from({ length: 4 }, () =>
        call('POST', '/api/admin/walkins', { token: staffToken, body: walkinPayload({ appointment_date: DATE_D }) })
      ),
    ])
    const onlineOk = mixed.slice(0, 4).filter((x) => x.status === 201).length
    const walkinOkD = mixed.slice(4).filter((x) => x.status === 201).length
    const onlineRowsD = await count(
      "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND source <> 'walkin'",
      [DATE_D]
    )
    const walkinRowsD = await count(
      "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND source = 'walkin'",
      [DATE_D]
    )
    onlineRowsD === 1 && walkinRowsD === 1
      ? pass('mixed burst respects both buckets', `online=${onlineRowsD} walkin=${walkinRowsD}`)
      : finding(
          'mixed burst did not land exactly one booking per bucket',
          `onlineAccepted=${onlineOk} onlineRows=${onlineRowsD} walkinAccepted=${walkinOkD} walkinRows=${walkinRowsD} first=${JSON.stringify(mixed[4].json).slice(0, 140)}`
        )

    // =====================================================================
    // E. CAPACITY CHANGE DURING BOOKINGS
    // =====================================================================
    console.log('\n=== E. Capacity change while bookings are in flight ===')
    await setCap('CBC', 5, 0, DATE_E)
    const racing = await Promise.all([
      ...Array.from({ length: 6 }, () =>
        call('POST', '/api/appointments', { body: bookingPayload({ appointment_date: DATE_E }) })
      ),
      setCap('CBC', 2, 0, DATE_E),
    ])
    const errs = racing.filter((x) => x.status >= 500).length
    const rowsE = await count('SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ?', [DATE_E])
    const finalCap = (await quotas(DATE_E)).json?.capacities?.CBC
    errs === 0 && rowsE <= 5
      ? info('capacity update interleaved with bookings without errors', `rows=${rowsE} finalCapacity=${finalCap}`)
      : finding('capacity change during bookings produced errors or overbooking', `rows=${rowsE} errors=${errs} finalCapacity=${finalCap}`)

    // =====================================================================
    // F. APPOINTMENT EDIT BYPASS
    // =====================================================================
    console.log('\n=== F. Appointment edit capacity and blocked-date enforcement ===')
    await setCap('CBC', 1, 0, DATE_F)
    const seedF = randomUUID()
    await conn.execute(
      `INSERT INTO appointments
        (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
         consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
         status, source, created_at)
       VALUES (?, 'Audit, Full', 'Audit', 'Full', '', '1990-05-12', 36, '09171234567', ?, 0, NULL, ?, ?, 'confirmed', 'online', ?)`,
      [seedF, FACILITY, JSON.stringify(['CBC']), DATE_F, new Date().toISOString()]
    )
    const moverId = randomUUID()
    await conn.execute(
      `INSERT INTO appointments
        (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
         consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
         status, source, created_at)
       VALUES (?, 'Audit, Mover', 'Audit', 'Mover', '', '1990-05-12', 36, '09171234567', ?, 0, NULL, ?, ?, 'pending', 'online', ?)`,
      [moverId, FACILITY, JSON.stringify(['CBC']), DATE_B, new Date().toISOString()]
    )
    const moveRes = await call('PUT', `/api/appointments/${moverId}`, {
      token: staffToken,
      body: {
        last_name: 'Audit',
        first_name: 'Mover',
        middle_name: '',
        birthdate: '1990-05-12',
        contact_number: '09171234567',
        consultation_facility: FACILITY,
        yakap_registered: false,
        yakap_facility: null,
        selected_tests: ['CBC'],
        appointment_date: DATE_F,
      },
    })
    const rowsF = await count('SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ?', [DATE_F])
    moveRes.status === 409 && rowsF === 1
      ? pass('admin edit into a full date is rejected', `status=${moveRes.status} rows=${rowsF} capacity=1`)
      : finding('admin edit can still move into a full date', `status=${moveRes.status} rows=${rowsF}`)

    const blockRes = await call('POST', '/api/admin/blocked-dates', {
      token: staffToken,
      body: { date: DATE_G, note: 'audit diagnostic' },
    })
    const moveBlocked = await call('PUT', `/api/appointments/${seedF}`, {
      token: staffToken,
      body: {
        last_name: 'Audit',
        first_name: 'Full',
        middle_name: '',
        birthdate: '1990-05-12',
        contact_number: '09171234567',
        consultation_facility: FACILITY,
        yakap_registered: false,
        yakap_facility: null,
        selected_tests: ['CBC'],
        appointment_date: DATE_G,
      },
    })
    const publicOnBlocked = await call('POST', '/api/appointments', {
      body: bookingPayload({ appointment_date: DATE_G }),
    })
    blockRes.status === 200 && moveBlocked.status === 409 && publicOnBlocked.status === 409
      ? pass(
          'admin edit into a blocked date is rejected (public booking too)',
          `blocked=${blockRes.status} adminEdit=${moveBlocked.status} public=${publicOnBlocked.status}`
        )
      : finding(
          'admin edit can still move into a blocked date',
          `block=${blockRes.status} adminEdit=${moveBlocked.status} public=${publicOnBlocked.status}`
        )

    // cancelled -> confirmed on an over-capacity date must be refused
    const cancelId = randomUUID()
    await conn.execute(
      `INSERT INTO appointments
        (id, patient_name, last_name, first_name, middle_name, birthdate, age, contact_number,
         consultation_facility, yakap_registered, yakap_facility, selected_tests, appointment_date,
         status, source, created_at)
       VALUES (?, 'Audit, Cancelled', 'Audit', 'Cancelled', '', '1990-05-12', 36, '09171234567', ?, 0, NULL, ?, ?, 'cancelled', 'online', ?)`,
      [cancelId, FACILITY, JSON.stringify(['CBC']), DATE_F, new Date().toISOString()]
    )
    const restore = await call('PATCH', `/api/appointments/${cancelId}`, {
      token: staffToken,
      body: { status: 'confirmed' },
    })
    const countedF = await count(
      "SELECT COUNT(*) AS c FROM appointments WHERE appointment_date = ? AND status <> 'cancelled'",
      [DATE_F]
    )
    restore.status === 409 && countedF === 1
      ? pass('restoring a cancelled appointment on a full date is rejected', `status=${restore.status} counted=${countedF}`)
      : finding('restore bypassed the capacity check', `status=${restore.status} counted=${countedF}`)

    console.log(
      `\nDIAGNOSTICS DONE — PASS ${results.pass}, FINDING ${results.finding}, INFO ${results.info}`
    )
  } catch (error) {
    console.error('\nDIAGNOSTICS ABORTED:', error)
    console.error(serverLog.slice(-1500))
    process.exitCode = 1
  } finally {
    await stopServer()
    if (conn) await conn.end().catch(() => {})
    if (db) await db.stop().catch(() => {})
  }
}

await main()
