/* Securely provision the initial SUPER ADMIN account.
 *
 * This is the ONLY supported way to create a superadmin. The ordinary admin
 * UI/API can only create role='admin' accounts. Nothing is exposed over HTTP.
 *
 * Concurrency: every run takes a MySQL connection-scoped advisory lock
 * (GET_LOCK) before reading or changing accounts. The decision, writes and
 * audit insert all run in one transaction on that same connection. A second
 * process waits for the lock and then re-checks the database, so two initial
 * provisioning processes cannot both create a superadmin.
 *
 * Required environment:
 *   MYSQL_HOST, MYSQL_PORT, MYSQL_DATABASE, MYSQL_USER, MYSQL_PASSWORD
 *   CHO_SUPERADMIN_EMAIL       valid email (login identifier)
 *   CHO_SUPERADMIN_PASSWORD    at least 12 characters
 *
 * Optional environment:
 *   CHO_SUPERADMIN_FULL_NAME   display name
 *   CHO_SUPERADMIN_USERNAME    lowercase login alias (3-64 chars)
 *   CHO_SUPERADMIN_LOCK_TIMEOUT_SEC  advisory lock timeout, 1-300 (default 15)
 *
 * Explicit safety flags (all default to false):
 *   CHO_SUPERADMIN_PROMOTE_EXISTING=true
 *       Allow an existing role='admin' account with this email to be promoted.
 *       Without this flag the script refuses to change an existing admin's role.
 *
 *   CHO_SUPERADMIN_REACTIVATE=true
 *       Required IN ADDITION to PROMOTE_EXISTING when the existing account has
 *       is_active=0. Promoting a deactivated account turns access back on, so it
 *       must be authorized explicitly; without this flag the script refuses and
 *       changes nothing.
 *   CHO_SUPERADMIN_ALLOW_ADDITIONAL=true
 *       Allow creating another superadmin, or promoting an existing admin to
 *       superadmin, when a superadmin already exists.
 *   CHO_SUPERADMIN_RESET_PASSWORD=true
 *       Rotate the password of an existing superadmin (and revoke sessions).
 *
 * The script is idempotent: running it again for an existing superadmin makes
 * no changes unless CHO_SUPERADMIN_RESET_PASSWORD=true. It never prints the
 * password or the password hash.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { createPool, loadEnv } from './db-env.mjs';

const PREFIX = 'scrypt$v=1$n=16384$r=8$p=1$';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-z0-9._-]{3,64}$/;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;
const LOCK_NAME = 'cho_admin_superadmin_provision';
const DEFAULT_LOCK_TIMEOUT_SEC = 15;
const MAX_LOCK_TIMEOUT_SEC = 300;

function hashPassword(password) {
  const salt = randomBytes(16).toString('base64');
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('base64');
  return `${PREFIX}${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  try {
    if (!stored.startsWith(PREFIX)) return false;
    const parts = stored.split('$');
    const salt = parts[5];
    const expected = parts[6];
    if (!salt || !expected) return false;
    const actual = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const expectedBuf = Buffer.from(expected, 'base64');
    return actual.length === expectedBuf.length && timingSafeEqual(actual, expectedBuf);
  } catch {
    return false;
  }
}

function flag(env, name) {
  return String(env[name] || '').toLowerCase() === 'true';
}

function intEnv(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function fail(message) {
  console.error(`Provisioning refused: ${message}`);
  process.exitCode = 1;
}

function isDuplicateEntry(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ER_DUP_ENTRY'
  );
}

function safeError(error) {
  if (isDuplicateEntry(error)) return 'That email or username already exists.';
  return error instanceof Error ? error.message : String(error);
}

const env = loadEnv();
const email = String(env.CHO_SUPERADMIN_EMAIL || '').trim().toLowerCase();
const password = String(env.CHO_SUPERADMIN_PASSWORD || '');
const fullName = String(env.CHO_SUPERADMIN_FULL_NAME || '').trim().slice(0, 100);
const username = String(env.CHO_SUPERADMIN_USERNAME || '').trim().toLowerCase();

if (!EMAIL_RE.test(email) || email.length > 254) {
  fail('CHO_SUPERADMIN_EMAIL must be a valid email address.');
  process.exit(1);
}
if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
  fail(`CHO_SUPERADMIN_PASSWORD must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters.`);
  process.exit(1);
}
if (username && !USERNAME_RE.test(username)) {
  fail('CHO_SUPERADMIN_USERNAME must be 3-64 lowercase letters, digits, dots, underscores or dashes.');
  process.exit(1);
}
if (fullName && /[\u0000-\u001f\u007f]/.test(fullName)) {
  fail('CHO_SUPERADMIN_FULL_NAME contains control characters.');
  process.exit(1);
}

const promoteExisting = flag(env, 'CHO_SUPERADMIN_PROMOTE_EXISTING');
const allowAdditional = flag(env, 'CHO_SUPERADMIN_ALLOW_ADDITIONAL');
const resetPassword = flag(env, 'CHO_SUPERADMIN_RESET_PASSWORD')
const reactivate = flag(env, 'CHO_SUPERADMIN_REACTIVATE');

let lockTimeoutSec;
try {
  lockTimeoutSec = intEnv(env, 'CHO_SUPERADMIN_LOCK_TIMEOUT_SEC', DEFAULT_LOCK_TIMEOUT_SEC, 1, MAX_LOCK_TIMEOUT_SEC);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const pool = createPool(env);

async function requireColumns(conn, table, columns) {
  const [rows] = await conn.execute(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [table]
  );
  const present = new Set(rows.map((row) => row.name));
  const missing = columns.filter((column) => !present.has(column));
  if (missing.length > 0) {
    throw new Error(
      `${table} is missing ${missing.join(', ')}; apply mysql/migrate_admin_management.sql first.`
    );
  }
}

async function requireSchema(conn) {
  await requireColumns(conn, 'admin_users', [
    'email',
    'password_hash',
    'full_name',
    'username',
    'role',
    'is_active',
    'must_change_password',
    'last_login_at',
  ]);
  await requireColumns(conn, 'admin_audit_log', [
    'id',
    'actor_email',
    'action',
    'target_email',
    'details',
    'ip_address',
    'created_at',
  ]);
}

async function audit(conn, action, target, details) {
  // No try/catch: if this insert fails, the caller rolls back the account
  // change. A provisioning result must never be reported without its audit row.
  await conn.execute(
    `INSERT INTO admin_audit_log
       (actor_email, action, target_email, details, ip_address, created_at)
     VALUES (?, ?, ?, ?, '', ?)`,
    ['provisioning-script', action, target, details, new Date().toISOString()]
  );
}

async function verify(conn, expectedEmail, expectedPassword) {
  const [rows] = await conn.execute(
    `SELECT email, role, is_active, password_hash FROM admin_users WHERE email = ?`,
    [expectedEmail]
  );
  const row = rows[0];
  const ok =
    row &&
    row.role === 'superadmin' &&
    Number(row.is_active) === 1 &&
    verifyPassword(expectedPassword, row.password_hash);
  if (!ok) {
    throw new Error('Verification failed: the superadmin row was not created correctly.');
  }
}

async function usernameConflict(conn, candidate, exceptEmail) {
  if (!candidate) return false;
  const [rows] = await conn.execute(
    'SELECT email FROM admin_users WHERE username = ? AND email <> ? LIMIT 1',
    [candidate, exceptEmail]
  );
  return rows.length > 0;
}

async function provision(conn) {
  const [superadmins] = await conn.execute(
    "SELECT email FROM admin_users WHERE role = 'superadmin' ORDER BY email FOR UPDATE"
  );

  const [targetRows] = await conn.execute(
    'SELECT email, role, is_active, password_hash FROM admin_users WHERE email = ? FOR UPDATE',
    [email]
  );
  const target = targetRows[0] || null;

  if (target && target.role === 'superadmin') {
    if (Number(target.is_active) !== 1 && !reactivate) {
      throw new Error(
        `Superadmin ${email} is deactivated (is_active=0). Refusing to reactivate it ` +
          'automatically. Set CHO_SUPERADMIN_REACTIVATE=true to authorize rotating the ' +
          'password and reactivating this account.'
      )
    }
    if (!resetPassword) {
      return {
        message:
          `Superadmin already provisioned: ${email}. No changes made.\n` +
          'Set CHO_SUPERADMIN_RESET_PASSWORD=true to rotate this account password.',
      };
    }
    if (await usernameConflict(conn, username, email)) {
      throw new Error('CHO_SUPERADMIN_USERNAME is already used by another admin.');
    }
    const updates = [
      'password_hash = ?',
      'is_active = 1',
      'must_change_password = 0',
    ];
    const values = [hashPassword(password)];
    if (fullName) {
      updates.push('full_name = ?');
      values.push(fullName);
    }
    if (username) {
      updates.push('username = ?');
      values.push(username);
    }
    values.push(email);
    await conn.execute(
      `UPDATE admin_users SET ${updates.join(', ')} WHERE email = ?`,
      values
    );
    await conn.execute('DELETE FROM admin_sessions WHERE email = ?', [email]);
    await audit(conn, 'superadmin.password_rotated', email, 'password rotated by provisioning script');
    await verify(conn, email, password);
    return {
      message: `Superadmin password rotated: ${email}. Existing sessions were revoked.`,
    };
  }

  if (target) {
    if (!promoteExisting) {
      throw new Error(
        `An admin with email ${email} already exists with role '${target.role}'. ` +
          'Refusing to change an existing role automatically. ' +
          'Set CHO_SUPERADMIN_PROMOTE_EXISTING=true to authorize promotion.'
      );
    }
    if (Number(target.is_active) !== 1 && !reactivate) {
      throw new Error(
        `Admin ${email} is deactivated (is_active=0). Refusing to reactivate it ` +
          'automatically. Set CHO_SUPERADMIN_REACTIVATE=true to authorize promoting and ' +
          'reactivating this account.'
      )
    }
    if (superadmins.length > 0 && !allowAdditional) {
      throw new Error(
        `A superadmin already exists (${superadmins.map((row) => row.email).join(', ')}). ` +
          'Refusing to promote another account. ' +
          'Set CHO_SUPERADMIN_ALLOW_ADDITIONAL=true to authorize an additional superadmin.'
      );
    }
    if (await usernameConflict(conn, username, email)) {
      throw new Error('CHO_SUPERADMIN_USERNAME is already used by another admin.');
    }
    // The operator knows the password used here, so the promoted account must
    // choose its own at the next login.
    const updates = [
      "role = 'superadmin'",
      'password_hash = ?',
      'is_active = 1',
      'must_change_password = 1',
    ];
    const values = [hashPassword(password)];
    if (fullName) {
      updates.push('full_name = ?');
      values.push(fullName);
    }
    if (username) {
      updates.push('username = ?');
      values.push(username);
    }
    values.push(email);
    await conn.execute(
      `UPDATE admin_users SET ${updates.join(', ')} WHERE email = ?`,
      values
    );
    const [sessionRows] = await conn.execute(
      'SELECT COUNT(*) AS c FROM admin_sessions WHERE email = ?',
      [email]
    );
    const sessionsRevoked = Number(sessionRows[0]?.c || 0);
    await conn.execute('DELETE FROM admin_sessions WHERE email = ?', [email]);
    // Audit the pre-operation state and exactly what changed. Kept under the
    // 500 character column limit and stable for log parsing.
    await audit(
      conn,
      'superadmin.promoted',
      email,
      [
        `previous_role=${String(target.role)}`,
        `previous_active=${Number(target.is_active) === 1 ? 1 : 0}`,
        'password_replaced=true',
        'must_change_password_required=true',
        `sessions_revoked=${sessionsRevoked}`,
        `reactivate_authorized=${reactivate ? 'true' : 'false'}`,
      ].join(' ')
    );
    await verify(conn, email, password);
    return {
      message:
        `Existing admin promoted to superadmin: ${email}. Existing sessions were revoked; ` +
        'the account must change its password at the next login.',
    };
  }

  if (superadmins.length > 0 && !allowAdditional) {
    throw new Error(
      `A superadmin already exists (${superadmins.map((row) => row.email).join(', ')}). ` +
        'Refusing to create another initial account. ' +
        'Set CHO_SUPERADMIN_ALLOW_ADDITIONAL=true to authorize an additional superadmin.'
    );
  }
  if (await usernameConflict(conn, username, email)) {
    throw new Error('CHO_SUPERADMIN_USERNAME is already used by another admin.');
  }

  await conn.execute(
    `INSERT INTO admin_users
       (email, password_hash, full_name, username, role, is_active, must_change_password)
     VALUES (?, ?, ?, ?, 'superadmin', 1, 0)`,
    [email, hashPassword(password), fullName, username || null]
  );
  await audit(conn, 'superadmin.provisioned', email, 'initial superadmin created by provisioning script');
  await verify(conn, email, password);
  return { message: `Initial superadmin provisioned: ${email}` };
}

async function main() {
  let conn = null;
  let lockAcquired = false;
  try {
    conn = await pool.getConnection();

    const [lockRows] = await conn.execute('SELECT GET_LOCK(?, ?) AS acquired', [
      LOCK_NAME,
      lockTimeoutSec,
    ]);
    if (Number(lockRows[0]?.acquired) !== 1) {
      throw new Error(
        `Could not acquire the provisioning lock within ${lockTimeoutSec} second(s). ` +
          'Another provisioning process may still be running; retry later.'
      );
    }
    lockAcquired = true;

    await requireSchema(conn);
    await conn.beginTransaction();
    try {
      const result = await provision(conn);
      await conn.commit();
      console.log(result.message);
    } catch (error) {
      await conn.rollback().catch(() => {});
      throw error;
    }
  } catch (error) {
    console.error('Provisioning failed:', safeError(error));
    process.exitCode = 1;
  } finally {
    if (conn) {
      if (lockAcquired) {
        try {
          await conn.execute('SELECT RELEASE_LOCK(?)', [LOCK_NAME]);
        } catch {
          // The connection is being returned to the pool; releasing is best-effort.
        }
      }
      conn.release();
    }
    await pool.end();
  }
}

await main();
