-- Additive migration: the split-name / status / source / check-in columns on
-- `appointments`, plus the three indexes the fresh-install schema defines.
--
-- WHY
--   mysql/schema.sql has had these columns for a while, but the application has
--   been adding them at runtime (src/lib/*-column.ts). That requires ALTER
--   privilege for a web request and produces tables that miss the indexes the
--   fresh schema creates. This migration moves the change where it belongs.
--
-- APPLY (DBA account, never the application account)
--   mysql -h <host> -u <dba_user> -p <database> < ./mysql/migrate_appointments_columns.sql
--   (no --force: the run must stop at the first failed assertion)
--
-- WHAT IT DOES
--   * adds last_name, first_name, middle_name, birthdate, contact_number,
--     status, source, checked_in_at with the exact definitions from schema.sql
--   * adds idx_appointments_last_name, idx_appointments_first_name,
--     idx_appointments_status
--   * nothing else: no row is read into a new value, no row is rewritten,
--     no table is dropped, no column is modified or removed
--
-- DATA PRESERVATION
--   * existing rows keep id, patient_name, created_at, appointment_date,
--     selected_tests and every other value untouched
--   * the new name columns arrive as '' (canonical default) - patient_name is
--     NOT parsed or split
--   * status arrives as 'pending' and source as 'online' through their column
--     defaults, which is exactly how these rows are counted and displayed today
--   * checked_in_at arrives as NULL
--
-- COLUMN VALIDATION AND WHAT INFORMATION_SCHEMA CAN PROVE
--   Each migration-owned column is compared on data type, exact length,
--   nullability, character set, collation, EXTRA and GENERATION_EXPRESSION,
--   and on its default.
--   The default comparison is deliberately split into three states, because
--   INFORMATION_SCHEMA.COLUMNS.COLUMN_DEFAULT reports NULL both for a column
--   with no default clause and for an explicit DEFAULT NULL:
--     ''        an explicit empty-string default        (BINARY comparison)
--     'pending' / 'online'   that exact literal         (BINARY comparison)
--     NULL      no default, or DEFAULT NULL - these are indistinguishable
--   A NULL default must not be able to satisfy an expected literal. SQL's
--   three-valued logic makes `NOT (COLUMN_DEFAULT = '')` evaluate to NULL for
--   a NULL column, and a WHERE clause discards NULL, so the bad-column count
--   would silently miss it. Every expected non-NULL default therefore requires
--   `COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = <literal>`.
--   This migration therefore requires EQUIVALENT EFFECTIVE DEFAULT METADATA,
--   not DDL-clause fidelity: for checked_in_at it accepts "no default" and
--   "DEFAULT NULL" as the same thing because MySQL does not expose the
--   difference. It does NOT treat NULL as equal to ''.
--   Literal defaults are compared with BINARY so that the case-insensitive
--   collation of the metadata table cannot make 'Pending' pass for 'pending'.
--
-- CHECK VALIDATION
--   The CHECK_CLAUSE text is never rewritten as a whole. It is first split on
--   the quote character, which separates the string literals from the rest of
--   the expression:
--     * every literal is compared byte for byte, in order, with the canonical
--       value (so 'Pending', a missing value or an extra value fails);
--     * the remaining skeleton - which by construction contains no quotes - is
--       compared after removing only identifier quoting, charset introducers
--       and spacing around `in`, commas and `<=`.
--   Because the normalisation never touches a quoted region, it cannot alter a
--   literal. A clause with an extra condition, a different operator or a
--   different structure changes the skeleton and does not match.
--   Each expectation must match exactly one constraint, and that constraint
--   must be ENFORCED.
--
--   The accepted skeletons are the renderings MySQL 8.0 is documented to
--   produce (backticked identifiers, `_utf8mb4` introducers, lower-case
--   keywords, one space around `<=`) with and without the outer parentheses
--   and with upper-case CHAR_LENGTH / IN. A server that renders the clause in
--   any other way fails this migration loudly instead of being accepted on
--   trust: that is the intended fail-closed behaviour, and the assertion name
--   identifies the constraint.
--
-- WHAT A PREVIOUSLY "SELF-HEALED" DATABASE LOOKS LIKE
--   src/lib/name-columns.ts, contact-column.ts, status-column.ts and
--   source-column.ts add these columns with the same definitions AND their
--   inline CHECK constraints, so a database healed by the current code passes.
--   A column added by older code or by hand without its CHECK constraint stops
--   this migration (appointments_check_<column>_missing_duplicated_or_different).
--   That is intentional: adding a CHECK can only be done safely after the
--   operator confirms existing rows satisfy it (for example that no row holds a
--   status outside the four allowed values). Remediation: inspect the column
--   and its data, add the constraint by hand in a controlled window, then
--   re-run this migration. It never adds, drops or rebuilds a constraint.
--
-- SAFETY
--   * re-runnable: every step is guarded by information_schema, so a second run
--     performs no DDL
--   * an existing object with the wrong definition STOPS the run with a named
--     assertion; nothing is silently accepted or auto-repaired
--   * MySQL 8.0.16+ only (CHECK constraints are enforced from that release);
--     MariaDB is rejected
--   * no stored procedures, no persistent helper tables, no session SQL mode
--     changes, no `mysql --force`
--   * MySQL DDL is not transactional: an interrupted run leaves the completed
--     statements in place and the next run continues from there
--
-- PRIVILEGES
--   SELECT, ALTER. No INSERT/UPDATE/DELETE on any application table, no DROP,
--   and no temporary-table privilege: the migration creates no objects of its
--   own, temporary or permanent.
--   SELECT is not used to read appointment rows - it is required because MySQL
--   hides a table from information_schema for an account that holds no SELECT
--   on its schema. Without it every metadata probe returns zero, the migration
--   sees no columns and no indexes, and it stops at the first assertion.
--
-- VERIFY
--   node scripts/verify-production-schema.mjs   (read-only, same expectations)
--
-- ROLLBACK
--   Not provided on purpose: removing these columns would discard patient data.
--   Restore from the pre-migration dump instead.

SET NAMES utf8mb4;

-- ---------------------------------------------------------------------------
-- Assertion mechanism. A failing check executes a statement that references a
-- column name which does not exist, so MySQL aborts the run with
--   ERROR 1054 (42S22): Unknown column '<assertion_name>' in 'field list'
-- and the assertion name itself is the diagnostic. It needs no temporary table,
-- no stored procedure, no extra privilege and creates no schema object; it
-- behaves the same under any sql_mode and writes nothing to any table.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- STAGE 1 - server and table preconditions (no schema change)
-- ---------------------------------------------------------------------------
SET @cho_version := VERSION();
SET @sql := IF(
  LOWER(@cho_version) LIKE '%mariadb%',
  'SELECT `server_is_not_mariadb__use_mysql_8` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @ver_major := CAST(SUBSTRING_INDEX(@cho_version, '.', 1) AS UNSIGNED);
SET @ver_minor := CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(@cho_version, '.', 2), '.', -1) AS UNSIGNED);
SET @ver_patch := CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(@cho_version, '.', 3), '.', -1) AS UNSIGNED);
SET @version_ok := IF(@ver_major > 8 OR (@ver_major = 8 AND (@ver_minor > 0 OR @ver_patch >= 16)), 1, 0);
SET @sql := IF(
  @version_ok = 0,
  'SELECT `server_is_mysql_8_0_16_or_newer__upgrade_before_migrating` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_has_table := (
  SELECT COUNT(*) FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'appointments'
);
-- Operator-facing diagnostic. A zero count here means one of two things, and
-- MySQL cannot tell them apart: the base schema was never applied, or the
-- migration account cannot see the table (MySQL hides objects from accounts
-- that hold no SELECT privilege on the schema, so an ALTER-only account sees
-- nothing). Print both causes before the assertion aborts the run. The
-- assertion identifier is unchanged; only the message shown to the operator is.
SET @sql := IF(
  @cho_has_table = 0,
  'SELECT ''appointments table is missing or is not visible to the migration account: apply mysql/schema.sql first, and grant SELECT on this database to the migration account'' AS diagnostic',
  'DO 0'
);
PREPARE cho_note FROM @sql;
EXECUTE cho_note;
DEALLOCATE PREPARE cho_note;
SET @sql := IF(
  @cho_has_table = 0,
  'SELECT `appointments_table_missing__apply_mysql_schema_sql_first` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_engine := (
  SELECT ENGINE FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'appointments'
);
SET @sql := IF(
  @cho_has_table = 1 AND UPPER(IFNULL(@cho_engine, '')) <> 'INNODB',
  'SELECT `appointments_is_not_innodb__fix_storage_engine` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_table_collation := (
  SELECT TABLE_COLLATION FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'appointments'
);
SET @sql := IF(
  @cho_has_table = 1 AND IFNULL(@cho_table_collation, '') <> 'utf8mb4_0900_ai_ci',
  'SELECT `appointments_table_collation_incompatible__convert_manually` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

-- ---------------------------------------------------------------------------
-- STAGE 1b - column metadata visibility (guard before any application DDL).
--
-- MySQL hides information_schema.columns rows from an account that holds no
-- SELECT privilege on the schema, while information_schema.tables and
-- information_schema.statistics stay visible. An account holding ALTER but no
-- SELECT therefore passes the table check, adds all eight columns blind, and
-- only then fails at stage 5 - leaving a database that cannot be re-run because
-- the columns now exist.
--
-- The test is a set test, not a count: every baseline column defined by
-- mysql/schema.sql must be visible, and every column named by a visible index
-- must have a matching row in information_schema.columns. The index check is an
-- anti-join on (schema, table, column) - identity, not arithmetic - because a
-- count comparison misses a hidden indexed column whenever the visible total
-- still exceeds the number of distinct indexed columns. Extra columns and
-- indexes added by other features are allowed, and no assumption is made about
-- the total column count.
--
-- Functional (expression) indexes appear in information_schema.statistics with
-- COLUMN_NAME NULL and the expression in EXPRESSION; that is verified on
-- 8.0.43. A NULL COLUMN_NAME is an expression part, not a hidden column, so the
-- anti-join skips NULLs and never reports them as missing.
-- ---------------------------------------------------------------------------
SET @cho_visible_columns := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments'
);
SET @cho_visible_index_columns := (
  SELECT COUNT(DISTINCT column_name) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'appointments'
);
-- Exact set comparison: any column named by an index that has no matching row
-- in information_schema.columns is hidden metadata. NULL COLUMN_NAME (functional
-- index expression) is excluded - it is not a column.
SET @cho_missing_index_columns := (
  SELECT GROUP_CONCAT(DISTINCT s.column_name ORDER BY s.column_name)
  FROM information_schema.statistics s
  LEFT JOIN information_schema.columns c
    ON c.table_schema = s.table_schema
   AND c.table_name = s.table_name
   AND c.column_name = s.column_name
  WHERE s.table_schema = DATABASE()
    AND s.table_name = 'appointments'
    AND s.column_name IS NOT NULL
    AND c.column_name IS NULL
);
SET @cho_missing_baseline := (
  SELECT GROUP_CONCAT(e.column_name ORDER BY e.column_name)
  FROM (
    SELECT 'id' AS column_name
    UNION ALL SELECT 'patient_name'
    UNION ALL SELECT 'age'
    UNION ALL SELECT 'consultation_facility'
    UNION ALL SELECT 'yakap_registered'
    UNION ALL SELECT 'yakap_facility'
    UNION ALL SELECT 'selected_tests'
    UNION ALL SELECT 'appointment_date'
    UNION ALL SELECT 'created_at'
  ) AS e
  LEFT JOIN information_schema.columns c
    ON c.table_schema = DATABASE() AND c.table_name = 'appointments' AND c.column_name = e.column_name
  WHERE c.column_name IS NULL
);
SET @cho_metadata_hidden := IF(
  @cho_has_table = 1 AND (
    @cho_visible_columns = 0
    OR @cho_visible_columns < @cho_visible_index_columns
    OR @cho_missing_baseline IS NOT NULL
    OR @cho_missing_index_columns IS NOT NULL
  ), 1, 0
);
SET @cho_diag := CONCAT(
  'appointments exists but its column metadata is unavailable or incomplete to the migration account: ',
  'visible columns = ', @cho_visible_columns,
  ', index columns = ', @cho_visible_index_columns,
  ', baseline columns not visible = ', IFNULL(@cho_missing_baseline, 'none'),
  ', indexed columns not visible = ', IFNULL(@cho_missing_index_columns, 'none'),
  '. Grant SELECT on this database to the migration account, or apply the base mysql/schema.sql if this table is older than it.'
);
SET @sql := IF(@cho_metadata_hidden = 1, 'SELECT @cho_diag AS diagnostic', 'DO 0');
PREPARE cho_note FROM @sql;
EXECUTE cho_note;
DEALLOCATE PREPARE cho_note;
SET @sql := IF(
  @cho_metadata_hidden = 1,
  'SELECT `appointments_column_metadata_invisible__grant_select` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

-- ---------------------------------------------------------------------------
-- STAGE 2 - columns. An existing column must match the canonical definition
-- exactly; a missing column is added with that definition. A mismatching
-- column stops the run and is never repaired here.
-- ---------------------------------------------------------------------------
SET @cho_has_last_name := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'last_name'
);
SELECT COUNT(*) INTO @cho_bad_last_name
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'last_name'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 50 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_last_name > 0,
  'SELECT `appointments_last_name_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_last_name = 0,
  'ALTER TABLE appointments ADD COLUMN last_name VARCHAR(50) NOT NULL DEFAULT '''' CHECK (CHAR_LENGTH(last_name) <= 50)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_has_first_name := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'first_name'
);
SELECT COUNT(*) INTO @cho_bad_first_name
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'first_name'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 50 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_first_name > 0,
  'SELECT `appointments_first_name_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_first_name = 0,
  'ALTER TABLE appointments ADD COLUMN first_name VARCHAR(50) NOT NULL DEFAULT '''' CHECK (CHAR_LENGTH(first_name) <= 50)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_has_middle_name := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'middle_name'
);
SELECT COUNT(*) INTO @cho_bad_middle_name
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'middle_name'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 50 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_middle_name > 0,
  'SELECT `appointments_middle_name_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_middle_name = 0,
  'ALTER TABLE appointments ADD COLUMN middle_name VARCHAR(50) NOT NULL DEFAULT '''' CHECK (CHAR_LENGTH(middle_name) <= 50)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_has_birthdate := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'birthdate'
);
SELECT COUNT(*) INTO @cho_bad_birthdate
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'birthdate'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 10 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_birthdate > 0,
  'SELECT `appointments_birthdate_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_birthdate = 0,
  'ALTER TABLE appointments ADD COLUMN birthdate VARCHAR(10) NOT NULL DEFAULT ''''',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_has_contact_number := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'contact_number'
);
SELECT COUNT(*) INTO @cho_bad_contact_number
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'contact_number'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 20 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_contact_number > 0,
  'SELECT `appointments_contact_number_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_contact_number = 0,
  'ALTER TABLE appointments ADD COLUMN contact_number VARCHAR(20) NOT NULL DEFAULT '''' CHECK (CHAR_LENGTH(contact_number) <= 20)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_has_status := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'status'
);
SELECT COUNT(*) INTO @cho_bad_status
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'status'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 16 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = 'pending' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_status > 0,
  'SELECT `appointments_status_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_status = 0,
  'ALTER TABLE appointments ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT ''pending'' CHECK (status IN (''pending'',''confirmed'',''completed'',''cancelled''))',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_has_source := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'source'
);
SELECT COUNT(*) INTO @cho_bad_source
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'source'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 16 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = 'online' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_source > 0,
  'SELECT `appointments_source_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_source = 0,
  'ALTER TABLE appointments ADD COLUMN source VARCHAR(16) NOT NULL DEFAULT ''online'' CHECK (source IN (''online'',''walkin''))',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_has_checked_in_at := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'checked_in_at'
);
SELECT COUNT(*) INTO @cho_bad_checked_in_at
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND column_name = 'checked_in_at'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 32 AND IS_NULLABLE = 'YES' AND COLUMN_DEFAULT IS NULL AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_checked_in_at > 0,
  'SELECT `appointments_checked_in_at_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_has_checked_in_at = 0,
  'ALTER TABLE appointments ADD COLUMN checked_in_at VARCHAR(32) NULL DEFAULT NULL',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- ---------------------------------------------------------------------------
-- STAGE 3 - indexes. Exactly one statistics row: right name, right column,
-- position 1, non-unique, no prefix, BTREE, ascending, visible.
-- ---------------------------------------------------------------------------
SET @cho_idx_last_name_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_last_name'
);
SELECT COUNT(*) INTO @cho_idx_last_name_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_last_name' AND column_name = 'last_name' AND seq_in_index = 1 AND non_unique = 1 AND sub_part IS NULL AND index_type = 'BTREE' AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  @cho_idx_last_name_rows > 0 AND NOT (@cho_idx_last_name_rows = 1 AND @cho_idx_last_name_ok = 1),
  'SELECT `appointments_index_last_name_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_idx_last_name_rows = 0,
  'ALTER TABLE appointments ADD INDEX idx_appointments_last_name (last_name)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_idx_first_name_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_first_name'
);
SELECT COUNT(*) INTO @cho_idx_first_name_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_first_name' AND column_name = 'first_name' AND seq_in_index = 1 AND non_unique = 1 AND sub_part IS NULL AND index_type = 'BTREE' AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  @cho_idx_first_name_rows > 0 AND NOT (@cho_idx_first_name_rows = 1 AND @cho_idx_first_name_ok = 1),
  'SELECT `appointments_index_first_name_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_idx_first_name_rows = 0,
  'ALTER TABLE appointments ADD INDEX idx_appointments_first_name (first_name)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;
SET @cho_idx_status_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_status'
);
SELECT COUNT(*) INTO @cho_idx_status_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_status' AND column_name = 'status' AND seq_in_index = 1 AND non_unique = 1 AND sub_part IS NULL AND index_type = 'BTREE' AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  @cho_idx_status_rows > 0 AND NOT (@cho_idx_status_rows = 1 AND @cho_idx_status_ok = 1),
  'SELECT `appointments_index_status_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_ddl := IF(
  @cho_idx_status_rows = 0,
  'ALTER TABLE appointments ADD INDEX idx_appointments_status (status)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- ---------------------------------------------------------------------------
-- STAGE 4 - CHECK constraints.
--
-- MySQL 8.0.43 stores CHECK_CLAUSE with the string literals escaped: the text
-- is  (`status` in (_utf8mb4\'pending\',...))  - the quote delimiter is
-- backslash-quote, not a bare quote. The first step below therefore decodes the
-- MySQL string escapes (\ -> \ and \' -> '), and only then is the clause split
-- on the quote character:
--   * every literal is compared byte for byte, in order, with the canonical
--     value (so 'Pending', a missing value or an extra value fails);
--   * the remaining skeleton - which by construction contains no quotes - is
--     compared after removing only identifier quoting, charset introducers and
--     spacing around `in`, commas and `<=`.
-- Because the normalisation never touches a quoted region, it cannot alter a
-- literal. A clause with an extra condition, a different operator or a
-- different structure changes the skeleton and does not match.
-- Each expectation must match exactly one constraint, and that constraint must
-- be ENFORCED.
--
-- The accepted skeletons are the renderings MySQL 8.0.43 actually produced for
-- these constraints (captured from information_schema.check_constraints), with
-- and without the outer parentheses and with upper-case CHAR_LENGTH / IN.
-- Anything else stops the run with the constraint named: fail closed.
-- ---------------------------------------------------------------------------
-- constraint on last_name  (no string literals)
SET @cho_check_last_name_total := 0;
SET @cho_check_last_name_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_check_last_name_total, @cho_check_last_name_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(last_name)<=50)', 'char_length(last_name)<=50', '(CHAR_LENGTH(last_name)<=50)', 'CHAR_LENGTH(last_name)<=50');
SET @sql := IF(
  @cho_check_last_name_total <> 1,
  'SELECT `appointments_check_last_name_missing_duplicated_or_different` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_check_last_name_total = 1 AND @cho_check_last_name_enforced <> 1,
  'SELECT `appointments_check_last_name_not_enforced` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
-- constraint on first_name  (no string literals)
SET @cho_check_first_name_total := 0;
SET @cho_check_first_name_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_check_first_name_total, @cho_check_first_name_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(first_name)<=50)', 'char_length(first_name)<=50', '(CHAR_LENGTH(first_name)<=50)', 'CHAR_LENGTH(first_name)<=50');
SET @sql := IF(
  @cho_check_first_name_total <> 1,
  'SELECT `appointments_check_first_name_missing_duplicated_or_different` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_check_first_name_total = 1 AND @cho_check_first_name_enforced <> 1,
  'SELECT `appointments_check_first_name_not_enforced` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
-- constraint on middle_name  (no string literals)
SET @cho_check_middle_name_total := 0;
SET @cho_check_middle_name_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_check_middle_name_total, @cho_check_middle_name_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(middle_name)<=50)', 'char_length(middle_name)<=50', '(CHAR_LENGTH(middle_name)<=50)', 'CHAR_LENGTH(middle_name)<=50');
SET @sql := IF(
  @cho_check_middle_name_total <> 1,
  'SELECT `appointments_check_middle_name_missing_duplicated_or_different` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_check_middle_name_total = 1 AND @cho_check_middle_name_enforced <> 1,
  'SELECT `appointments_check_middle_name_not_enforced` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
-- constraint on contact_number  (no string literals)
SET @cho_check_contact_number_total := 0;
SET @cho_check_contact_number_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_check_contact_number_total, @cho_check_contact_number_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(contact_number)<=20)', 'char_length(contact_number)<=20', '(CHAR_LENGTH(contact_number)<=20)', 'CHAR_LENGTH(contact_number)<=20');
SET @sql := IF(
  @cho_check_contact_number_total <> 1,
  'SELECT `appointments_check_contact_number_missing_duplicated_or_different` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_check_contact_number_total = 1 AND @cho_check_contact_number_enforced <> 1,
  'SELECT `appointments_check_contact_number_not_enforced` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
-- constraint on status  (literals: 'pending', 'confirmed', 'completed', 'cancelled')
SET @cho_check_status_total := 0;
SET @cho_check_status_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_check_status_total, @cho_check_status_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 2), CHAR(39), -1) AS lit1,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 4), CHAR(39), -1) AS lit2,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 6), CHAR(39), -1) AS lit3,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 8), CHAR(39), -1) AS lit4,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(CONCAT(SUBSTRING_INDEX(cho_text, CHAR(39), 1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 3), CHAR(39), -1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 5), CHAR(39), -1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 7), CHAR(39), -1), '?', SUBSTRING_INDEX(cho_text, CHAR(39), -1)), '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 8
  AND lit1 = 'pending'
  AND lit2 = 'confirmed'
  AND lit3 = 'completed'
  AND lit4 = 'cancelled'
  AND BINARY skeleton IN ('(statusin(?,?,?,?))', 'statusin(?,?,?,?)', '(statusIN(?,?,?,?))', 'statusIN(?,?,?,?)');
SET @sql := IF(
  @cho_check_status_total <> 1,
  'SELECT `appointments_check_status_missing_duplicated_or_different` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_check_status_total = 1 AND @cho_check_status_enforced <> 1,
  'SELECT `appointments_check_status_not_enforced` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
-- constraint on source  (literals: 'online', 'walkin')
SET @cho_check_source_total := 0;
SET @cho_check_source_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_check_source_total, @cho_check_source_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 2), CHAR(39), -1) AS lit1,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 4), CHAR(39), -1) AS lit2,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(CONCAT(SUBSTRING_INDEX(cho_text, CHAR(39), 1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 3), CHAR(39), -1), '?', SUBSTRING_INDEX(cho_text, CHAR(39), -1)), '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 4
  AND lit1 = 'online'
  AND lit2 = 'walkin'
  AND BINARY skeleton IN ('(sourcein(?,?))', 'sourcein(?,?)', '(sourceIN(?,?))', 'sourceIN(?,?)');
SET @sql := IF(
  @cho_check_source_total <> 1,
  'SELECT `appointments_check_source_missing_duplicated_or_different` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_check_source_total = 1 AND @cho_check_source_enforced <> 1,
  'SELECT `appointments_check_source_not_enforced` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

-- ---------------------------------------------------------------------------
-- STAGE 5 - independent postconditions. Every query below is re-issued against
-- information_schema after the DDL; no preflight result is reused.
-- ---------------------------------------------------------------------------
SET @cho_final_column_count := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'appointments'
    AND column_name IN ('last_name', 'first_name', 'middle_name', 'birthdate', 'contact_number', 'status', 'source', 'checked_in_at')
);
SET @sql := IF(
  @cho_final_column_count <> 8,
  'SELECT `appointments_columns_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SELECT COUNT(*) INTO @cho_final_bad_columns
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'appointments'
  AND column_name IN ('last_name', 'first_name', 'middle_name', 'birthdate', 'contact_number', 'status', 'source', 'checked_in_at')
  AND NOT (
    (column_name = 'last_name' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 50 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'first_name' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 50 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'middle_name' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 50 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'birthdate' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 10 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'contact_number' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 20 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'status' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 16 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = 'pending' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'source' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 16 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = 'online' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'checked_in_at' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 32 AND IS_NULLABLE = 'YES' AND COLUMN_DEFAULT IS NULL AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
  );
SET @sql := IF(
  @cho_final_bad_columns > 0,
  'SELECT `appointments_columns_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_idx_last_name_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_last_name'
);
SELECT COUNT(*) INTO @cho_final_idx_last_name_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_last_name' AND column_name = 'last_name' AND seq_in_index = 1 AND non_unique = 1 AND sub_part IS NULL AND index_type = 'BTREE' AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  NOT (@cho_final_idx_last_name_rows = 1 AND @cho_final_idx_last_name_ok = 1),
  'SELECT `appointments_indexes_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_idx_first_name_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_first_name'
);
SELECT COUNT(*) INTO @cho_final_idx_first_name_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_first_name' AND column_name = 'first_name' AND seq_in_index = 1 AND non_unique = 1 AND sub_part IS NULL AND index_type = 'BTREE' AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  NOT (@cho_final_idx_first_name_rows = 1 AND @cho_final_idx_first_name_ok = 1),
  'SELECT `appointments_indexes_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_idx_status_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_status'
);
SELECT COUNT(*) INTO @cho_final_idx_status_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'appointments' AND index_name = 'idx_appointments_status' AND column_name = 'status' AND seq_in_index = 1 AND non_unique = 1 AND sub_part IS NULL AND index_type = 'BTREE' AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  NOT (@cho_final_idx_status_rows = 1 AND @cho_final_idx_status_ok = 1),
  'SELECT `appointments_indexes_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_check_last_name_total := 0;
SET @cho_final_check_last_name_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_final_check_last_name_total, @cho_final_check_last_name_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(last_name)<=50)', 'char_length(last_name)<=50', '(CHAR_LENGTH(last_name)<=50)', 'CHAR_LENGTH(last_name)<=50');
SET @sql := IF(
  @cho_final_check_last_name_total <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_final_check_last_name_total = 1 AND @cho_final_check_last_name_enforced <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_check_first_name_total := 0;
SET @cho_final_check_first_name_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_final_check_first_name_total, @cho_final_check_first_name_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(first_name)<=50)', 'char_length(first_name)<=50', '(CHAR_LENGTH(first_name)<=50)', 'CHAR_LENGTH(first_name)<=50');
SET @sql := IF(
  @cho_final_check_first_name_total <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_final_check_first_name_total = 1 AND @cho_final_check_first_name_enforced <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_check_middle_name_total := 0;
SET @cho_final_check_middle_name_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_final_check_middle_name_total, @cho_final_check_middle_name_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(middle_name)<=50)', 'char_length(middle_name)<=50', '(CHAR_LENGTH(middle_name)<=50)', 'CHAR_LENGTH(middle_name)<=50');
SET @sql := IF(
  @cho_final_check_middle_name_total <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_final_check_middle_name_total = 1 AND @cho_final_check_middle_name_enforced <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_check_contact_number_total := 0;
SET @cho_final_check_contact_number_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_final_check_contact_number_total, @cho_final_check_contact_number_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(cho_text, '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 0
  AND BINARY skeleton IN ('(char_length(contact_number)<=20)', 'char_length(contact_number)<=20', '(CHAR_LENGTH(contact_number)<=20)', 'CHAR_LENGTH(contact_number)<=20');
SET @sql := IF(
  @cho_final_check_contact_number_total <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_final_check_contact_number_total = 1 AND @cho_final_check_contact_number_enforced <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_check_status_total := 0;
SET @cho_final_check_status_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_final_check_status_total, @cho_final_check_status_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 2), CHAR(39), -1) AS lit1,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 4), CHAR(39), -1) AS lit2,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 6), CHAR(39), -1) AS lit3,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 8), CHAR(39), -1) AS lit4,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(CONCAT(SUBSTRING_INDEX(cho_text, CHAR(39), 1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 3), CHAR(39), -1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 5), CHAR(39), -1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 7), CHAR(39), -1), '?', SUBSTRING_INDEX(cho_text, CHAR(39), -1)), '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 8
  AND lit1 = 'pending'
  AND lit2 = 'confirmed'
  AND lit3 = 'completed'
  AND lit4 = 'cancelled'
  AND BINARY skeleton IN ('(statusin(?,?,?,?))', 'statusin(?,?,?,?)', '(statusIN(?,?,?,?))', 'statusIN(?,?,?,?)');
SET @sql := IF(
  @cho_final_check_status_total <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_final_check_status_total = 1 AND @cho_final_check_status_enforced <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_check_source_total := 0;
SET @cho_final_check_source_enforced := 0;
SELECT COUNT(*), IFNULL(SUM(enforced = 'YES'), 0)
  INTO @cho_final_check_source_total, @cho_final_check_source_enforced
FROM (
  SELECT
    (LENGTH(cho_text) - LENGTH(REPLACE(cho_text, CHAR(39), ''))) AS quote_count,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 2), CHAR(39), -1) AS lit1,
    BINARY SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 4), CHAR(39), -1) AS lit2,
    REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(CONCAT(SUBSTRING_INDEX(cho_text, CHAR(39), 1), '?', SUBSTRING_INDEX(SUBSTRING_INDEX(cho_text, CHAR(39), 3), CHAR(39), -1), '?', SUBSTRING_INDEX(cho_text, CHAR(39), -1)), '`', ''), '_utf8mb4', ''), '_utf8mb3', ''), ' in (', 'in('), ' IN (', 'IN('), ', ', ','), ' <= ', '<=') AS skeleton,
    enforced
  FROM (
    SELECT
      REPLACE(REPLACE(cc.CHECK_CLAUSE, CONCAT(CHAR(92), CHAR(92)), CHAR(92)), CONCAT(CHAR(92), CHAR(39)), CHAR(39)) AS cho_text,
      tc.enforced AS enforced
    FROM information_schema.check_constraints cc
    JOIN information_schema.table_constraints tc
      ON tc.constraint_schema = cc.constraint_schema
     AND tc.constraint_name = cc.constraint_name
    WHERE tc.constraint_schema = DATABASE()
      AND tc.table_name = 'appointments'
      AND tc.constraint_type = 'CHECK'
  ) AS cho_unescaped
) AS cho_parsed
WHERE quote_count = 4
  AND lit1 = 'online'
  AND lit2 = 'walkin'
  AND BINARY skeleton IN ('(sourcein(?,?))', 'sourcein(?,?)', '(sourceIN(?,?))', 'sourceIN(?,?)');
SET @sql := IF(
  @cho_final_check_source_total <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_final_check_source_total = 1 AND @cho_final_check_source_enforced <> 1,
  'SELECT `appointments_checks_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

-- Result: the migration completed without aborting.
SELECT
  'OK' AS result,
  'appointments columns, indexes and check constraints match mysql/schema.sql' AS message,
  @cho_version AS server_version,
  @cho_engine AS storage_engine,
  @cho_table_collation AS table_collation;
