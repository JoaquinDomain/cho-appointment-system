/* Seed a regular ADMIN user into MySQL (fresh start).
 * Credentials and MySQL coordinates come from environment only — never hardcode.
 *
 * This script only creates/updates role='admin' accounts. The initial
 * superadmin is created exclusively by scripts/provision-superadmin.mjs.
 *
 * Usage (PowerShell):
 *   $env:MYSQL_HOST='127.0.0.1'; $env:MYSQL_DATABASE='bcho_lab_appointment'
 *   $env:MYSQL_USER='cho_app'; $env:MYSQL_PASSWORD='...'
 *   $env:CHO_ADMIN_EMAIL='admin@cho.gov.ph'; $env:CHO_ADMIN_PASSWORD='...'
 *   node scripts/seed-admin.mjs
 *
 * Optional: CHO_ADMIN_FULL_NAME, CHO_ADMIN_USERNAME (3-64 lowercase chars).
 */
import { randomBytes, scryptSync } from 'node:crypto';
import { createPool, loadEnv } from './db-env.mjs';

const env = loadEnv();
const email = (env.CHO_ADMIN_EMAIL || '').trim().toLowerCase();
const password = env.CHO_ADMIN_PASSWORD || '';
const fullName = (env.CHO_ADMIN_FULL_NAME || '').trim().slice(0, 100);
const username = (env.CHO_ADMIN_USERNAME || '').trim().toLowerCase();

if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 12) {
  console.error('Set CHO_ADMIN_EMAIL (valid email) and CHO_ADMIN_PASSWORD (min 12 chars).');
  process.exit(1);
}
if (username && !/^[a-z0-9._-]{3,64}$/.test(username)) {
  console.error('CHO_ADMIN_USERNAME must be 3-64 lowercase letters, digits, dots, underscores or dashes.');
  process.exit(1);
}
if (fullName && /[\u0000-\u001f\u007f]/.test(fullName)) {
  console.error('CHO_ADMIN_FULL_NAME contains control characters.');
  process.exit(1);
}

function hashPassword(pw) {
  const salt = randomBytes(16).toString('base64');
  const hash = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('base64');
  return `scrypt$v=1$n=16384$r=8$p=1$${salt}$${hash}`;
}

const pool = createPool(env);
try {
  const hash = hashPassword(password);
  const [columns] = await pool.query(
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'admin_users'`
  );
  const present = new Set(columns.map((column) => column.name));
  const fields = ['email', 'password_hash'];
  const values = [email, hash];
  const updates = ['password_hash = VALUES(password_hash)'];

  if (present.has('full_name') && fullName) {
    fields.push('full_name');
    values.push(fullName);
    updates.push('full_name = VALUES(full_name)');
  }
  if (present.has('username') && username) {
    fields.push('username');
    values.push(username);
    updates.push('username = VALUES(username)');
  }
  if (present.has('role')) {
    // Insert as a regular admin. Never promote or demote an existing account.
    fields.push('role');
    values.push('admin');
  }
  if (present.has('is_active')) {
    fields.push('is_active');
    values.push(1);
    updates.push('is_active = 1');
  }
  if (present.has('must_change_password')) {
    fields.push('must_change_password');
    values.push(0);
    updates.push('must_change_password = 0');
  }

  await pool.execute(
    `INSERT INTO admin_users (${fields.join(', ')})
     VALUES (${fields.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE ${updates.join(', ')}`,
    values
  );

  // Password changed/seeded — revoke every live session for this admin so a
  // stolen or stale cookie cannot keep working after a credential reset.
  try {
    const [result] = await pool.execute('DELETE FROM admin_sessions WHERE email = ?', [email]);
    console.log(`Existing sessions for this admin revoked (${result.affectedRows}).`);
  } catch {
    console.warn('Warning: could not revoke existing sessions for this admin.');
  }
  console.log(`Admin seeded (role=admin): ${email}`);
} catch (e) {
  console.error('Seed failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await pool.end();
}
