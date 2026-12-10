// Read-only schema verification for the CHO Laboratory Appointment System.
//
//   node scripts/verify-production-schema.mjs
//
// SCOPE - what this script does and does not verify
//   It verifies the objects owned by the three migration deliverables:
//     appointments   8 columns, 3 indexes, 6 check constraints, table engine
//                    and collation
//     blocked_dates  4 columns, the primary key, the longest stored note,
//                    table engine and collation
//   It does NOT audit the rest of the schema. Columns such as patient_name,
//   age or selected_tests, the remaining appointments indexes and the admin_*
//   tables are out of scope and are not reported as pass or fail. A check
//   constraint on `appointments` that is not one of the six migration-owned
//   ones is not judged at all - neither for its shape nor for its enforcement.
//
// READ-ONLY
//   Every statement is a fixed SELECT against information_schema, plus one
//   read-only aggregate on blocked_dates. No DDL, no DML.
//   The JavaScript guard below rejects anything that is not a single SELECT,
//   but it is defence in depth, not the security boundary: run this script with
//   a dedicated read-only database account (SELECT only) so that a future edit
//   cannot write even by mistake. That grant is the real enforcement.
//
// CONFIGURATION - the same variables the application uses
//   MYSQL_HOST  MYSQL_PORT  MYSQL_DATABASE  MYSQL_USER  MYSQL_PASSWORD
//   MYSQL_SSL   MYSQL_SSL_CA  MYSQL_SSL_CERT  MYSQL_SSL_KEY
//   MYSQL_SSL_REJECT_UNAUTHORIZED
//   There is no default host, user, password or database name. The script
//   never prints any of these values, and connection errors are reduced to an
//   error code with the driver text withheld.
//
// EXIT CODES
//   0  every required check passed
//   1  one or more schema checks failed
//   2  configuration or connection failure, or verification aborted
import { readFileSync } from 'node:fs'
import mysql from 'mysql2/promise'

// ---------------------------------------------------------------------------
// Expectations, transcribed from mysql/schema.sql and kept identical to the
// definitions validated by mysql/migrate_appointments_columns.sql and
// mysql/migrate_blocked_dates.sql. If one side changes, change both.
// ---------------------------------------------------------------------------
const ENGINE = 'InnoDB'
const CHARSET = 'utf8mb4'
const COLLATION = 'utf8mb4_0900_ai_ci'

const APPOINTMENT_TABLE = { table: 'appointments', engine: ENGINE, collation: COLLATION }
const BLOCKED_TABLE = { table: 'blocked_dates', engine: ENGINE, collation: COLLATION }

// def: { kind: 'empty' }        -> COLUMN_DEFAULT is the empty string ''
//      { kind: 'value', value }  -> COLUMN_DEFAULT is that exact string
//      { kind: 'none' }          -> COLUMN_DEFAULT is NULL
// COLUMN_DEFAULT is NULL both for "no default clause" and for an explicit
// DEFAULT NULL; MySQL does not expose the difference, so 'none' accepts either.
// The comparison is exact (no case folding) - see defaultMatches().
const APPOINTMENT_COLUMNS = [
  { column: 'last_name', type: 'varchar', length: 50, nullable: 'NO', def: { kind: 'empty' } },
  { column: 'first_name', type: 'varchar', length: 50, nullable: 'NO', def: { kind: 'empty' } },
  { column: 'middle_name', type: 'varchar', length: 50, nullable: 'NO', def: { kind: 'empty' } },
  { column: 'birthdate', type: 'varchar', length: 10, nullable: 'NO', def: { kind: 'empty' } },
  { column: 'contact_number', type: 'varchar', length: 20, nullable: 'NO', def: { kind: 'empty' } },
  { column: 'status', type: 'varchar', length: 16, nullable: 'NO', def: { kind: 'value', value: 'pending' } },
  { column: 'source', type: 'varchar', length: 16, nullable: 'NO', def: { kind: 'value', value: 'online' } },
  { column: 'checked_in_at', type: 'varchar', length: 32, nullable: 'YES', def: { kind: 'none' } },
]

const APPOINTMENT_INDEXES = [
  { index: 'idx_appointments_last_name', column: 'last_name' },
  { index: 'idx_appointments_first_name', column: 'first_name' },
  { index: 'idx_appointments_status', column: 'status' },
]

