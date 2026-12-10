// Admin-management migration audit harness.
//
// Exercises mysql/migrate_admin_management.sql against an isolated MySQL 8.0
// instance (mysql-memory-server, throwaway, per-scenario databases). It never
// touches a real or production database.
//
//   node security-tests/admin-migration-audit.mjs
//
// Version selection (default 8.0.x; the same file is also run against 8.4.x):
//   MIG_VERSION=8.4.x node security-tests/admin-migration-audit.mjs
//
// Optional Docker equivalent (same scenarios, real server):
//   docker run --rm -d --name cho-mig -e MYSQL_ALLOW_EMPTY_PASSWORD=1 \
//     -p 33306:3306 mysql:8.0
//   MYSQL_URL=127.0.0.1:33306 node security-tests/admin-migration-audit.mjs
//
// Exit code: 0 when every assertion passed, 1 otherwise.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { createDB } from 'mysql-memory-server'
import mysql from 'mysql2/promise'

const MIGRATION_PATH = resolve(process.cwd(), 'mysql/migrate_admin_management.sql')
const MIGRATION = readFileSync(MIGRATION_PATH, 'utf8')

const results = []
function check(scenario, name, ok, detail = '') {
  results.push({ scenario, name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${scenario}] ${name}${detail ? `  (${detail})` : ''}`)
}
const short = (e) => String(e && e.message ? e.message : e).replace(/\s+/g, ' ').slice(0, 220)

let db
let admin // connection to the instance (no database selected)
let version = ''

async function withDb(name, fn) {
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``)
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
  const conn = await mysql.createConnection({
    host: '127.0.0.1',
    port: db.port,
    user: db.username,
    password: '',
    database: name,
    multipleStatements: true,
    dateStrings: true,
  })
  try {
    return await fn(conn, name)
  } finally {
    await conn.end().catch(() => {})
    await admin.query(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => {})
  }
}


// Same format the application writes: scrypt$v=1$n=16384$r=8$p=1$<salt>$<hash>
function hashPassword(password) {
  const salt = randomBytes(16).toString('base64')
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('base64')
  return `scrypt$v=1$n=16384$r=8$p=1$${salt}$${hash}`
}
function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$')
  if (parts.length !== 7 || parts[0] !== 'scrypt') return false
  const [, , n, r, p, salt, hash] = parts
  const expected = Buffer.from(hash, 'base64')
  const actual = scryptSync(password, salt, expected.length, {
    N: Number(String(n).replace('n=', '')),
    r: Number(String(r).replace('r=', '')),
    p: Number(String(p).replace('p=', '')),
  })
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

const LEGACY_ADMIN_USERS = `CREATE TABLE admin_users (
  email VARCHAR(254) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`

const LEGACY_SESSIONS = `CREATE TABLE admin_sessions (
  token_hash CHAR(64) NOT NULL,
  email VARCHAR(254) NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (token_hash),
  KEY idx_admin_sessions_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`

const HASH_A = 'scrypt$v=1$n=16384$r=8$p=1$c2FsdGEtYQ==$aGFzaC1h'
const HASH_B = 'scrypt$v=1$n=16384$r=8$p=1$c2FsdGEtYg==$aGFzaC1i'
const HASH_C = 'scrypt$v=1$n=16384$r=8$p=1$c2FsdGEtYw==$aGFzaC1j'

async function runMigration(conn) {
  await conn.query(MIGRATION)
}

// Execute the migration up to (not including) the marker comment.
function migrationBefore(marker) {
  const index = MIGRATION.indexOf(marker)
  if (index === -1) throw new Error(`marker not found: ${marker}`)
  return MIGRATION.slice(0, index)
}

// Execute a single stage in isolation (from the marker to the end of the file).
function migrationStage(marker) {
  const index = MIGRATION.indexOf(marker)
  if (index === -1) throw new Error(`marker not found: ${marker}`)
  return MIGRATION.slice(index)
}

async function columns(conn, table) {
  const [rows] = await conn.query(
    `SELECT column_name AS name, column_type AS type, is_nullable AS nullable,
            EXTRA AS extra, column_default AS def
     FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position`,
    [table]
  )
  return rows
}
async function indexes(conn, table) {
  const [rows] = await conn.query(
    `SELECT index_name AS name, column_name AS col, non_unique AS nonUnique,
            seq_in_index AS seq, sub_part AS subPart
     FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND table_name = ? ORDER BY index_name, seq_in_index`,
    [table]
  )
  return rows
}
async function tableExists(conn, table) {
  const [rows] = await conn.query(
    `SELECT COUNT(*) AS c FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  )
  return Number(rows[0].c) === 1
}
async function countRows(conn, sql, params = []) {
  const [rows] = await conn.query(sql, params)
  return Number(rows[0].c)
}
const colNames = (rows) => rows.map((r) => r.name).sort()

// Canonical audit table as an older deployment might have created it: correct
// definitions except for the id, which each scenario seeds to its own shape.
function legacyAudit(overrides = {}) {
  const cols = {
    actor_email: 'VARCHAR(254) NOT NULL',
    action: 'VARCHAR(32) NOT NULL',
    target_email: "VARCHAR(254) NOT NULL DEFAULT ''",
    details: "VARCHAR(500) NOT NULL DEFAULT ''",
    ip_address: "VARCHAR(45) NOT NULL DEFAULT ''",
    created_at: 'VARCHAR(32) NOT NULL',
    ...overrides,
  }
  return `CREATE TABLE admin_audit_log (
    id BIGINT NOT NULL,
    actor_email ${cols.actor_email},
    action ${cols.action},
    target_email ${cols.target_email},
    details ${cols.details},
    ip_address ${cols.ip_address},
    created_at ${cols.created_at},
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
}

// Seeded row. Values stay short and are parameterised per case so that the row
// itself is legal for the deliberately broken column under test.
function auditRow({ action = 'kept', target = "'target@cho.gov.ph'", created = "'2026-01-02T03:04:05.000Z'" } = {}) {
  return (
    'INSERT INTO admin_audit_log (id, actor_email, action, target_email, details, ip_address, created_at) ' +
    `VALUES (42, 'actor@cho.gov.ph', '${action}', ${target}, 'kept detail', '127.0.0.1', ${created})`
  )
}

// One incompatible-definition case: the migration must stop in preflight, name
// the column, leave the schema exactly as it found it, and keep the row intact.
async function auditDefinitionCase(dbName, label, guardName, overrides, row = auditRow(), column = '') {
  await withDb(dbName, async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit(overrides))
    await conn.query(row)
    const usersBefore = colNames(await columns(conn, 'admin_users'))
    const auditBefore = await columns(conn, 'admin_audit_log')
    const [rowsBefore] = await conn.query('SELECT id, actor_email, action, details, created_at FROM admin_audit_log')

    const abort = await expectAbort(conn, guardName)
    check(label, `preflight rejects with ${column || guardName}`, abort.aborted && abort.matched, abort.message)

    const usersAfter = colNames(await columns(conn, 'admin_users'))
    const auditAfter = await columns(conn, 'admin_audit_log')
    check(label, 'no persistent DDL ran (admin_users and every audit column unchanged)',
      usersAfter.join(',') === usersBefore.join(',') && JSON.stringify(auditAfter) === JSON.stringify(auditBefore),
      usersAfter.join(','))

    const [rowsAfter] = await conn.query('SELECT id, actor_email, action, details, created_at FROM admin_audit_log')
    check(label, 'the existing audit row and its id are untouched',
      JSON.stringify(rowsAfter) === JSON.stringify(rowsBefore) && String(rowsAfter[0]?.id) === '42',
      `ids=${rowsAfter.map((r) => String(r.id)).join(',')}`)
  })
}

async function expectAbort(conn, guardFragment) {
  try {
    await runMigration(conn)
    return { aborted: false, message: '' }
  } catch (e) {
    const message = short(e)
    return { aborted: true, message, matched: message.includes(guardFragment) }
  }
}

async function main() {
  console.log('Starting a disposable MySQL server (mysql-memory-server)...')
  const versionRequested = process.env.MIG_VERSION || '8.0.x'
  console.log(`Requested MySQL ${versionRequested}`)
  db = await createDB({ version: versionRequested, dbName: 'migration_audit', xEnabled: 'OFF', logLevel: 'ERROR' })
  admin = await mysql.createConnection({
    host: '127.0.0.1',
    port: db.port,
    user: db.username,
    password: '',
    multipleStatements: true,
  })
  const [v] = await admin.query('SELECT VERSION() AS v')
  version = v[0].v
  console.log(`MySQL ${version}\n`)

  // ---------------------------------------------------------------- S1
  await withDb('mig_s1', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(LEGACY_SESSIONS)
    const adminPassword = 'Legacy-Password-123'
    const realHash = hashPassword(adminPassword)
    await conn.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', [
      'admin@cho.gov.ph',
      realHash,
    ])
    await runMigration(conn)

    const cols = await columns(conn, 'admin_users')
    const names = colNames(cols)
    check('S1', 'adds the six admin-management columns', names.filter((n) =>
      ['role', 'full_name', 'username', 'is_active', 'must_change_password', 'last_login_at'].includes(n)
    ).length === 6, names.join(','))
    check('S1', 'created audit table with the target columns', (await tableExists(conn, 'admin_audit_log')) &&
      colNames(await columns(conn, 'admin_audit_log')).join(',') ===
        'action,actor_email,created_at,details,id,ip_address,target_email')
    const [row] = await conn.execute(
      'SELECT email, password_hash, role, is_active, must_change_password, full_name, username FROM admin_users WHERE email = ?',
      ['admin@cho.gov.ph']
    )
    check('S1', 'existing admin kept: same email + password hash', row[0].email === 'admin@cho.gov.ph' && row[0].password_hash === realHash)
    check('S1', 'existing password still verifies against the preserved hash',
      verifyPassword(adminPassword, row[0].password_hash))
    const [login] = await conn.execute(
      'SELECT email FROM admin_users WHERE email = ? OR username = ? LIMIT 1',
      ['admin@cho.gov.ph', 'admin@cho.gov.ph']
    )
    check('S1', 'the app login lookup (email OR username) still finds the account',
      login.length === 1 && login[0].email === 'admin@cho.gov.ph')
    check('S1', 'existing admin stays role=admin (no promotion)', row[0].role === 'admin', row[0].role)
    check('S1', 'existing admin stays active, no forced password change',
      Number(row[0].is_active) === 1 && Number(row[0].must_change_password) === 0)
    const auditCols = await columns(conn, 'admin_audit_log')
    const idCol = auditCols.find((c) => c.name === 'id')
    check('S1', 'audit id is BIGINT UNSIGNED NOT NULL AUTO_INCREMENT',
      idCol.type === 'bigint unsigned' && idCol.nullable === 'NO' && /auto_increment/.test(idCol.extra),
      `${idCol.type}/${idCol.nullable}/${idCol.extra}`)
    const idx = await indexes(conn, 'admin_audit_log')
    check('S1', 'audit pk + both indexes exist with the right definitions',
      idx.some((i) => i.name === 'PRIMARY' && i.col === 'id') &&
        idx.some((i) => i.name === 'idx_admin_audit_created' && i.col === 'created_at' && Number(i.nonUnique) === 1) &&
        idx.some((i) => i.name === 'idx_admin_audit_target' && i.col === 'target_email' && Number(i.nonUnique) === 1))
    const [checks] = await conn.query(
      `SELECT constraint_name AS n FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND constraint_type = 'CHECK'`
    )
    check('S1', 'adds the three CHECK constraints', checks.length === 3, checks.map((c) => c.n).join(','))
  })

  // ---------------------------------------------------------------- S2
  await withDb('mig_s2', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(LEGACY_SESSIONS)
    const admins = [
      ['alice@cho.gov.ph', HASH_A],
      ['bob@cho.gov.ph', HASH_B],
      ['carla@cho.gov.ph', HASH_C],
    ]
    for (const [email, hash] of admins) {
      await conn.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', [email, hash])
    }
    await conn.execute(
      'INSERT INTO admin_sessions (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)',
      ['a'.repeat(64), 'alice@cho.gov.ph', 1900000000, 1800000000]
    )
    await runMigration(conn)
    const [rows] = await conn.query(
      'SELECT email, password_hash, role, is_active FROM admin_users ORDER BY email'
    )
    check('S2', 'three existing admins preserved, all admin and active',
      rows.length === 3 &&
        rows.every((r, i) => r.email === admins[i][0] && r.password_hash === admins[i][1] &&
          r.role === 'admin' && Number(r.is_active) === 1),
      rows.map((r) => `${r.email}:${r.role}:${r.is_active}`).join(' '))
    check('S2', 'no superadmin was created implicitly',
      (await countRows(conn, "SELECT COUNT(*) AS c FROM admin_users WHERE role = 'superadmin'")) === 0)
    check('S2', 'existing session rows are preserved (nobody logged out)',
      (await countRows(conn, 'SELECT COUNT(*) AS c FROM admin_sessions')) === 1)
  })

  // ---------------------------------------------------------------- S3
  await withDb('mig_s3', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      actor_email VARCHAR(254) NOT NULL,
      action VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    for (let i = 1; i <= 5; i += 1) {
      await conn.execute(
        'INSERT INTO admin_audit_log (actor_email, action, created_at) VALUES (?, ?, ?)',
        ['admin@cho.gov.ph', `act.${i}`, `2026-01-0${i}T00:00:00.000Z`]
      )
    }
    await runMigration(conn)
    const [rows] = await conn.query('SELECT id, action, created_at FROM admin_audit_log ORDER BY id')
    check('S3', 'five legacy audit rows preserved and numbered 1..5',
      rows.length === 5 && rows.every((r, i) => Number(r.id) === i + 1 && r.action === `act.${i + 1}`),
      rows.map((r) => r.id).join(','))
    check('S3', 'legacy audit columns kept', rows[0].created_at.startsWith('2026-01-01'))
    const idCol = (await columns(conn, 'admin_audit_log')).find((c) => c.name === 'id')
    check('S3', 'id added as BIGINT UNSIGNED AUTO_INCREMENT', idCol.type === 'bigint unsigned' && /auto_increment/.test(idCol.extra))
    const [ins] = await conn.execute(
      "INSERT INTO admin_audit_log (actor_email, action, created_at) VALUES ('x','y','z')"
    )
    check('S3', 'auto increment continues after the preserved rows', Number(ins.insertId) === 6, `insertId=${ins.insertId}`)
  })

  // ---------------------------------------------------------------- S4
  await withDb('mig_s4', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      actor_email VARCHAR(254) NOT NULL,
      action VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    await conn.execute("INSERT INTO admin_audit_log (actor_email, action, created_at) VALUES ('a','b','c')")
    await runMigration(conn)
    const cols = colNames(await columns(conn, 'admin_audit_log'))
    check('S4', 'adds the missing audit columns only',
      cols.join(',') === 'action,actor_email,created_at,details,id,ip_address,target_email', cols.join(','))
    const idx = await indexes(conn, 'admin_audit_log')
    check('S4', 'creates both indexes on a partially migrated table',
      idx.some((i) => i.name === 'idx_admin_audit_created') && idx.some((i) => i.name === 'idx_admin_audit_target'))
    const [row] = await conn.query('SELECT id, actor_email, action, created_at FROM admin_audit_log')
    check('S4', 'existing audit row untouched', row.length === 1 && row[0].actor_email === 'a' && Number(row[0].id) === 1)
  })

  // ---------------------------------------------------------------- S5
  await withDb('mig_s5', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(LEGACY_SESSIONS)
    await conn.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', ['admin@cho.gov.ph', HASH_A])
    await runMigration(conn)
    const snapshot = async () => JSON.stringify({
      users: await columns(conn, 'admin_users'),
      audit: await columns(conn, 'admin_audit_log'),
      idx: await indexes(conn, 'admin_audit_log'),
      checks: (await conn.query(
        `SELECT constraint_name AS n FROM information_schema.table_constraints
         WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND constraint_type='CHECK'
         ORDER BY constraint_name`))[0],
      admins: (await conn.query('SELECT email, role, password_hash FROM admin_users ORDER BY email'))[0],
    })
    const before = await snapshot()
    let secondRunError = ''
    try {
      await runMigration(conn)
    } catch (e) {
      secondRunError = short(e)
    }
    check('S5', 'second run succeeds', secondRunError === '', secondRunError)
    check('S5', 'second run changes no schema object and no row', (await snapshot()) === before)
  })

  // ---------------------------------------------------------------- S6
  for (const [stage, marker] of [
    ['after admin_users columns', '-- STAGE 3 - admin_audit_log'],
    ['after audit columns', '-- STAGE 4 - audit indexes'],
    ['after indexes', '-- STAGE 5 - CHECK constraints'],
  ]) {
    await withDb(`mig_s6_${stage.split(' ')[1]}`, async (conn) => {
      await conn.query(LEGACY_ADMIN_USERS)
      await conn.query(LEGACY_SESSIONS)
      await conn.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', ['admin@cho.gov.ph', HASH_A])
      await conn.query(migrationBefore(marker))
      const interrupted = await columns(conn, 'admin_users')
      const interruptedAudit = await tableExists(conn, 'admin_audit_log')
      await runMigration(conn)
      const cols = colNames(await columns(conn, 'admin_users'))
      const auditCols = colNames(await columns(conn, 'admin_audit_log'))
      const idx = await indexes(conn, 'admin_audit_log')
      check('S6', `resume ${stage}: completes every remaining step`,
        cols.length === 9 && auditCols.length === 7 &&
          idx.some((i) => i.name === 'idx_admin_audit_created') &&
          idx.some((i) => i.name === 'idx_admin_audit_target'),
        `users=${cols.length} audit=${auditCols.length} auditTableBefore=${interruptedAudit} usersBefore=${interrupted.length}`)
      const [row] = await conn.execute('SELECT email, password_hash, role FROM admin_users WHERE email = ?', ['admin@cho.gov.ph'])
      check('S6', `resume ${stage}: admin row preserved`, row[0]?.password_hash === HASH_A && row[0]?.role === 'admin')
    })
  }

  // ---------------------------------------------------------------- S7
  await withDb('mig_s7', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      actor_email VARCHAR(254) NOT NULL,
      action VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (actor_email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    await conn.execute("INSERT INTO admin_audit_log (actor_email, action, created_at) VALUES ('a','b','c')")
    const run = await expectAbort(conn, 'admin_audit_log_pk_conflict')
    check('S7', 'incompatible primary key aborts with an explicit message', run.aborted && run.matched, run.message)
    check('S7', 'no DDL ran before the abort (admin_users unchanged)',
      colNames(await columns(conn, 'admin_users')).join(',') === 'created_at,email,password_hash')
    check('S7', 'audit rows and their primary key untouched',
      (await countRows(conn, 'SELECT COUNT(*) AS c FROM admin_audit_log')) === 1 &&
        (await indexes(conn, 'admin_audit_log')).some((i) => i.name === 'PRIMARY' && i.col === 'actor_email'))
  })

  // ---------------------------------------------------------------- S8
  await withDb('mig_s8', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(
      `ALTER TABLE admin_users ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT 'admin',
       ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1,
       ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0`
    )
    await conn.execute('INSERT INTO admin_users (email, password_hash, role) VALUES (?, ?, ?)', [
      'legacy@cho.gov.ph', HASH_A, 'root',
    ])
    const run = await expectAbort(conn, 'admin_users_role_invalid')
    check('S8', 'invalid role aborts and names the guard', run.aborted && run.matched, run.message)
    check('S8', 'abort leaves the schema untouched (no audit table, no CHECKs)',
      !(await tableExists(conn, 'admin_audit_log')) &&
        colNames(await columns(conn, 'admin_users')).join(',') ===
          'created_at,email,is_active,must_change_password,password_hash,role')
    const [checks] = await conn.query(
      `SELECT COUNT(*) AS c FROM information_schema.table_constraints
       WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND constraint_type = 'CHECK'`
    )
    check('S8', 'no CHECK constraint was added before validation passed', Number(checks[0].c) === 0)
    check('S8', 'invalid role value was not rewritten', (await countRows(conn, "SELECT COUNT(*) AS c FROM admin_users WHERE role = 'root'")) === 1)
  })

  // ---------------------------------------------------------------- S9
  await withDb('mig_s9', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(
      `ALTER TABLE admin_users ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT 'admin',
       ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1,
       ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0`
    )
    await conn.execute('INSERT INTO admin_users (email, password_hash, is_active) VALUES (?, ?, ?)', [
      'flag@cho.gov.ph', HASH_A, 2,
    ])
    const run = await expectAbort(conn, 'admin_users_is_active_invalid')
    check('S9', 'invalid is_active aborts and names the guard', run.aborted && run.matched, run.message)
    check('S9', 'invalid flag value left as-is for the operator to fix',
      (await countRows(conn, 'SELECT COUNT(*) AS c FROM admin_users WHERE is_active = 2')) === 1)
  })

  // ---------------------------------------------------------------- S10
  await withDb('mig_s10', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      actor_email VARCHAR(254) NOT NULL,
      action VARCHAR(32) NOT NULL,
      target_email VARCHAR(254) NOT NULL DEFAULT '',
      details VARCHAR(500) NOT NULL DEFAULT '',
      ip_address VARCHAR(45) NOT NULL DEFAULT '',
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_admin_audit_created (target_email),
      UNIQUE KEY idx_admin_audit_target (created_at, target_email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    await conn.execute("INSERT INTO admin_audit_log (actor_email, action, created_at) VALUES ('a','b','c')")
    await runMigration(conn)
    const idx = await indexes(conn, 'admin_audit_log')
    const created = idx.filter((i) => i.name === 'idx_admin_audit_created')
    const target = idx.filter((i) => i.name === 'idx_admin_audit_target')
    check('S10', 'wrong created_at index is rebuilt on the right column',
      created.length === 1 && created[0].col === 'created_at' && Number(created[0].nonUnique) === 1,
      JSON.stringify(created))
    check('S10', 'composite/unique target index is rebuilt correctly',
      target.length === 1 && target[0].col === 'target_email' && Number(target[0].nonUnique) === 1,
      JSON.stringify(target))
    check('S10', 'rows survived the index rebuild',
      (await countRows(conn, 'SELECT COUNT(*) AS c FROM admin_audit_log')) === 1)
  })

  // ---------------------------------------------------------------- S11
  await withDb('mig_s11a', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      id VARCHAR(40) NOT NULL,
      actor_email VARCHAR(254) NOT NULL,
      action VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    await conn.execute("INSERT INTO admin_audit_log (id, actor_email, action, created_at) VALUES ('abc','a','b','c')")
    const run = await expectAbort(conn, 'admin_audit_log_id_type_incompatible')
    check('S11', 'non-integer audit id aborts instead of being converted', run.aborted && run.matched, run.message)
    check('S11', 'string id row untouched', (await countRows(conn, "SELECT COUNT(*) AS c FROM admin_audit_log WHERE id = 'abc'")) === 1)
  })

  await withDb('mig_s11b', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      id BIGINT UNSIGNED NOT NULL,
      actor_email VARCHAR(254) NOT NULL,
      action VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    await conn.execute("INSERT INTO admin_audit_log (id, actor_email, action, created_at) VALUES (7,'a','b','c')")
    await runMigration(conn)
    const idCol = (await columns(conn, 'admin_audit_log')).find((c) => c.name === 'id')
    check('S11', 'integer id without AUTO_INCREMENT is repaired in place',
      idCol.type === 'bigint unsigned' && /auto_increment/.test(idCol.extra), `${idCol.type}/${idCol.extra}`)
    check('S11', 'existing id value preserved (7)', (await countRows(conn, 'SELECT COUNT(*) AS c FROM admin_audit_log WHERE id = 7')) === 1)
  })

  await withDb('mig_s11c', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      actor_email VARCHAR(254) NOT NULL,
      action VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    await conn.execute("INSERT INTO admin_audit_log (actor_email, action, created_at) VALUES ('a','b','c')")
    await runMigration(conn)
    const idCol = (await columns(conn, 'admin_audit_log')).find((c) => c.name === 'id')
    check('S11', 'INT id widened to BIGINT UNSIGNED without losing AUTO_INCREMENT',
      idCol.type === 'bigint unsigned' && /auto_increment/.test(idCol.extra), `${idCol.type}/${idCol.extra}`)
    check('S11', 'widened column kept the row', (await countRows(conn, 'SELECT COUNT(*) AS c FROM admin_audit_log')) === 1)
  })

  // ---------------------------------------------------------------- S12
  await withDb('mig_s12', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    // A pre-existing, unrelated persistent table that happens to share the old
    // guard-table name must survive the migration untouched.
    await conn.query('CREATE TABLE admin_migration_guard (note VARCHAR(64) NOT NULL)')
    await conn.execute("INSERT INTO admin_migration_guard (note) VALUES ('not ours')")
    await runMigration(conn)
    check('S12', 'pre-existing admin_migration_guard table is not dropped',
      (await tableExists(conn, 'admin_migration_guard')) &&
        (await countRows(conn, 'SELECT COUNT(*) AS c FROM admin_migration_guard')) === 1)
    check('S12', 'migration still completed', colNames(await columns(conn, 'admin_users')).length === 9)
  })

  // ---------------------------------------------------------------- S13
  await withDb('mig_s13', async (conn) => {
    const run = await expectAbortLater(conn)
    check('S13', 'missing admin_users aborts with a clear message', run.aborted && run.matched, run.message)
  })

  async function expectAbortLater(conn) {
    try {
      await runMigration(conn)
      return { aborted: false, message: '' }
    } catch (e) {
      const message = short(e)
      return { aborted: true, message, matched: message.includes('admin_users_table_missing') }
    }
  }

  // ---------------------------------------------------------------- S14
  // The server-version guard is a single comparison on a parsed VERSION()
  // string. No older server is available here, so the parse itself is tested
  // against the strings a real server reports (including MariaDB).
  {
    const parse = async (versionString) => {
      const [rows] = await admin.query(
        `SELECT
           CAST(SUBSTRING_INDEX(?, '.', 1) AS UNSIGNED) * 10000
         + CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(?, '.', 2), '.', -1) AS UNSIGNED) * 100
         + CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(?, '.', 3), '.', -1) AS UNSIGNED) AS num,
         (? LIKE '%MariaDB%') AS mariadb`,
        [versionString, versionString, versionString, versionString]
      )
      return { num: Number(rows[0].num), mariadb: Number(rows[0].mariadb) === 1 }
    }
    const cases = [
      ['5.7.44', 50744, false],
      ['8.0.15', 80015, false],
      ['8.0.16', 80016, false],
      ['8.0.43-0ubuntu0.22.04.1', 80043, false],
      ['10.11.6-MariaDB', 101106, true],
    ]
    let ok = true
    const seen = []
    for (const [input, expected, isMaria] of cases) {
      const parsed = await parse(input)
      seen.push(`${input}->${parsed.num}${parsed.mariadb ? '/mariadb' : ''}`)
      if (parsed.num !== expected || parsed.mariadb !== isMaria) ok = false
      // the migration's guard: num >= 80016 AND not mariadb
      if ((parsed.num >= 80016 && !parsed.mariadb) !== (input === '8.0.16' || input.startsWith('8.0.4'))) ok = false
    }
    check('S14', 'server-version guard parses real version strings correctly', ok, seen.join(' '))
  }

  // ---------------------------------------------------------------- S15
  // A CHECK constraint that already carries the expected NAME but a different
  // rule must be detected and replaced, not trusted because the name matches.
  await withDb('mig_s15', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`ALTER TABLE admin_users
      ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT 'admin'
        CONSTRAINT chk_admin_users_role CHECK (role <> ''),
      ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1,
      ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0`)
    await conn.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', ['admin@cho.gov.ph', HASH_A])
    await runMigration(conn)

    const [clause] = await conn.query(
      `SELECT cc.CHECK_CLAUSE AS c
       FROM information_schema.check_constraints cc
       JOIN information_schema.table_constraints tc
         ON tc.constraint_schema = cc.constraint_schema AND tc.constraint_name = cc.constraint_name
       WHERE cc.constraint_schema = DATABASE() AND tc.table_name = 'admin_users'
         AND cc.constraint_name = 'chk_admin_users_role'`
    )
    const norm = String(clause[0]?.c || '').toLowerCase()
      .replace(/_utf8mb4/g, '').replace(/[`'"()\\\s]/g, '')
    check('S15', 'wrong same-named CHECK is replaced with the canonical rule',
      norm === 'roleinadmin,superadmin', norm)

    let rejected = null
    try {
      await conn.execute("UPDATE admin_users SET role = 'root' WHERE email = 'admin@cho.gov.ph'")
    } catch (e) {
      rejected = e
    }
    check('S15', 'the replaced constraint now rejects an invalid role', Boolean(rejected), rejected?.code || 'accepted')
    check('S15', 'existing admin row survived the constraint replacement',
      (await countRows(conn, "SELECT COUNT(*) AS c FROM admin_users WHERE role = 'admin'")) === 1)
  })

  // ---------------------------------------------------------------- S16
  // The restricted application account must not be able to run the migration.
  // MySQL reports the missing CREATE TEMPORARY TABLES privilege as ER_DBACCESS_
  // DENIED_ERROR (1044), so the test proves the cause instead of matching text:
  // the same account succeeds once that one privilege is granted.
  await withDb('mig_s16', async (conn, dbName) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.execute('INSERT INTO admin_users (email, password_hash) VALUES (?, ?)', ['admin@cho.gov.ph', HASH_A])
    const restricted = `cho_app_${Date.now()}`.slice(0, 30)
    await admin.query(`CREATE USER '${restricted}'@'%' IDENTIFIED BY 'Test-Password-123'`)
    const appPrivileges = 'SELECT, INSERT, UPDATE, DELETE, ALTER, CREATE'
    await admin.query(`GRANT ${appPrivileges} ON \`${dbName}\`.* TO '${restricted}'@'%'`)

    const connect = () => mysql.createConnection({
      host: '127.0.0.1', port: db.port, user: restricted, password: 'Test-Password-123',
      database: dbName, multipleStatements: true,
    })

    const appConn = await connect()
    let authenticated = false
    let denied = null
    try {
      const [one] = await appConn.query('SELECT 1 AS one')
      authenticated = Number(one[0]?.one) === 1
      await appConn.query(MIGRATION)
    } catch (e) {
      denied = e
    } finally {
      await appConn.end().catch(() => {})
    }
    check('S16', 'the restricted account authenticates but the migration is refused',
      authenticated && Boolean(denied) && Number(denied?.errno) === 1044,
      `auth=${authenticated} errno=${denied?.errno} ${short(denied)}`)
    check('S16', 'the refused run changed nothing',
      colNames(await columns(conn, 'admin_users')).join(',') === 'created_at,email,password_hash' &&
        !(await tableExists(conn, 'admin_audit_log')))

    // One extra privilege is the documented difference: it must be sufficient.
    await admin.query(`GRANT CREATE TEMPORARY TABLES ON \`${dbName}\`.* TO '${restricted}'@'%'`)
    const appConn2 = await connect()
    let secondError = ''
    try {
      await appConn2.query(MIGRATION)
    } catch (e) {
      secondError = short(e)
    } finally {
      await appConn2.end().catch(() => {})
      await admin.query(`DROP USER '${restricted}'@'%'`).catch(() => {})
    }
    check('S16', 'granting only CREATE TEMPORARY TABLES makes the same account succeed',
      secondError === '' && colNames(await columns(conn, 'admin_users')).length === 9,
      secondError || 'migration completed')
  })

  // ---------------------------------------------------------------- S17
  // The validation tables are TEMPORARY: they must be gone after a successful
  // run, so the same names stay free for ordinary objects.
  await withDb('mig_s17', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await runMigration(conn)
    let namesFree = true
    for (const name of ['cho_admin_migration_guard', 'cho_admin_migration_postcheck']) {
      try {
        await conn.query(`CREATE TABLE \`${name}\` (probe INT)`)
        await conn.query(`DROP TABLE \`${name}\``)
      } catch {
        namesFree = false
      }
    }
    check('S17', 'temporary validation tables are cleaned up after a successful run', namesFree)
  })

  // ---------------------------------------------------------------- S18
  // Duplicate non-NULL usernames must stop the migration during preflight. The
  // comparison uses the column collation, so 'shared.alias' and 'Shared.Alias'
  // collide exactly as they would under the UNIQUE index.
  await withDb('mig_s18', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query('ALTER TABLE admin_users ADD COLUMN username VARCHAR(64) NULL AFTER password_hash')
    await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, ?)', [
      'first@cho.gov.ph', HASH_A, 'shared.alias',
    ])
    await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, ?)', [
      'second@cho.gov.ph', HASH_B, 'Shared.Alias',
    ])
    const abort = await expectAbort(conn, 'admin_users_duplicate_usernames')
    check('S18', 'duplicate usernames abort with a named diagnostic', abort.aborted && abort.matched, abort.message)

    const names = colNames(await columns(conn, 'admin_users'))
    const [aliasRows] = await conn.query('SELECT username FROM admin_users ORDER BY email')
    check('S18', 'no persistent DDL ran and no alias was renamed or deleted',
      names.join(',') === 'created_at,email,password_hash,username' &&
        !(await tableExists(conn, 'admin_audit_log')) &&
        aliasRows.map((r) => r.username).join(',') === 'shared.alias,Shared.Alias',
      names.join(','))

    // NULL aliases are not duplicates: the UNIQUE index tolerates several.
    await conn.query("DELETE FROM admin_users WHERE email = 'second@cho.gov.ph'")
    await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, NULL)', [
      'third@cho.gov.ph', HASH_C,
    ])
    await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, NULL)', [
      'fourth@cho.gov.ph', HASH_C,
    ])
    const clean = await expectAbort(conn, 'no-abort-expected')
    check('S18', 'several NULL aliases do not trigger the duplicate preflight', !clean.aborted, clean.message)
  })

  // ---------------------------------------------------------------- S19
  // A composite UNIQUE (username, email) named uq_admin_username satisfies a
  // naive "does a row mention username?" check but does not enforce uniqueness
  // of username. It must be recognised as wrong and replaced.
  await withDb('mig_s19', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query('ALTER TABLE admin_users ADD COLUMN username VARCHAR(64) NULL AFTER password_hash')
    await conn.query('CREATE UNIQUE INDEX uq_admin_username ON admin_users (username, email)')
    // Only one row: the duplicate-username preflight (S18) would otherwise stop
    // this scenario before the index is ever examined.
    await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, ?)', [
      'one@cho.gov.ph', HASH_A, 'same.alias',
    ])
    await runMigration(conn)

    const def = (await indexes(conn, 'admin_users')).filter((r) => r.name === 'uq_admin_username')
    check('S19', 'composite unique index is replaced by a single-column unique index',
      def.length === 1 && def[0].col === 'username' && Number(def[0].nonUnique) === 0 && def[0].subPart === null,
      JSON.stringify(def))

    let duplicateRejected = false
    try {
      await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, ?)', [
        'three@cho.gov.ph', HASH_C, 'same.alias',
      ])
    } catch (e) {
      duplicateRejected = e.code === 'ER_DUP_ENTRY'
    }
    check('S19', 'username is now unique on its own', duplicateRejected)
  })

  // ---------------------------------------------------------------- S20
  // Same-name index that is not unique -> corrected; an unrelated index that
  // also covers username must survive untouched.
  await withDb('mig_s20', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query('ALTER TABLE admin_users ADD COLUMN username VARCHAR(64) NULL AFTER password_hash')
    await conn.query('CREATE INDEX uq_admin_username ON admin_users (username)')
    await conn.query('CREATE INDEX idx_username_lookup ON admin_users (username)')
    await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, ?)', [
      'solo@cho.gov.ph', HASH_A, 'solo.alias',
    ])
    await runMigration(conn)

    const all = await indexes(conn, 'admin_users')
    const named = all.filter((r) => r.name === 'uq_admin_username')
    const other = all.filter((r) => r.name === 'idx_username_lookup')
    check('S20', 'a non-unique index with the expected name becomes unique',
      named.length === 1 && Number(named[0].nonUnique) === 0 && named[0].subPart === null,
      JSON.stringify(named))
    check('S20', 'an unrelated index on username is left in place',
      other.length === 1 && Number(other[0].nonUnique) === 1,
      JSON.stringify(other))
  })

  // ---------------------------------------------------------------- S21
  // A UNIQUE index on a prefix (username(10)) is the wrong definition even
  // though it is unique; it is corrected to the full column.
  await withDb('mig_s21', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query('ALTER TABLE admin_users ADD COLUMN username VARCHAR(64) NULL AFTER password_hash')
    await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, ?)', [
      'prefix-one@cho.gov.ph', HASH_A, 'abcdefghij-one',
    ])
    await conn.query('CREATE UNIQUE INDEX uq_admin_username ON admin_users (username(10))')
    await runMigration(conn)

    const def = (await indexes(conn, 'admin_users')).filter((r) => r.name === 'uq_admin_username')
    check('S21', 'a prefix-length unique index is replaced by a full-column unique index',
      def.length === 1 && def[0].col === 'username' && Number(def[0].nonUnique) === 0 && def[0].subPart === null,
      JSON.stringify(def))

    let sharedPrefixAccepted = false
    try {
      await conn.execute('INSERT INTO admin_users (email, password_hash, username) VALUES (?, ?, ?)', [
        'prefix-two@cho.gov.ph', HASH_B, 'abcdefghij-two',
      ])
      sharedPrefixAccepted = true
    } catch { /* rejected by the old prefix index */ }
    check('S21', 'aliases sharing only the first 10 characters are accepted after the fix', sharedPrefixAccepted)
  })

  // ---------------------------------------------------------------- S22
  // Negative audit ids cannot become BIGINT UNSIGNED. They must abort in
  // preflight, before any persistent DDL, and the rows must stay untouched.
  await withDb('mig_s22', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit())
    await conn.query(
      "INSERT INTO admin_audit_log (id, actor_email, action, created_at) VALUES " +
        "(5, 'a@cho.gov.ph', 'kept.before', '2026-01-01T00:00:00.000Z'), " +
        "(-2, 'a@cho.gov.ph', 'legacy.negative', '2026-01-01T00:00:00.000Z')"
    )
    const abort = await expectAbort(conn, 'admin_audit_log_id_negative')
    const [ids] = await conn.query('SELECT id FROM admin_audit_log ORDER BY id')
    const names = colNames(await columns(conn, 'admin_users'))
    check('S22', 'negative audit ids abort with a named diagnostic', abort.aborted && abort.matched, abort.message)
    check('S22', 'existing audit ids are untouched and no persistent DDL ran',
      ids.map((r) => String(r.id)).join(',') === '-2,5' &&
        names.join(',') === 'created_at,email,password_hash',
      `${ids.map((r) => String(r.id)).join(',')} | ${names.join(',')}`)
  })

  // ---------------------------------------------------------------- S23
  // Positive control: valid ids survive the conversion unchanged, and the
  // AUTO_INCREMENT counter continues above the highest existing id.
  await withDb('mig_s23', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit())
    await conn.query(
      "INSERT INTO admin_audit_log (id, actor_email, action, created_at) VALUES " +
        "(1, 'a@cho.gov.ph', 'a', '2026-01-01T00:00:00.000Z'), " +
        "(2, 'a@cho.gov.ph', 'b', '2026-01-01T00:00:00.000Z'), " +
        "(999, 'a@cho.gov.ph', 'c', '2026-01-01T00:00:00.000Z')"
    )
    await runMigration(conn)

    const [ids] = await conn.query('SELECT id FROM admin_audit_log ORDER BY id')
    await conn.execute(
      "INSERT INTO admin_audit_log (actor_email, action, created_at) VALUES " +
        "('x@cho.gov.ph', 'after.migration', '2026-01-03T00:00:00.000Z')"
    )
    const [fresh] = await conn.query('SELECT MAX(id) AS m FROM admin_audit_log')
    check('S23', 'existing valid audit ids are preserved exactly', ids.map((r) => String(r.id)).join(',') === '1,2,999')
    check('S23', 'AUTO_INCREMENT continues above the highest preserved id', Number(fresh[0].m) === 1000, String(fresh[0].m))
  })

  // ---------------------------------------------------------------- S24
  // The final verification must actually assert the four id properties, and the
  // assertions must fire when the schema no longer satisfies them.
  await withDb('mig_s24', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await runMigration(conn)
    const stage6 = migrationStage('-- STAGE 6')

    const covers = [
      ['column type', /@cho_final_id_type\s*<>\s*'bigint unsigned'/],
      ['nullability', /@cho_final_id_nullable\s*<>\s*'NO'/],
      ['auto_increment', /@cho_final_id_extra[\s\S]{0,200}auto_increment/],
      ['primary key shape', /@cho_final_pk_ok\s*=\s*0/],
    ]
    // Each preload statement is delimited by its own terminating semicolon, so the
    // two ledgers are parsed independently: a name preloaded into the wrong one
    // no longer satisfies the check for the other.
    const preloadOf = (table) => {
      const start = MIGRATION.indexOf(`INSERT INTO \`${table}\` (\`assertion\`) VALUES`)
      if (start === -1) return new Set()
      const end = MIGRATION.indexOf(';', start)
      const block = MIGRATION.slice(start, end)
      return new Set([...block.matchAll(/\('([a-z0-9_]+)'\)/g)].map((m) => m[1]))
    }
    const raised = [...MIGRATION.matchAll(
      /INSERT INTO `(cho_admin_migration_(?:guard|postcheck))` \(`assertion`\) VALUES \(''([a-z0-9_]+)''\)/g
    )].map((m) => ({ ledger: m[1], name: m[2] }))
    const guardPreload = preloadOf('cho_admin_migration_guard')
    const postPreload = preloadOf('cho_admin_migration_postcheck')
    const guardRaised = raised.filter((r) => r.ledger === 'cho_admin_migration_guard')
    const postRaised = raised.filter((r) => r.ledger === 'cho_admin_migration_postcheck')
    const unarmed = [
      ...guardRaised.filter((r) => !guardPreload.has(r.name)).map((r) => `guard:${r.name}`),
      ...postRaised.filter((r) => !postPreload.has(r.name)).map((r) => `post:${r.name}`),
    ]
    const wrongLedger = [
      ...guardRaised.filter((r) => !guardPreload.has(r.name) && postPreload.has(r.name)).map((r) => `guard->post:${r.name}`),
      ...postRaised.filter((r) => !postPreload.has(r.name) && guardPreload.has(r.name)).map((r) => `post->guard:${r.name}`),
    ]
    const overlap = [...guardPreload].filter((n) => postPreload.has(n))
    check('S24', 'every raised assertion is preloaded in its OWN ledger (duplicate-key abort armed)',
      unarmed.length === 0 && wrongLedger.length === 0 && overlap.length === 0 &&
        guardRaised.length > 0 && postRaised.length > 0,
      `guard=${guardRaised.length}/${guardPreload.size} post=${postRaised.length}/${postPreload.size}` +
        (unarmed.length ? ` missing: ${unarmed.join(', ')}` : '') +
        (wrongLedger.length ? ` wrong ledger: ${wrongLedger.join(', ')}` : '') +
        (overlap.length ? ` overlap: ${overlap.join(', ')}` : ''))

    const missing = covers.filter(([, re]) => !re.test(stage6)).map(([label]) => label)
    check('S24', 'stage 6 asserts type, nullability, auto_increment and primary-key shape',
      missing.length === 0, missing.length ? `missing: ${missing.join(', ')}` : 'all four present')

    // Break 1: drop AUTO_INCREMENT only.
    await conn.query('ALTER TABLE admin_audit_log MODIFY id BIGINT UNSIGNED NOT NULL')
    let breakOne = ''
    try {
      await conn.query(stage6)
    } catch (e) {
      breakOne = short(e)
    }
    check('S24', 'the postcheck rejects an id that lost AUTO_INCREMENT',
      breakOne.includes('admin_audit_log_id_is_not_auto_increment'), breakOne)

    // Break 2: restore AUTO_INCREMENT, then widen the primary key to (id, created_at).
    await conn.query('ALTER TABLE admin_audit_log MODIFY id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT')
    await conn.query('ALTER TABLE admin_audit_log DROP PRIMARY KEY, ADD PRIMARY KEY (id, created_at)')
    let breakTwo = ''
    try {
      await conn.query(stage6)
    } catch (e) {
      breakTwo = short(e)
    }
    check('S24', 'the postcheck rejects a composite primary key',
      breakTwo.includes('admin_audit_log_primary_key_incomplete'), breakTwo)
  })

  // ------------------------------------------------- S25-S30
  // Incompatible audit column DEFINITIONS must stop the migration in preflight.
  // Stage 3 only adds missing columns, so a wrongly shaped legacy column would
  // otherwise survive into production and truncate or reject real writes.
  await auditDefinitionCase('mig_s25', 'S25', 'admin_audit_log_action_definition_incompatible', { action: 'VARCHAR(10) NOT NULL' })
  await auditDefinitionCase('mig_s26', 'S26', 'admin_audit_log_actor_email_definition_incompatible', { actor_email: 'VARCHAR(254) NULL' })
  await auditDefinitionCase('mig_s27', 'S27', 'admin_audit_log_target_email_definition_incompatible',
    { target_email: 'INT NOT NULL DEFAULT 0' }, auditRow({ target: '980' }), 'target_email')
  await auditDefinitionCase('mig_s28', 'S28', 'admin_audit_log_details_definition_incompatible', { details: "VARCHAR(120) NOT NULL DEFAULT ''" })
  await auditDefinitionCase('mig_s29', 'S29', 'admin_audit_log_ip_address_definition_incompatible', { ip_address: "VARCHAR(15) NOT NULL DEFAULT ''" })
  await auditDefinitionCase('mig_s30', 'S30', 'admin_audit_log_created_at_definition_incompatible',
    { created_at: 'DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)' },
    auditRow({ created: "'2026-01-02 03:04:05.000'" }), 'created_at')

  // ---------------------------------------------------------------- S31
  // Missing columns stay eligible: an id-only audit table is completed with the
  // canonical definitions and the postcheck accepts the result.
  await withDb('mig_s31', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (
      id BIGINT NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`)
    await conn.query("INSERT INTO admin_audit_log (id) VALUES (3)")
    await runMigration(conn)
    const cols = await columns(conn, 'admin_audit_log')
    const shape = cols.map((c) => `${c.name}:${c.type}:${c.nullable}`).join(',')
    const expected =
      'id:bigint unsigned:NO,actor_email:varchar(254):NO,action:varchar(32):NO,' +
      'target_email:varchar(254):NO,details:varchar(500):NO,ip_address:varchar(45):NO,created_at:varchar(32):NO'
    check('S31', 'an id-only audit table is completed with the canonical definitions', shape === expected, shape)
    const [[row]] = await conn.query('SELECT id, action, details FROM admin_audit_log WHERE id = 3')
    check('S31', 'the pre-existing id survives and the added columns are backfilled empty',
      String(row?.id) === '3' && row?.action === '' && row?.details === '', JSON.stringify(row))
  })

  // ---------------------------------------------------------------- S32
  // Stage 6 must re-verify the definitions on the landed schema, not only that
  // the columns exist.
  await withDb('mig_s32', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await runMigration(conn)
    const stage6 = migrationStage('-- STAGE 6')
    const staticSource = migrationStage('-- STAGE 6')
    const asserted = ['action', 'actor_email', 'target_email', 'details', 'ip_address', 'created_at']
      .filter((c) => new RegExp(`@cho_post_bad_audit_${c}\\s*>\\s*0`).test(staticSource))
    check('S32', 'stage 6 asserts the full definition of all six audit columns',
      asserted.length === 6, `${asserted.length}/6`)

    await conn.query('ALTER TABLE admin_audit_log MODIFY action VARCHAR(10) NOT NULL DEFAULT \'\'')
    let breakMessage = ''
    try {
      await conn.query(stage6)
    } catch (e) {
      breakMessage = short(e)
    }
    check('S32', 'the postcheck rejects a narrowed action column after the fact',
      breakMessage.includes('admin_audit_log_action_definition_incompatible__post'), breakMessage)
  })

  // ---------------------------------------------------------------- S33-S37 (F1)
  // Index-key headroom: the two indexed audit columns must fit InnoDB's key
  // limit on this server, or stage 4 would fail after stages 2-3 committed.
  const keyLimitOf = async (conn) => {
    const [[env]] = await conn.query('SELECT @@innodb_page_size AS p')
    const base = Number(env.p) >= 16384 ? 3072 : Number(env.p) === 8192 ? 1536 : 768
    const [[tbl]] = await conn.query(
      "SELECT UPPER(ROW_FORMAT) AS rf FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'"
    )
    return ['COMPACT', 'REDUNDANT'].includes(tbl?.rf) && base > 767 ? 767 : base
  }

  await auditDefinitionCase('mig_s33', 'S33', 'admin_audit_log_target_email_key_too_long__shorten_column',
    { target_email: "VARCHAR(1000) NOT NULL DEFAULT ''" }, auditRow(), 'target_email key length')
  await auditDefinitionCase('mig_s34', 'S34', 'admin_audit_log_created_at_key_too_long__shorten_column',
    { created_at: 'VARCHAR(1000) NOT NULL' }, auditRow(), 'created_at key length')

  // Exactly at the limit: accepted, and the index is really created.
  await withDb('mig_s35', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit())
    const limit = await keyLimitOf(conn)
    const chars = Math.floor(limit / 4)
    await conn.query(`ALTER TABLE admin_audit_log MODIFY target_email VARCHAR(${chars}) NOT NULL DEFAULT ''`)
    await conn.query(auditRow())
    await runMigration(conn)
    const idx = (await indexes(conn, 'admin_audit_log')).filter((r) => r.name === 'idx_admin_audit_target')
    const col = (await columns(conn, 'admin_audit_log')).find((c) => c.name === 'target_email')
    check('S35', `a column exactly at the ${limit}-byte key limit migrates and is indexed`,
      idx.length === 1 && Number(idx[0].nonUnique) === 1 && idx[0].subPart === null &&
        col?.type === `varchar(${chars})`, `${col?.type} idx=${JSON.stringify(idx)}`)
  })

  // One character past the limit: preflight failure, nothing changed.
  await withDb('mig_s36', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit())
    const limit = await keyLimitOf(conn)
    const chars = Math.floor(limit / 4) + 1
    await conn.query(`ALTER TABLE admin_audit_log MODIFY target_email VARCHAR(${chars}) NOT NULL DEFAULT ''`)
    await conn.query(auditRow())
    const before = await columns(conn, 'admin_audit_log')
    const abort = await expectAbort(conn, 'admin_audit_log_target_email_key_too_long')
    const after = await columns(conn, 'admin_audit_log')
    const [[row]] = await conn.query('SELECT id, details FROM admin_audit_log')
    check('S36', `one character past the ${limit}-byte limit is rejected in preflight`,
      abort.aborted && abort.matched, abort.message)
    check('S36', 'no persistent DDL ran and the row is intact',
      JSON.stringify(after) === JSON.stringify(before) && String(row?.id) === '42')
  })

  // Wider than canonical but indexable: still accepted on purpose.
  await withDb('mig_s37', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit())
    const limit = await keyLimitOf(conn)
    await conn.query("ALTER TABLE admin_audit_log MODIFY target_email VARCHAR(300) NOT NULL DEFAULT ''")
    await conn.query(auditRow())
    const fits = 300 * 4 <= limit
    let err = ''
    try { await runMigration(conn) } catch (e) { err = short(e) }
    const col = (await columns(conn, 'admin_audit_log')).find((c) => c.name === 'target_email')
    check('S37', `a wider-than-canonical column that still fits (${300 * 4}/${limit} bytes) is accepted`,
      fits && err === '' && col?.type === 'varchar(300)', err || col?.type)
  })

  // ---------------------------------------------------------------- S38-S41 (F2)
  // Canonical charset: a valid legacy table with a missing column migrates, and
  // the completed columns are utf8mb4 / utf8mb4_0900_ai_ci like schema.sql.
  await withDb('mig_s38', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit())
    await conn.query('ALTER TABLE admin_audit_log DROP COLUMN details')
    await conn.query(
      "INSERT INTO admin_audit_log (id, actor_email, action, target_email, ip_address, created_at) " +
        "VALUES (42, 'actor@cho.gov.ph', 'kept', 'target@cho.gov.ph', '127.0.0.1', '2026-01-02T03:04:05.000Z')"
    )
    await runMigration(conn)
    const cols = await columns(conn, 'admin_audit_log')
    const text = cols.filter((c) => c.name !== 'id')
    const [[tbl]] = await conn.query(
      "SELECT table_collation AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'"
    )
    const charsets = await conn.query(
      "SELECT COLUMN_NAME n, CHARACTER_SET_NAME cs, COLLATION_NAME co FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND COLUMN_NAME <> 'id'"
    )
    const bad = charsets[0].filter((r) => r.cs !== 'utf8mb4' || r.co !== 'utf8mb4_0900_ai_ci')
    check('S38', 'a canonical legacy table with a missing column still migrates',
      text.length === 6 && cols.length === 7, cols.map((c) => c.name).join(','))
    check('S38', 'the re-added and existing columns are utf8mb4 / utf8mb4_0900_ai_ci',
      bad.length === 0 && tbl.c === 'utf8mb4_0900_ai_ci', bad.map((r) => `${r.n}:${r.cs}/${r.co}`).join(',') || tbl.c)
  })

  // A latin1 legacy table must be rejected, never converted.
  await withDb('mig_s39', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit().replace('CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci', 'CHARSET=latin1'))
    await conn.query(auditRow())
    const before = await columns(conn, 'admin_audit_log')
    const abort = await expectAbort(conn, 'admin_audit_log_table_collation_not_canonical')
    const after = await columns(conn, 'admin_audit_log')
    const [[row]] = await conn.query('SELECT id, action FROM admin_audit_log')
    const [[tbl]] = await conn.query(
      "SELECT table_collation AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'"
    )
    check('S39', 'a latin1 audit table is rejected with a named assertion',
      abort.aborted && abort.matched, abort.message)
    check('S39', 'the table is neither converted nor altered, and the row survives',
      JSON.stringify(after) === JSON.stringify(before) && tbl.c === 'latin1_swedish_ci' && String(row?.id) === '42',
      tbl.c)
  })

  // Canonical table, one column forced to latin1.
  await withDb('mig_s40', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit({ details: "VARCHAR(500) CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL DEFAULT ''" }))
    await conn.query(auditRow())
    const before = await columns(conn, 'admin_audit_log')
    const abort = await expectAbort(conn, 'admin_audit_log_details_charset_or_collation_incompatible')
    const after = await columns(conn, 'admin_audit_log')
    const [[row]] = await conn.query('SELECT id FROM admin_audit_log')
    check('S40', 'a single latin1 column is rejected and named', abort.aborted && abort.matched, abort.message)
    check('S40', 'no DDL ran and the row is intact',
      JSON.stringify(after) === JSON.stringify(before) && String(row?.id) === '42')
  })

  // Canonical charset but a non-canonical collation on one column.
  await withDb('mig_s41', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit({ action: 'VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL' }))
    await conn.query(auditRow())
    const abort = await expectAbort(conn, 'admin_audit_log_action_charset_or_collation_incompatible')
    const [[meta]] = await conn.query(
      "SELECT COLLATION_NAME co FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'action'"
    )
    check('S41', 'a non-canonical collation is rejected and named', abort.aborted && abort.matched, abort.message)
    check('S41', 'the column collation is untouched', meta.co === 'utf8mb4_general_ci', meta.co)
  })

  // ---------------------------------------------------------------- S42-S45 (F3)
  const defaultsOf = async (conn) => {
    const cols = await columns(conn, 'admin_audit_log')
    const pick = (n) => cols.find((c) => c.name === n)
    return {
      actor: pick('actor_email')?.def,
      action: pick('action')?.def,
      created: pick('created_at')?.def,
      target: pick('target_email')?.def,
      details: pick('details')?.def,
      ip: pick('ip_address')?.def,
      allNotNull: cols.filter((c) => c.name !== 'id').every((c) => c.nullable === 'NO'),
    }
  }
  const canonicalDefaults = (d) =>
    d.actor === null && d.action === null && d.created === null &&
    d.target === '' && d.details === '' && d.ip === '' && d.allNotNull

  // A freshly created table ends up with the canonical defaults in schema.sql.
  await withDb('mig_s42', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(`CREATE TABLE admin_audit_log (id BIGINT NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
    await conn.query('INSERT INTO admin_audit_log (id) VALUES (3)')
    await runMigration(conn)
    const d = await defaultsOf(conn)
    check('S42', 'a created audit table matches the canonical defaults exactly',
      canonicalDefaults(d), `actor=${JSON.stringify(d.actor)} target=${JSON.stringify(d.target)}`)
    const [[row]] = await conn.query('SELECT id, action FROM admin_audit_log WHERE id = 3')
    check('S42', 'the pre-existing id survives and columns are NOT NULL',
      String(row?.id) === '3' && d.allNotNull)
  })

  // Existing columns that already have no default stay that way.
  await withDb('mig_s43', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit())
    await conn.query(auditRow())
    await runMigration(conn)
    const d = await defaultsOf(conn)
    check('S43', 'columns that already had no default keep none', canonicalDefaults(d),
      `actor=${JSON.stringify(d.actor)}`)
  })

  // Intermediate state: the three columns carry the temporary empty default.
  await withDb('mig_s44', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit({
      actor_email: "VARCHAR(254) NOT NULL DEFAULT ''",
      action: "VARCHAR(32) NOT NULL DEFAULT ''",
      created_at: "VARCHAR(32) NOT NULL DEFAULT ''",
    }))
    await conn.query(auditRow())
    await runMigration(conn)
    const d = await defaultsOf(conn)
    const [[row]] = await conn.query('SELECT id, details, created_at FROM admin_audit_log')
    check('S44', 'temporary empty-string defaults are removed again', canonicalDefaults(d),
      `actor=${JSON.stringify(d.actor)} created=${JSON.stringify(d.created)}`)
    check('S44', 'historical values are unchanged by the default removal',
      String(row?.id) === '42' && row?.details === 'kept detail' &&
        row?.created_at === '2026-01-02T03:04:05.000Z', JSON.stringify(row))
  })

  // Interrupted run: stop between "ADD COLUMN ... DEFAULT ''" and the step that
  // removes that temporary default, so the rerun has to finish the job.
  await withDb('mig_s45', async (conn) => {
    await conn.query(LEGACY_ADMIN_USERS)
    await conn.query(legacyAudit({
      actor_email: "VARCHAR(254) NOT NULL DEFAULT ''",
      action: "VARCHAR(32) NOT NULL DEFAULT ''",
      created_at: "VARCHAR(32) NOT NULL DEFAULT ''",
    }))
    await conn.query(auditRow())
    await conn.query(migrationBefore('-- The three canonically defaultless columns are added with'))
    const midDefaults = await defaultsOf(conn)
    check('S45', 'the interrupted state keeps the temporary default (as designed)',
      midDefaults.actor === '' && midDefaults.action === '' && midDefaults.created === '',
      `actor=${JSON.stringify(midDefaults.actor)}`)
    const [[mid]] = await conn.query('SELECT id, details FROM admin_audit_log')
    await runMigration(conn)
    const d = await defaultsOf(conn)
    const idxCreated = (await indexes(conn, 'admin_audit_log')).filter((r) => r.name === 'idx_admin_audit_created')
    const idxTarget = (await indexes(conn, 'admin_audit_log')).filter((r) => r.name === 'idx_admin_audit_target')
    const [[row]] = await conn.query('SELECT id, details FROM admin_audit_log')
    check('S45', 'an interrupted migration can be rerun to completion',
      canonicalDefaults(d) && d.allNotNull, `mid actor=${JSON.stringify(midDefaults.actor)}`)
    check('S45', 'the rerun finishes the index work the interruption skipped',
      idxCreated.length === 1 && idxTarget.length === 1, `${idxCreated.length}/${idxTarget.length}`)
    check('S45', 'no record was rewritten or lost by the rerun',
      String(row?.id) === String(mid?.id) && row?.details === 'kept detail', JSON.stringify(row))
  })

  // ---------------------------------------------------------------- S46
  // The audit id is read from two different information_schema fields: DATA_TYPE
  // in stage 1 (signed and unsigned both report 'bigint') and COLUMN_TYPE in
  // stage 3 ('bigint unsigned'). Distinct variables keep the two meanings apart,
  // so moving a statement between stages cannot silently invert a comparison.
  {
    const stmtFrom = (marker, end = ');') => {
      const i = MIGRATION.indexOf(marker)
      if (i === -1) return ''
      const j = MIGRATION.indexOf(end, i)
      return MIGRATION.slice(i, j === -1 ? i + 400 : j + end.length)
    }
    const stage1 = MIGRATION.slice(0, MIGRATION.indexOf('-- STAGE 2'))
    const stage3 = MIGRATION.slice(MIGRATION.indexOf('-- STAGE 3'), MIGRATION.indexOf('-- STAGE 4'))
    const stage6 = migrationStage('-- STAGE 6')
    const dataAssign = stmtFrom('SET @cho_audit_id_data_type :=')
    const colAssign = stmtFrom('SET @cho_audit_id_column_type :=')

    check('S46', 'stage 1 reads DATA_TYPE into @cho_audit_id_data_type',
      /DATA_TYPE/.test(dataAssign) && !/COLUMN_TYPE/.test(dataAssign),
      (MIGRATION.match(/SET @cho_audit_id_data_type :=[\s\S]{0,120}/) || [''])[0].slice(0, 80))
    check('S46', 'stage 1 preflight guards use @cho_audit_id_data_type',
      /@cho_audit_id_data_type NOT IN \(/.test(stage1) && /@cho_audit_id_data_type IN \(/.test(stage1))
    check('S46', 'stage 3 reads COLUMN_TYPE into @cho_audit_id_column_type',
      /COLUMN_TYPE/.test(colAssign) && !/DATA_TYPE/.test(colAssign) && stage3.includes(colAssign))
    check('S46', 'stage 3 normalisation compares @cho_audit_id_column_type',
      /@cho_audit_id_column_type <> 'bigint unsigned'/.test(stage3))
    check('S46', 'stage 6 keeps its own independent @cho_final_id_type (COLUMN_TYPE)',
      /SET @cho_final_id_type := \(/.test(stage6) &&
        /COLUMN_TYPE/.test(stmtFrom('SET @cho_final_id_type :=')) &&
        /@cho_final_id_type <> 'bigint unsigned'/.test(stage6))
    check('S46', 'no stale reference to @cho_audit_id_type remains',
      !/@cho_audit_id_type\b/.test(MIGRATION),
      `${(MIGRATION.match(/@cho_audit_id_type\b/g) || []).length} occurrence(s)`)
  }

  // ---------------------------------------------------------------- summary
  const pass = results.filter((r) => r.ok).length
  const fail = results.length - pass
  console.log(`\nMySQL under test: ${version}`)
  console.log(`migration: ${MIGRATION_PATH}`)
  console.log(`\nPASS: ${pass}  FAIL: ${fail}`)
  if (fail > 0) {
    console.log('\nFailures:')
    for (const r of results.filter((x) => !x.ok)) console.log(`  - [${r.scenario}] ${r.name}`)
  }
  process.exitCode = fail > 0 ? 1 : 0
}

try {
  await main()
} catch (error) {
  console.error('\nHARNESS ERROR:', short(error))
  console.error('  code:', error?.code, '| errno:', error?.errno, '| sqlState:', error?.sqlState)
  process.exitCode = 1
} finally {
  try { if (admin) await admin.end() } catch { /* ignore */ }
  try { if (db) await db.stop() } catch { /* ignore */ }
}
