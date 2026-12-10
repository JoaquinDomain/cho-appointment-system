-- CHO Laboratory Appointment System — MySQL 8.0 schema
-- Converted from d1/schema.sql (Cloudflare D1 / SQLite).
-- Apply with: mysql -h <host> -P <port> -u <user> -p <database> < ./mysql/schema.sql
-- Fresh start: appointments/admin tables are created empty; admins are seeded
-- via scripts/seed-admin.mjs. test_capacities is seeded with the previous
-- hardcoded online limits so availability does not change on deploy.
--
-- Conversion notes (SQLite -> MySQL):
--   * Indexes are declared inline in CREATE TABLE so the file stays idempotent.
--     MySQL has no "CREATE INDEX IF NOT EXISTS", so separate CREATE INDEX
--     statements would fail on re-run.
--   * Dates/timestamps that the app reads back stay as strings (VARCHAR) in the
--     exact ISO-8601 UTC format produced by new Date().toISOString()
--     (created_at, checked_in_at, appointment_date, birthdate). MySQL DATE /
--     DATETIME columns would come back as Date objects and change the JSON the
--     API returns, plus shift with the server timezone.
--   * SQLite's DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) cannot be
--     reproduced on a MySQL string column. Every appointments INSERT in the app
--     supplies created_at explicitly, so no default is needed there.
--   * CHECK constraints are enforced from MySQL 8.0.16 on. length() in SQLite
--     counts characters -> CHAR_LENGTH() in MySQL. VARCHAR(n) already caps
--     the maximum, the checks keep the minimum lengths.
--   * The d1/migrate_*.sql files are not needed: this schema already contains
--     every column those migrations add.
--   * Requires InnoDB (FK + ON DELETE CASCADE) and utf8mb4. Collation
--     utf8mb4_0900_ai_ci is the MySQL 8.0 default; use utf8mb4_unicode_ci on
--     older servers.

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS appointments (
  id CHAR(36) NOT NULL,                       -- UUID from randomUUID()
  patient_name VARCHAR(100) NOT NULL CHECK (CHAR_LENGTH(patient_name) BETWEEN 2 AND 100),
  last_name VARCHAR(50) NOT NULL DEFAULT '' CHECK (CHAR_LENGTH(last_name) <= 50),
  first_name VARCHAR(50) NOT NULL DEFAULT '' CHECK (CHAR_LENGTH(first_name) <= 50),
  middle_name VARCHAR(50) NOT NULL DEFAULT '' CHECK (CHAR_LENGTH(middle_name) <= 50),
  birthdate VARCHAR(10) NOT NULL DEFAULT '',  -- YYYY-MM-DD
  age SMALLINT NOT NULL CHECK (age BETWEEN 1 AND 120),
  contact_number VARCHAR(20) NOT NULL DEFAULT '' CHECK (CHAR_LENGTH(contact_number) <= 20),
  consultation_facility VARCHAR(120) NOT NULL CHECK (CHAR_LENGTH(consultation_facility) BETWEEN 2 AND 120),
  yakap_registered TINYINT(1) NOT NULL DEFAULT 0 CHECK (yakap_registered IN (0, 1)),
  yakap_facility VARCHAR(120) NULL DEFAULT NULL,
  selected_tests TEXT NOT NULL,               -- JSON array of test labels
  appointment_date VARCHAR(10) NOT NULL,      -- YYYY-MM-DD
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','completed','cancelled')),
  source VARCHAR(16) NOT NULL DEFAULT 'online' CHECK (source IN ('online','walkin')),
  checked_in_at VARCHAR(32) NULL DEFAULT NULL, -- ISO timestamp of first successful QR check-in scan (one-time use)
  created_at VARCHAR(32) NOT NULL,            -- ISO-8601 UTC, always set by the app
  PRIMARY KEY (id),
  KEY idx_appointments_patient_name (patient_name),
  KEY idx_appointments_last_name (last_name),
  KEY idx_appointments_first_name (first_name),
  KEY idx_appointments_consultation_facility (consultation_facility),
  KEY idx_appointments_appointment_date (appointment_date),
  KEY idx_appointments_status (status),
  KEY idx_appointments_created_at (created_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Admin credentials (passwords stored as scrypt hashes, never plaintext).
-- full_name/username/role/is_active/must_change_password/last_login_at were
-- added with the superadmin admin-management feature. Existing installations
-- should apply mysql/migrate_admin_management.sql instead of re-running this
-- whole file. New accounts are created as role 'admin'; the initial
-- 'superadmin' is created only by scripts/provision-superadmin.mjs.
-- last_login_at is ISO-8601 UTC written by the app. created_at uses a
-- DATETIME default; the app formats it for display.
CREATE TABLE IF NOT EXISTS admin_users (
  email VARCHAR(254) NOT NULL,                -- lowercase, max length enforced by the app
  password_hash VARCHAR(255) NOT NULL,
  full_name VARCHAR(100) NOT NULL DEFAULT '', -- display name; falls back to email
  username VARCHAR(64) NULL DEFAULT NULL,     -- lowercase login alias, unique when set
  role VARCHAR(16) NOT NULL DEFAULT 'admin'
    CONSTRAINT chk_admin_users_role CHECK (role IN ('admin', 'superadmin')),
  is_active TINYINT(1) NOT NULL DEFAULT 1
    CONSTRAINT chk_admin_users_is_active CHECK (is_active IN (0, 1)),
  must_change_password TINYINT(1) NOT NULL DEFAULT 0
    CONSTRAINT chk_admin_users_must_change_password CHECK (must_change_password IN (0, 1)),
  last_login_at VARCHAR(32) NULL DEFAULT NULL, -- ISO-8601 UTC
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (email),
  UNIQUE KEY uq_admin_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Audit trail for superadmin account management. No foreign keys so the log
-- can keep the actor/target email even if an account is removed manually.
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  actor_email VARCHAR(254) NOT NULL,
  action VARCHAR(32) NOT NULL,
  target_email VARCHAR(254) NOT NULL DEFAULT '',
  details VARCHAR(500) NOT NULL DEFAULT '',
  ip_address VARCHAR(45) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,             -- ISO-8601 UTC, set by the app
  PRIMARY KEY (id),
  KEY idx_admin_audit_created (created_at),
  KEY idx_admin_audit_target (target_email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Opaque session tokens (only SHA-256 hashes stored; raw token lives in the httpOnly cookie).
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash CHAR(64) NOT NULL,               -- SHA-256 hex
  email VARCHAR(254) NOT NULL,
  expires_at BIGINT NOT NULL,                 -- unix seconds
  created_at BIGINT NOT NULL,                 -- unix seconds
  PRIMARY KEY (token_hash),
  KEY idx_admin_sessions_email (email),
  KEY idx_admin_sessions_expires (expires_at),
  CONSTRAINT fk_admin_sessions_email FOREIGN KEY (email)
    REFERENCES admin_users (email) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Dates the lab refuses for new bookings, managed from the admin dashboard.
-- Weekends and PH holidays are NOT stored here: those are static rules in
-- src/lib/dates/holidays.ts. Existing appointments on a blocked date are
-- never touched — the block only stops new online bookings and walk-ins.
-- The app creates this table on first use (src/lib/blocked-dates.ts), so
-- re-running schema.sql is only needed for a fresh database.
CREATE TABLE IF NOT EXISTS blocked_dates (
  blocked_date VARCHAR(10) NOT NULL,           -- YYYY-MM-DD, same format as appointment_date
  note VARCHAR(160) NOT NULL DEFAULT '',       -- optional reason shown to patients
  created_at VARCHAR(32) NOT NULL,             -- ISO-8601 UTC, set by the app
  created_by VARCHAR(254) NOT NULL DEFAULT '', -- admin who blocked it (audit)
  PRIMARY KEY (blocked_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Admin-managed daily online and walk-in capacity, one row per laboratory
-- test label. The label matches TEST_CONFIG in src/lib/types.ts. Online
-- availability is max_online_capacity minus the online, non-cancelled
-- appointments on the selected appointment_date; walk-in availability is
-- max_walkin_capacity minus the walk-in appointments. Neither is stored.
-- Existing installations can apply mysql/migrate_test_capacities.sql instead
-- of re-running this whole file. The INSERT IGNORE below only adds missing
-- tests, so re-running it never overwrites an admin's saved capacity.
CREATE TABLE IF NOT EXISTS test_capacities (
  test_label VARCHAR(120) NOT NULL,
  max_online_capacity INT UNSIGNED NOT NULL,
  max_walkin_capacity INT UNSIGNED NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  updated_by VARCHAR(254) NOT NULL DEFAULT '',
  PRIMARY KEY (test_label),
  CONSTRAINT chk_test_capacities_max
    CHECK (max_online_capacity BETWEEN 0 AND 100000),
  CONSTRAINT chk_test_capacities_walkin
    CHECK (max_walkin_capacity BETWEEN 0 AND 100000)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Initial values preserve the previous hardcoded shares (half of each test's
-- daily limit for online, the other half for walk-ins, full limit online and
-- zero walk-in for online-only ECG) so deploying this feature does not change
-- patient-facing availability. The application uses the MySQL rows as the
-- source of truth after this one-time seed.
INSERT IGNORE INTO test_capacities
  (test_label, max_online_capacity, max_walkin_capacity, updated_at, updated_by)
VALUES
  ('CBC', 50, 50, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Chest X-Ray', 50, 50, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Glucose (FBS)', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('OGTT', 1, 0, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Lipid Profile', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Creatinine (CREA)', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Uric Acid (URIC)', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('BUN', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Urinalysis', 50, 50, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Stool Exam (S/E)', 15, 15, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('HBsAg', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Syphilis', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('HIV Test', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Pregnancy Test', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Gram Staining', 25, 25, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('Pap Smear', 5, 5, '2026-01-01T00:00:00.000Z', 'schema-seed'),
  ('ECG', 15, 0, '2026-01-01T00:00:00.000Z', 'schema-seed');

-- Per-date capacity override. Optional: a test without a row for a given date
-- keeps using its test_capacities default, so applying this schema never
-- changes the effective capacity of an existing date. One row = one test on one
-- date; (test_label, appointment_date) is the primary key.
CREATE TABLE IF NOT EXISTS test_capacity_overrides (
  test_label VARCHAR(120) NOT NULL,
  appointment_date VARCHAR(10) NOT NULL,       -- YYYY-MM-DD
  max_online_capacity INT UNSIGNED NOT NULL,
  max_walkin_capacity INT UNSIGNED NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  updated_by VARCHAR(254) NOT NULL DEFAULT '',
  PRIMARY KEY (test_label, appointment_date),
  KEY idx_capacity_overrides_date (appointment_date),
  CONSTRAINT chk_capacity_overrides_online
    CHECK (max_online_capacity BETWEEN 0 AND 100000),
  CONSTRAINT chk_capacity_overrides_walkin
    CHECK (max_walkin_capacity BETWEEN 0 AND 100000),
  CONSTRAINT chk_capacity_overrides_date
    CHECK (CHAR_LENGTH(appointment_date) = 10)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
