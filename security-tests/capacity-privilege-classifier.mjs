// Classifier audit for the per-date capacity override table.
//
//   node security-tests/capacity-privilege-classifier.mjs
//
// Per-date capacity is migration-first: the runtime only asks "is the override
// table there?" and must answer that from a raw driver error without swallowing
// anything else. Only ER_NO_SUCH_TABLE (1146) naming THAT table means "not
// migrated yet"; a 1146 for another relation, a permission denial, a dead
// connection or a broken statement must propagate.
//
// This test compiles the real module (no copy of the logic) and feeds it both
// synthetic shapes and genuine driver errors from a disposable MySQL server.
//
// Exit code: 0 when every assertion passed, 1 otherwise.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createDB } from 'mysql-memory-server'
import mysql from 'mysql2/promise'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}
const short = (e) => String(e && e.message ? e.message : e).replace(/\s+/g, ' ').slice(0, 160)

// Compile the real module so the test cannot drift from the implementation.
const TABLE = 'test_capacity_overrides'
const outDir = mkdtempSync(join(tmpdir(), 'cho-dberr-'))
let isCreatePrivilegeDenied
let isNoSuchTableError

async function compileClassifier() {
  execFileSync(
    process.execPath,
    [
      resolve(process.cwd(), 'node_modules/typescript/bin/tsc'),
      resolve(process.cwd(), 'src/lib/db/db-errors.ts'),
      '--outDir', outDir,
      '--module', 'nodenext',
      '--moduleResolution', 'nodenext',
      '--target', 'es2022',
      '--lib', 'es2022',
      '--skipLibCheck',
    ],
    { stdio: 'pipe' }
  )
  return import(pathToFileURL(join(outDir, 'db-errors.js')).href)
}

let db = null