// Canonical check constraints. `literals` are compared byte for byte and in
// order; `skeletons` are the accepted renderings of the quote-free skeleton
// after normaliseSkeleton().
const APPOINTMENT_CHECKS = [
  {
    column: 'last_name', literals: [],
    skeletons: ['(char_length(last_name)<=50)', 'char_length(last_name)<=50',
      '(CHAR_LENGTH(last_name)<=50)', 'CHAR_LENGTH(last_name)<=50'],
  },
  {
    column: 'first_name', literals: [],
    skeletons: ['(char_length(first_name)<=50)', 'char_length(first_name)<=50',
      '(CHAR_LENGTH(first_name)<=50)', 'CHAR_LENGTH(first_name)<=50'],
  },
  {
    column: 'middle_name', literals: [],
    skeletons: ['(char_length(middle_name)<=50)', 'char_length(middle_name)<=50',
      '(CHAR_LENGTH(middle_name)<=50)', 'CHAR_LENGTH(middle_name)<=50'],
  },
  {
    column: 'contact_number', literals: [],
    skeletons: ['(char_length(contact_number)<=20)', 'char_length(contact_number)<=20',
      '(CHAR_LENGTH(contact_number)<=20)', 'CHAR_LENGTH(contact_number)<=20'],
  },
  {
    column: 'status', literals: ['pending', 'confirmed', 'completed', 'cancelled'],
    skeletons: ['(statusin(?,?,?,?))', 'statusin(?,?,?,?)', '(statusIN(?,?,?,?))', 'statusIN(?,?,?,?)'],
  },
  {
    column: 'source', literals: ['online', 'walkin'],
    skeletons: ['(sourcein(?,?))', 'sourcein(?,?)', '(sourceIN(?,?))', 'sourceIN(?,?)'],
  },
]

const BLOCKED_COLUMNS = [
  { column: 'blocked_date', type: 'varchar', length: 10, nullable: 'NO', def: { kind: 'none' } },
  { column: 'note', type: 'varchar', length: 160, nullable: 'NO', def: { kind: 'empty' } },
  { column: 'created_at', type: 'varchar', length: 32, nullable: 'NO', def: { kind: 'none' } },
  { column: 'created_by', type: 'varchar', length: 254, nullable: 'NO', def: { kind: 'empty' } },
]

const BLOCKED_PRIMARY_KEY = { index: 'PRIMARY', column: 'blocked_date' }
const MAX_NOTE_LENGTH = 160

// ---------------------------------------------------------------------------
// CHECK clause parsing - the same model the migrations use.
//
// parseClause() splits the clause on the quote character into its string
// literals and a skeleton in which every literal has been replaced by '?'.
// The skeleton contains no quote characters by construction, so the formatting
// normalisation below can never reach a literal:
//   `backticks`        identifier quoting
//   _utf8mb4/_utf8mb3  charset introducers on literals
//   ' in (' / ' IN ('  spacing before the IN list
//   ', '               spacing between list items
//   ' <= '             spacing around the comparison operator
// A clause containing an escaped quote ('' inside a literal) is treated as
// unsupported and never matches - fail closed.
// ---------------------------------------------------------------------------
// MySQL stores CHECK_CLAUSE with its string escapes intact: the clause for an
// IN list reads  (`status` in (_utf8mb4\'pending\',...))  - the literal
// delimiter is backslash-quote, not a bare quote. Decode the escapes first
// (this is what information_schema returns on 8.0.43, verified against the
// server), then split on the real quote character. A clause without escapes
// passes through unchanged, so both renderings go through the same code.
// BACKSLASH is built from a char code so this source file contains no escape
// sequences of its own.
const BACKSLASH = String.fromCharCode(92)

function unescapeMysql(text) {
  const simple = {
    '0': String.fromCharCode(0),
    "'": "'",
    '"': '"',
    b: String.fromCharCode(8),
    n: String.fromCharCode(10),
    r: String.fromCharCode(13),
    t: String.fromCharCode(9),
    Z: String.fromCharCode(26),
  }
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch !== BACKSLASH) {
      out += ch
      i += 1
      continue
    }
    const next = text[i + 1]
    if (next === undefined) {
      out += BACKSLASH
      i += 1
      continue
    }
    if (next === BACKSLASH) {
      out += BACKSLASH
      i += 2
      continue
    }
    if (Object.prototype.hasOwnProperty.call(simple, next)) {
      out += simple[next]
      i += 2
      continue
    }
    // Unrecognised escape: MySQL keeps the backslash for % and _, drops it otherwise.
    if (next === '%' || next === '_') {
      out += BACKSLASH + next
      i += 2
      continue
    }
    out += next
    i += 2
  }
  return out
}

