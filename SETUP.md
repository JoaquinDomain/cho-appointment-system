# CHO Laboratory Appointment System - Setup Guide (MySQL 8.0)

The app runs as a Node.js service and talks to MySQL 8.0 (database name
`bcho_lab_appointment`) over a normal TCP connection from the server only.
Admin auth is password + opaque sessions stored in MySQL (scrypt hashes,
httpOnly cookies) — no external auth service.

## 1. Create the database and apply the schema

```bash
mysql -u root -p -e "CREATE DATABASE bcho_lab_appointment
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
mysql -u root -p bcho_lab_appointment < ./mysql/schema.sql
```

This creates `appointments`, `admin_users`, `admin_sessions`, and
`admin_audit_log` (empty — fresh start; see `mysql/schema.sql` for constraints,
CHECK rules and indexes). `blocked_dates` (days closed by an admin) is in the
same file and the app also creates it on first use. `test_capacities`
(admin-managed daily online and walk-in capacity per test) is seeded once with
the previous hardcoded limits.

For an existing database, apply the additive migrations:

```bash
mysql -u root -p bcho_lab_appointment < ./mysql/migrate_test_capacities.sql
mysql -u root -p bcho_lab_appointment < ./mysql/migrate_admin_management.sql
```

The admin-management migration only adds columns, indexes and the audit table.
It does **not** change any existing account's role: accounts stay `admin` until
a superadmin is deliberately provisioned (step 3).

Create an application user (do not run the app as `root`):

```sql
CREATE USER 'cho_app'@'10.%' IDENTIFIED BY 'a-strong-password';
-- ALTER/CREATE are only for the app's self-healing migrations
-- (new column on an old database, and the blocked_dates table)
GRANT SELECT, INSERT, UPDATE, DELETE, ALTER, CREATE
  ON bcho_lab_appointment.* TO 'cho_app'@'10.%';
FLUSH PRIVILEGES;
```

## 2. Connection variables

Set these server-only variables (`.env.local` locally, the service
environment in production) — copy from `.env.example`:

```env
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_DATABASE=bcho_lab_appointment
MYSQL_USER=cho_app
MYSQL_PASSWORD=...

# Optional
# MYSQL_CONNECTION_LIMIT=10
# MYSQL_SSL=true
# MYSQL_SSL_CA=/absolute/path/to/ca.pem
# MYSQL_SSL_CERT=/absolute/path/to/client-cert.pem
# MYSQL_SSL_KEY=/absolute/path/to/client-key.pem
# MYSQL_SSL_REJECT_UNAUTHORIZED=true
```

Admin-mode redirect (local development only — `next dev`):

```env
# NEXT_PUBLIC_APP_MODE=admin            # dev only; `next build` fails if set (guard)
# NEXT_PUBLIC_PATIENT_SITE_URL=https://your-patient-site.example.com
```

## 3. Provision the first superadmin

The first `superadmin` must be created on the server with the provisioning
script. The app and the admin UI cannot create or promote a superadmin.

```powershell
$env:MYSQL_HOST='127.0.0.1'
$env:MYSQL_PORT='3306'
$env:MYSQL_DATABASE='bcho_lab_appointment'
$env:MYSQL_USER='cho_app'
$env:MYSQL_PASSWORD='...'
$env:CHO_SUPERADMIN_EMAIL='admin@cho.gov.ph'
$env:CHO_SUPERADMIN_PASSWORD='a-strong-password-min-12-chars'
$env:CHO_SUPERADMIN_FULL_NAME='CHO Super Admin'
$env:CHO_SUPERADMIN_USERNAME='cho.superadmin'
node scripts/provision-superadmin.mjs
```

The script refuses to create a second superadmin, to promote an existing
account, or to reset an existing superadmin's password unless the matching
explicit flag is set for that one run:

- `CHO_SUPERADMIN_PROMOTE_EXISTING=true` — promote the specified existing
  account to `superadmin` (for an installation that already has an admin).
- `CHO_SUPERADMIN_ALLOW_ADDITIONAL=true` — create another superadmin.
- `CHO_SUPERADMIN_RESET_PASSWORD=true` — rotate the specified superadmin's
  password and revoke its sessions.

It never prints the password or hash, writes an audit row, and is safe to re-run
(idempotent when nothing changes). Use the approved secret-entry method; do not
put the password in shell history.

Log in at `/admin` as the superadmin and use **Admins** to create staff
accounts. Accounts created there are always `admin`, use the password entered
by the superadmin, and do not require a forced password change. Password resets
generate a one-time temporary password that must be changed at next login.

`node scripts/seed-admin.mjs` is optional and creates a regular `admin` only
(`CHO_ADMIN_EMAIL`, `CHO_ADMIN_PASSWORD`, optional `CHO_ADMIN_FULL_NAME` and
`CHO_ADMIN_USERNAME`). It never creates or promotes a superadmin. Re-running it
for the same email resets that admin's password, reactivates it, clears any
forced password change, and revokes its sessions; it does not change the role.

## 4. Run & verify

```bash
npm run dev      # http://localhost:3000
npm run build    # must pass before pushing
```

Checks:

```bash
node scripts/check-database.mjs      # connectivity + schema/seed sanity
node security-tests/mysql-e2e.mjs    # boots a throwaway MySQL 8.0 and runs
                                     # the full booking/admin/auth suite
```

Log in at `/admin` with the provisioned superadmin credentials.

## 5. Backups

The database holds patient data — take regular backups:

```bash
mysqldump -u cho_app -p --single-transaction --routines \
  bcho_lab_appointment > backups/bcho_lab_appointment-$(date +%F).sql
```

- `backups/` is gitignored (exports contain PHI — never commit them).
- Schedule it (weekly is a reasonable start) and copy exports to secure
  off-machine storage. Restore practice: load a dump into a *scratch*
  database first, never over production.
- Additive column/table changes are applied automatically by the app on first
  use (for example admin roles in `src/lib/auth/admin-accounts.ts` and
  capacities in `src/lib/test-capacities.ts`); `mysql/schema.sql` already
  contains every column for a fresh database. The standalone migration files
  under `mysql/` are for DBAs who prefer to apply changes during a window.

## Security notes

- The browser never talks to MySQL: booking goes through validated,
  rate-limited `POST /api/appointments` (server-generated UUID, daily
  per-test quota enforcement, admin-blocked dates, Turnstile — fails closed in
  production if `TURNSTILE_SECRET_KEY` is missing); admin reads/deletes go through
  session-gated `/api/appointments*` (opaque sessions with sliding
  refresh and a 30-day absolute cap, generic login errors + per-account
  lockout to block enumeration/brute force).
- `src/proxy.ts` is a second authorization layer: every `/api` path is
  denied unless explicitly public (login/logout/quotas/booking POST).
  Route handlers still run their own `requireAdmin` — keep both.
- QR codes encode the appointment UUID; scanning calls
  `POST /api/appointments/[id]/check-in`, which requires an admin
  session and enforces status, date and one-time use (`checked_in_at`).
- Bind MySQL to localhost / a private network and restrict the app user
  to the four DML statements above. Never commit `.env.local`; rotate
  the MySQL password if ever exposed. Git history in this repo once
  contained unrelated secrets (old Supabase key, a GitHub PAT) — they
  must be treated as leaked and rotated if that history was pushed.