async function main() {
  const mod = await compileClassifier()
  isCreatePrivilegeDenied = mod.isCreatePrivilegeDenied
  isNoSuchTableError = mod.isNoSuchTableError
  check('compiled the real classifiers from src/lib/db/db-errors.ts',
    typeof isCreatePrivilegeDenied === 'function' && typeof isNoSuchTableError === 'function')

  // --- "is this table missing?" ---------------------------------------
  const missingCases = [
    ['errno 1146 naming this table', { errno: 1146, code: 'ER_NO_SUCH_TABLE', message: `Table 'db.${TABLE}' doesn't exist` }, true],
    ['code only (no errno)', { code: 'ER_NO_SUCH_TABLE', message: `Table 'db.${TABLE}' doesn't exist` }, true],
    ['message only', { message: `Table 'db.${TABLE}' doesn't exist` }, true],
    ['errno 1146 naming ANOTHER table', { errno: 1146, code: 'ER_NO_SUCH_TABLE', message: "Table 'db.appointments' doesn't exist" }, false],
    ['permission denied 1142', { errno: 1142, code: 'ER_TABLEACCESS_DENIED_ERROR', message: `SELECT command denied to user 'cho_rw'@'localhost' for table '${TABLE}'` }, false],
    ['unknown column 1054', { errno: 1054, code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'test_label' in 'field list'" }, false],
    ['syntax error 1064', { errno: 1064, code: 'ER_PARSE_ERROR', message: 'You have an error in your SQL syntax' }, false],
    ['connection refused', { code: 'ECONNREFUSED', errno: -4078, message: 'connect ECONNREFUSED 127.0.0.1:3306' }, false],
    ['connection lost', { code: 'PROTOCOL_CONNECTION_LOST', message: 'Connection lost' }, false],
    ['null', null, false],
  ]
  for (const [name, error, expected] of missingCases) {
    check(`missing-table: ${name} -> ${expected}`, isNoSuchTableError(error, TABLE) === expected)
  }

  // --- synthetic shapes the driver may produce -------------------------
  const cases = [
    ['errno 1142 (table access denied)', { errno: 1142, code: 'ER_TABLEACCESS_DENIED_ERROR' }, true],
    ['errno 1044 (database access denied)', { errno: 1044, code: 'ER_DBACCESS_DENIED_ERROR' }, true],
    ['errno 1227 (specific privilege denied)', { errno: 1227, code: 'ER_SPECIFIC_ACCESS_DENIED_ERROR' }, true],
    ['message-only denial', { message: "CREATE command denied to user 'cho_app'@'localhost' for table 'x'" }, true],
    ['wrapped denial in a longer message', { message: "Access denied for user; CREATE refused" }, true],
    ['existing table (1050)', { errno: 1050, code: 'ER_TABLE_EXISTS_ERROR', message: "Table 'x' already exists" }, false],
    ['unknown collation (1273)', { errno: 1273, code: 'ER_UNKNOWN_COLLATION', message: "Unknown collation: 'utf8mb4_0900_ai_ci'" }, false],
    ['syntax error (1064)', { errno: 1064, code: 'ER_PARSE_ERROR', message: 'You have an error in your SQL syntax' }, false],
    ['unknown column (1054)', { errno: 1054, code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'test_label'" }, false],
    ['connection refused (ECONNREFUSED)', { code: 'ECONNREFUSED', errno: -4078, message: 'connect ECONNREFUSED 127.0.0.1:3306' }, false],
    ['connection lost (PROTOCOL_CONNECTION_LOST)', { code: 'PROTOCOL_CONNECTION_LOST', message: 'Connection lost' }, false],
    ['access denied at login (1045)', { errno: 1045, code: 'ER_ACCESS_DENIED_ERROR', message: "Access denied for user 'cho_app'@'localhost' (using password: YES)" }, false],
    ['null / undefined', null, false],
  ]
  for (const [name, error, expected] of cases) {
    check(`classifies ${name} as ${expected}`, isCreatePrivilegeDenied(error) === expected)
  }

  // --- genuine driver errors from a disposable server ------------------
  db = await createDB({ version: '8.0.x', dbName: 'priv_classifier', xEnabled: 'OFF', logLevel: 'ERROR' })
  const root = await mysql.createConnection({
    host: '127.0.0.1', port: db.port, user: db.username, password: '', multipleStatements: true,
  })
  await root.query('CREATE DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci')
  await root.query('CREATE TABLE app.existing (id INT PRIMARY KEY) ENGINE=InnoDB')
  const password = 'Classifier-Pass-123'
  await root.query(
    `CREATE USER 'cho_reader'@'%' IDENTIFIED WITH mysql_native_password BY '${password}'`
  )
  await root.query("GRANT SELECT, INSERT, UPDATE, DELETE ON app.* TO 'cho_reader'@'%'")

  const reader = await mysql.createConnection({
    host: '127.0.0.1', port: db.port, user: 'cho_reader', password, database: 'app',
  })
  let realMissing = null
  try {
    await reader.query(`SELECT 1 FROM ${TABLE} LIMIT 0`)
  } catch (e) {
    realMissing = e
  }
  check(
    `a genuine 1146 for ${TABLE} is classified as unavailable`,
    isNoSuchTableError(realMissing, TABLE) === true,
    realMissing ? `${realMissing.code}/${realMissing.errno}` : 'no error raised'
  )
  check('the same 1146 is not classified as a privilege problem', isCreatePrivilegeDenied(realMissing) === false)

  let realOtherMissing = null
  try {
    await reader.query('SELECT 1 FROM another_missing_table LIMIT 0')
  } catch (e) {
    realOtherMissing = e
  }
  check(
    'a genuine 1146 for a DIFFERENT table is not "overrides unavailable"',
    isNoSuchTableError(realOtherMissing, TABLE) === false,
    realOtherMissing ? realOtherMissing.message.slice(0, 60) : 'no error raised'
  )

  let realDenial = null
  try {
    await reader.query('CREATE TABLE should_fail (id INT)')
  } catch (e) {
    realDenial = e
  }
  check(
    'a genuine CREATE denial from MySQL is classified as unavailable',
    isCreatePrivilegeDenied(realDenial) === true,
    realDenial ? `${realDenial.code}/${realDenial.errno}` : 'no error raised'
  )

  // The same account can still read an existing table - that is the state the
  // verify-first path relies on.
  const [readable] = await reader.query('SELECT COUNT(*) AS c FROM existing')
  check('the same account can read a table it cannot create', Number(readable[0].c) === 0)

  let realConnectionError = null
  try {
    await mysql.createConnection({ host: '127.0.0.1', port: 1, user: 'nobody', password: 'x', connectTimeout: 1500 })
  } catch (e) {
    realConnectionError = e
  }
  check(
    'a genuine connection failure is classified as neither',
    realConnectionError !== null &&
      isCreatePrivilegeDenied(realConnectionError) === false &&
      isNoSuchTableError(realConnectionError, TABLE) === false,
    realConnectionError ? realConnectionError.code : 'no error raised'
  )

  await reader.end()
  await root.end()
}

try {
  await main()
} catch (error) {
  check('test run completed without crashing', false, short(error))
} finally {
  try { if (db) await db.stop() } catch { /* ignore */ }
  try { rmSync(outDir, { recursive: true, force: true }) } catch { /* ignore */ }
  const pass = results.filter((r) => r.ok).length
  const fail = results.length - pass
  console.log(`\nPASS: ${pass}  FAIL: ${fail}`)
  if (fail > 0) {
    for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}`)
  }
  process.exitCode = fail > 0 ? 1 : 0
}
