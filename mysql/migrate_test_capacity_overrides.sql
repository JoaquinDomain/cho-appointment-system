-- Per-date laboratory capacity overrides (additive migration).
--
-- Apply to an existing database:
--   mysql -u <user> -p bcho_lab_appointment < ./mysql/migrate_test_capacity_overrides.sql
--
-- Behaviour after this migration:
--   * test_capacities          keeps the DEFAULT capacity for a test (all dates)
--   * test_capacity_overrides  holds an optional capacity for ONE test on ONE date
--   * effective capacity = override(test, date) ?? default(test)
--
-- No rows are copied and no existing value changes: a date without an override
-- resolves to the same default it used before, so every existing appointment
-- keeps its place and every existing capacity setting stays in force.
-- Safe to re-run (CREATE TABLE IF NOT EXISTS, no data statements).
-- The application NEVER creates this table: the runtime account only needs
-- SELECT/INSERT/UPDATE/DELETE, and per-date capacity stays disabled until this
-- migration (or mysql/schema.sql on a fresh install) has been applied.
-- Apply it before enabling per-date capacity administration.

SET NAMES utf8mb4;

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

-- Verification (metadata only):
--   SELECT COUNT(*) AS override_rows FROM test_capacity_overrides;
--   SELECT test_label, appointment_date, max_online_capacity, max_walkin_capacity
--     FROM test_capacity_overrides ORDER BY appointment_date, test_label;

-- Rollback (destructive only for overrides; defaults and appointments stay):
--   DROP TABLE test_capacity_overrides;