function parseClause(clause) {
  const text = unescapeMysql(String(clause ?? ''))
  const literals = []
  let skeleton = ''
  let current = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch !== "'") {
      current += ch
      i += 1
      continue
    }
    // opening quote
    skeleton += current
    current = ''
    let value = ''
    i += 1
    let closed = false
    while (i < text.length) {
      if (text[i] === "'") {
        if (text[i + 1] === "'") return null // escaped quote: unsupported
        closed = true
        i += 1
        break
      }
      value += text[i]
      i += 1
    }
    if (!closed) return null
    literals.push(value)
    skeleton += '?'
  }
  skeleton += current
  return { literals, skeleton }
}

function normaliseSkeleton(skeleton) {
  return String(skeleton)
    .split('`').join('')
    .split('_utf8mb4').join('')
    .split('_utf8mb3').join('')
    .split(' in (').join('in(')
    .split(' IN (').join('IN(')
    .split(', ').join(',')
    .split(' <= ').join('<=')
}

function constraintMatches(spec, parsed) {
  if (!parsed) return false
  if (parsed.literals.length !== spec.literals.length) return false
  for (let i = 0; i < spec.literals.length; i += 1) {
    if (parsed.literals[i] !== spec.literals[i]) return false
  }
  return spec.skeletons.includes(normaliseSkeleton(parsed.skeleton))
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
function readPem(name) {
  const path = process.env[name]
  if (!path) return undefined
  try {
    return readFileSync(path, 'utf8')
  } catch {
    throw new Error(`Cannot read ${name} (a file path). Check the path; its contents are never printed.`)
  }
}

function sslOptions() {
  const ca = readPem('MYSQL_SSL_CA')
  const cert = readPem('MYSQL_SSL_CERT')
  const key = readPem('MYSQL_SSL_KEY')
  const wanted = process.env.MYSQL_SSL === 'true' || Boolean(ca || cert || key)
  if (!wanted) return undefined
  return {
    ...(ca ? { ca } : {}),
    ...(cert ? { cert } : {}),
    ...(key ? { key } : {}),
    rejectUnauthorized: process.env.MYSQL_SSL_REJECT_UNAUTHORIZED !== 'false',
  }
}

function connectionConfig() {
  const host = process.env.MYSQL_HOST
  const database = process.env.MYSQL_DATABASE
  const user = process.env.MYSQL_USER
  const password = process.env.MYSQL_PASSWORD
  const missing = [
    host ? null : 'MYSQL_HOST',
    database ? null : 'MYSQL_DATABASE',
    user ? null : 'MYSQL_USER',
    password === undefined ? 'MYSQL_PASSWORD' : null,
  ].filter(Boolean)
  if (missing.length > 0) {
    throw new Error(`Missing configuration: ${missing.join(', ')}. Only the variable names are shown.`)
  }
  const port = Number(process.env.MYSQL_PORT ?? '3306')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('MYSQL_PORT must be an integer between 1 and 65535.')
  }
  return {
    host,
    port,
    database,
    user,
    password,
    dateStrings: true,
    timezone: 'Z',
    charset: 'UTF8MB4_GENERAL_CI',
    ssl: sslOptions(),
    connectTimeout: 15000,
  }
}

// Connection and query errors are reduced to a code and a fixed sentence. The
// driver message can carry the host, user or database name, so it is withheld.
const SAFE_ERRORS = {
  ECONNREFUSED: 'the server refused the connection (check host and port)',
  ETIMEDOUT: 'the connection timed out (check host, port and network)',
  ENOTFOUND: 'the host name did not resolve',
  ER_ACCESS_DENIED_ERROR: 'the server rejected the credentials, or the account may not connect from this host',
  ER_DBACCESS_DENIED_ERROR: 'the account is not allowed to use this database',
  ER_BAD_DB_ERROR: 'the database does not exist',
  ER_NO_SUCH_TABLE: 'information_schema is not readable by this account',
  ER_TABLEACCESS_DENIED_ERROR: 'the account may not read one of the tables',
  ER_SPECIFIC_ACCESS_DENIED_ERROR: 'the account lacks a required privilege',
  ER_NOT_SUPPORTED_AUTH_MODE: 'the account uses an authentication plugin this client cannot use',
  HANDSHAKE_NO_SSL_SUPPORT: 'the server does not support the requested TLS mode',
}

function describeError(error) {
  const code = error?.code ?? 'UNKNOWN'
  const text = SAFE_ERRORS[code] ?? 'the connection or query failed (driver text withheld)'
  return `${code}: ${text}`
}

// ---------------------------------------------------------------------------
// Read-only statement guard (defence in depth; the account grant is the real
// boundary).
// ---------------------------------------------------------------------------
function assertSelectOnly(sql) {
  const text = String(sql).trim()
  if (!/^select\s/i.test(text)) {
    throw new Error('Refusing to run a statement that is not a single SELECT.')
  }
  if (/;\s*\S/.test(text)) {
    throw new Error('Refusing to run more than one statement.')
  }
  return text
}

async function select(conn, sql, params = []) {
  const [rows] = await conn.query(assertSelectOnly(sql), params)
  return rows
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
const results = []

function record(group, name, ok, expected, actual, detail = '') {
  results.push({ group, name, ok, expected, actual, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${group} :: ${name}`)
  if (!ok) {
    console.log(`        expected : ${expected}`)
    console.log(`        actual   : ${actual}`)
    if (detail) console.log(`        detail   : ${detail}`)
  }
}

function show(value) {
  if (value === null) return 'NULL'
  if (value === undefined) return '(absent)'
  if (typeof value === 'string') return value === '' ? "''" : value
  return String(value)
}

function describeDefault(spec) {
  if (spec.def.kind === 'none') return 'no default (NULL)'
  if (spec.def.kind === 'empty') return "default ''"
  return `default '${spec.def.value}'`
}

function actualDefault(row) {
  const value = row.d === undefined ? null : row.d
  if (value === null) return 'NULL'
  return value === '' ? "''" : `'${value}'`
}

// Exact comparison: no case folding, so 'Pending' never satisfies 'pending'.
function defaultMatches(spec, row) {
  const value = row.d === undefined ? null : row.d
  if (spec.def.kind === 'none') return value === null
  if (spec.def.kind === 'empty') return value === ''
  return value !== null && String(value) === spec.def.value
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------
async function tableRows(conn, tables) {
  const placeholders = tables.map(() => '?').join(', ')
  return select(
    conn,
    `SELECT table_name AS t, engine AS e, table_collation AS c
       FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name IN (${placeholders})`,
    tables
  )
}

async function checkTable(present, spec) {
  const group = `${spec.table} table`
  record(group, `${spec.table} exists`, Boolean(present), 'present',
    present ? 'present' : 'missing',
    present ? '' : 'apply the matching migration for this database')
  if (!present) return
  record(group, 'storage engine', String(present.e) === spec.engine, spec.engine, show(present.e))
  record(group, 'table collation', String(present.c) === spec.collation, spec.collation, show(present.c))
}

// Pure: no connection, no reporting. Returns whether the column satisfies every
// canonical property, which properties differ, and a printable summary. Used by
// checkColumns() and by the tests, so the definition of "passes" lives in one
// place.
function evaluateColumn(spec, row) {
  const checks = {
    type: String(row.t) === spec.type,
    length: Number(row.l) === spec.length,
    nullable: String(row.n) === spec.nullable,
    default: defaultMatches(spec, row),
    charset: String(row.cs) === CHARSET,
    collation: String(row.co) === COLLATION,
    extra: String(row.x ?? '') === '',
    generated: String(row.g ?? '') === '',
  }
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    actual: `${row.t}(${show(row.l)}) ${row.n}, ${actualDefault(row)}, ` +
      `charset=${show(row.cs)}, collation=${show(row.co)}, extra=${show(row.x)}, generated=${show(row.g)}`,
    differences: Object.entries(checks).filter(([, v]) => !v).map(([k]) => `${k} differs`).join('; '),
  }
}

async function checkColumns(conn, table, specs) {
  const group = `${table} columns`
  const rows = await select(
    conn,
    `SELECT column_name AS c, data_type AS t, character_maximum_length AS l,
            is_nullable AS n, column_default AS d, character_set_name AS cs,
            collation_name AS co, extra AS x, generation_expression AS g
       FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  )
  const byName = new Map(rows.map((r) => [r.c, r]))
  // Columns that satisfied their COMPLETE definition. Data checks are gated on
  // this set, never on the presence of the column alone.
  const passed = new Set()

  for (const spec of specs) {
    const row = byName.get(spec.column)
    if (!row) {
      record(group, `${spec.column} exists`, false,
        `${spec.type}(${spec.length}) ${spec.nullable}, ${describeDefault(spec)}`,
        'missing', 'column is not present; apply the matching migration')
      continue
    }
    const result = evaluateColumn(spec, row)
    if (result.ok) passed.add(spec.column)
    record(group, `${spec.column} definition`, result.ok,
      `${spec.type}(${spec.length}) ${spec.nullable}, ${describeDefault(spec)}, ` +
      `charset=${CHARSET}, collation=${COLLATION}, extra='', not generated`,
      result.actual,
      result.ok ? '' : result.differences)
  }
  return { byName, passed }
}

async function indexRows(conn, table) {
  return select(
    conn,
    `SELECT index_name AS i, column_name AS c, seq_in_index AS s, non_unique AS nu,
            sub_part AS sp, index_type AS it, collation AS co, is_visible AS v
       FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  )
}

function indexMatches(row, spec) {
  return String(row.c) === spec.column &&
    Number(row.s) === 1 &&
    Number(row.nu) === (spec.unique ? 0 : 1) &&
    row.sp === null &&
    String(row.it) === 'BTREE' &&
    String(row.co) === 'A' &&
    String(row.v) === 'YES'
}

function describeIndexRow(row) {
  return `${row.c} pos=${row.s} non_unique=${row.nu} prefix=${show(row.sp)} ` +
    `type=${show(row.it)} direction=${show(row.co)} visible=${show(row.v)}`
}

async function checkIndexes(conn, table, specs) {
  const group = `${table} indexes`
  const rows = await indexRows(conn, table)
  for (const spec of specs) {
    const entries = rows.filter((r) => r.i === spec.index)
    // entries.length === 1 also rejects an index with extra columns: a
    // composite index has one statistics row per column.
    const ok = entries.length === 1 && indexMatches(entries[0], spec)
    const actual = entries.length === 0
      ? 'missing'
      : `${entries.length} statistics row(s): ${entries.map(describeIndexRow).join(' | ')}`
    record(group, `${spec.index} (${spec.column})`, ok,
      `exactly one statistics row: ${spec.column} position 1, ` +
      `${spec.unique ? 'unique' : 'non-unique'}, no prefix, BTREE, ascending, visible`,
      actual,
      ok ? '' : 'a composite, prefixed, unique, descending or invisible index does not satisfy this')
  }
}

async function checkPrimaryKey(conn, table, spec) {
  const group = `${table} primary key`
  const rows = await indexRows(conn, table)
  const entries = rows.filter((r) => r.i === spec.index)
  const ok = entries.length === 1 && indexMatches(entries[0], { column: spec.column, unique: true })
  const actual = entries.length === 0
    ? 'missing'
    : `${entries.length} statistics row(s): ${entries.map(describeIndexRow).join(' | ')}`
  record(group, `${spec.index} (${spec.column}) alone`, ok,
    `exactly one statistics row: ${spec.column} position 1, unique, no prefix, BTREE, ascending, visible`,
    actual,
    ok ? '' : 'a composite primary key or an extra primary-key column does not satisfy this')
}

async function checkConstraints(conn, table, specs) {
  const group = `${table} check constraints`
  const rows = await select(
    conn,
    `SELECT cc.constraint_name AS name, cc.check_clause AS clause, tc.enforced AS enforced
       FROM information_schema.check_constraints cc
       JOIN information_schema.table_constraints tc
         ON tc.constraint_schema = cc.constraint_schema
        AND tc.constraint_name = cc.constraint_name
       WHERE tc.constraint_schema = DATABASE()
         AND tc.table_name = ?
         AND tc.constraint_type = 'CHECK'`,
    [table]
  )
  const parsed = rows.map((r) => ({
    name: r.name,
    raw: String(r.clause ?? ''),
    enforced: String(r.enforced) === 'YES',
    parsed: parseClause(r.clause),
  }))

  for (const spec of specs) {
    const matches = parsed.filter((r) => constraintMatches(spec, r.parsed))
    const enforced = matches.filter((r) => r.enforced)
    const ok = matches.length === 1 && enforced.length === 1
    const literalText = spec.literals.length === 0
      ? 'no string literals'
      : `literals ${spec.literals.map((v) => `'${v}'`).join(', ')} in order`
    const actual = parsed.length === 0
      ? 'no check constraints on this table'
      : parsed.map((r) => `${r.name}${r.enforced ? '' : ' [NOT ENFORCED]'}: ${r.raw}`).join(' | ')
    record(group, `constraint on ${spec.column}`, ok,
      `exactly one ENFORCED constraint with ${literalText} and skeleton ${spec.skeletons[0]}`,
      actual,
      ok ? '' : matches.length === 0
        ? 'no constraint matches (missing, altered, extra condition, different literal or different literal case)'
        : matches.length > 1
          ? 'more than one constraint matches'
          : 'the matching constraint is NOT ENFORCED')
  }
}

async function checkNoteLength(conn) {
  const group = 'blocked_dates data'
  const rows = await select(
    conn,
    'SELECT IFNULL(MAX(CHAR_LENGTH(note)), 0) AS longest FROM blocked_dates'
  )
  const longest = Number(rows[0]?.longest ?? 0)
  record(group, 'longest stored note fits the 160 character column', longest <= MAX_NOTE_LENGTH,
    `<= ${MAX_NOTE_LENGTH}`, String(longest),
    longest <= MAX_NOTE_LENGTH ? '' : 'a wider column is in use; do not shrink it - inspect the data first')
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  let config
  try {
    config = connectionConfig()
  } catch (error) {
    console.error(`Configuration problem: ${error.message}`)
    return 2
  }

  let connection
  try {
    connection = await mysql.createConnection(config)
  } catch (error) {
    console.error(`Cannot connect: ${describeError(error)}`)
    return 2
  }

  try {
    const tables = await tableRows(connection, [APPOINTMENT_TABLE.table, BLOCKED_TABLE.table])
    const byName = new Map(tables.map((r) => [r.t, r]))
    const appointments = byName.get(APPOINTMENT_TABLE.table)
    const blocked = byName.get(BLOCKED_TABLE.table)

    await checkTable(appointments, APPOINTMENT_TABLE)
    await checkTable(blocked, BLOCKED_TABLE)

    if (appointments) {
      await checkColumns(connection, APPOINTMENT_TABLE.table, APPOINTMENT_COLUMNS)
      await checkIndexes(connection, APPOINTMENT_TABLE.table, APPOINTMENT_INDEXES)
      await checkConstraints(connection, APPOINTMENT_TABLE.table, APPOINTMENT_CHECKS)
    }
    if (blocked) {
      const blockedColumns = await checkColumns(connection, BLOCKED_TABLE.table, BLOCKED_COLUMNS)
      await checkPrimaryKey(connection, BLOCKED_TABLE.table, BLOCKED_PRIMARY_KEY)
      // Read the data only when `note` passed its COMPLETE definition check -
      // type, length, nullability, default, charset, collation, EXTRA and
      // generation. A column that merely exists, or that matches only one of
      // those properties, is already reported above and is not queried here, so
      // the run reports every other result instead of aborting on an error the
      // column check already described.
      if (blockedColumns.passed.has('note')) {
        await checkNoteLength(connection)
      }
    }
  } catch (error) {
    // A query failure is a verification failure, never a pass.
    console.error(`Verification aborted: ${describeError(error)}`)
    return 2
  } finally {
    await connection.end().catch(() => {})
  }

  const pass = results.filter((r) => r.ok).length
  const fail = results.length - pass
  console.log('\nScope: migration-owned objects only (appointments columns, indexes and check ' +
    'constraints; blocked_dates columns, primary key and note length; table engine and collation).')
  console.log(`PASS: ${pass}  FAIL: ${fail}`)

  if (fail > 0) {
    console.log('\nFailed checks:')
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`  - ${r.group} :: ${r.name}`)
      console.log(`      expected ${r.expected}`)
      console.log(`      actual   ${r.actual}`)
    }
    return 1
  }
  return 0
}

let code = 2
try {
  code = await main()
} catch (error) {
  console.error(`Verification aborted: ${describeError(error)}`)
  code = 2
}
process.exitCode = code
