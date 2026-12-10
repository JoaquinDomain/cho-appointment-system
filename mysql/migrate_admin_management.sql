-- Additive migration: superadmin admin-account management.
--
-- Purpose
--   Bring an EXISTING database (older admin schema) up to the shape required by
--   the superadmin/admin-management feature in mysql/schema.sql, without
--   touching a single row of account or audit data.
--
-- Safety contract
--   * Additive only: no UPDATE, DELETE, TRUNCATE, DROP TABLE or DROP COLUMN.
--   * Existing sessions, administrators, password hashes and audit rows are
--     preserved. Nobody is promoted to superadmin here; run
--     scripts/provision-superadmin.mjs for that, explicitly.
--   * Existing accounts keep role='admin', is_active=1 and
--     must_change_password=0 (the column defaults applied when the columns are
--     added). Existing passwords are never reset.
--   * Validation runs BEFORE any schema change, so invalid data leaves the
--     database untouched. A failing check aborts the script with an error that
--     names the problem (see "Validation" below) instead of continuing.
--   * Idempotent: every object is created only when information_schema says it
--     is absent, so a rerun after an interruption finishes the remaining steps.
--
-- Requirements
--   * MySQL 8.0.16 or newer (CHECK constraints are enforced from 8.0.16; the
--     schema also uses utf8mb4_0900_ai_ci, which MariaDB does not support).
--     The script aborts on older servers and on MariaDB.
--   * Privileges (minimum): SELECT on the migrated tables, ALTER, CREATE and
--     CREATE TEMPORARY TABLES. No DROP privilege is needed (the guard tables are
--     TEMPORARY and vanish with the session) and no INSERT/UPDATE/DELETE.
--     The restricted application account (cho_app: SELECT/INSERT/UPDATE/DELETE/
--     ALTER/CREATE) deliberately lacks CREATE TEMPORARY TABLES and cannot run
--     this file; a DBA account runs it once, the app only reads the result.
--   * Tested on MySQL 8.0.45 and 8.4.9 (security-tests/admin-migration-audit.mjs,
--     129 assertions each). Uses only 8.0/8.4 syntax. MariaDB is rejected because
--     the schema collation utf8mb4_0900_ai_ci does not exist there.
--   * Do NOT run with `mysql --force`: a failed validation must stop the run.
--
-- Apply
--   mysqldump -h 127.0.0.1 -u <dbuser> -p bcho_lab_appointment \
--     admin_users admin_sessions admin_audit_log \
--     > bcho_lab_appointment_pre_admin_backup.sql
--   mysql -h 127.0.0.1 -u <dbuser> -p bcho_lab_appointment \
--     < ./mysql/migrate_admin_management.sql
--
-- Verify (prints PASS rows; see also the SQL at the end of this file)
--   SELECT 'PASS' AS result, 'admin_users columns' AS check_name, COUNT(*) AS found
--   FROM information_schema.columns
--   WHERE table_schema = DATABASE() AND table_name = 'admin_users'
--     AND column_name IN ('role','full_name','username','is_active',
--                         'must_change_password','last_login_at');
--
-- Recovering from a failed run
--   Nothing is written before validation passes, so a validation failure means
--   "fix the data, rerun". A run interrupted mid-DDL is resumed by rerunning the
--   file: each step checks first. Never delete audit rows or drop the audit
--   table to make the migration pass.
--
-- Validation mechanism
--   A TEMPORARY ledger table is pre-loaded with one row per assertion ("ok").
--   A failing check re-inserts its own assertion name, which the primary key
--   rejects regardless of the server's sql_mode, for example:
--     ERROR 1062 (23000): Duplicate entry 'admin_users_role_invalid__fix_
--     listed_rows_then_rerun' for key 'cho_admin_migration_guard.PRIMARY'
--   No stored procedure, no persistent object, no reliance on CHECK
--   enforcement, and the session sql_mode is never modified.

-- ---------------------------------------------------------------------------
-- STAGE 1 - preconditions and validation (no schema changes in this stage)
-- ---------------------------------------------------------------------------
SET @cho_version := (SELECT VERSION());
SET @cho_is_mariadb := (@cho_version LIKE '%MariaDB%');
SET @cho_version_num :=
    CAST(SUBSTRING_INDEX(@cho_version, '.', 1) AS UNSIGNED) * 10000
  + CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(@cho_version, '.', 2), '.', -1) AS UNSIGNED) * 100
  + CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(@cho_version, '.', 3), '.', -1) AS UNSIGNED);

SET @cho_admin_users_exists := (
  SELECT COUNT(*) FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
);

SET @cho_audit_exists := (
  SELECT COUNT(*) FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
);

-- Existing audit shape (all zero when the table does not exist yet).
SET @cho_audit_id_exists := IF(@cho_audit_exists = 1, (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND column_name = 'id'
), 0);

SET @cho_audit_id_data_type := IF(@cho_audit_id_exists = 1, (
  SELECT DATA_TYPE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND column_name = 'id'
), '');

SET @cho_audit_id_nullable := IF(@cho_audit_id_exists = 1, (
  SELECT IS_NULLABLE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND column_name = 'id'
), 'NO');

-- Primary key of the audit table: how many columns it has and which ones.
SET @cho_audit_pk_columns := IF(@cho_audit_exists = 1, (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'PRIMARY'
), 0);

SET @cho_audit_pk_is_id_only := IF(@cho_audit_exists = 1, (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'PRIMARY' AND column_name = 'id'
), 0);

-- admin_users role/flag columns and their types (information_schema only: this
-- runs before the table-existence guard, so it must not read the table).
SET @cho_check_name_conflict := (
  SELECT COUNT(*) FROM information_schema.table_constraints
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND constraint_name IN ('chk_admin_users_role', 'chk_admin_users_is_active',
                            'chk_admin_users_must_change_password')
    AND constraint_type <> 'CHECK'
);

SET @cho_role_exists := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'role'
);
SET @cho_role_type := IF(@cho_role_exists = 1, (
  SELECT DATA_TYPE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'role'
), '');
SET @cho_active_exists := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'is_active'
);
SET @cho_active_type := IF(@cho_active_exists = 1, (
  SELECT DATA_TYPE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'is_active'
), '');
SET @cho_must_change_exists := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND column_name = 'must_change_password'
);
SET @cho_username_exists := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'username'
);
SET @cho_duplicate_usernames := 0;
SET @cho_must_change_type := IF(@cho_must_change_exists = 1, (
  SELECT DATA_TYPE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND column_name = 'must_change_password'
), '');

-- ---------------------------------------------------------------------------
-- Guards that need only information_schema run first, so a missing table or an
-- unsupported server aborts with its own message before any data is read.
-- ---------------------------------------------------------------------------
-- ---------------------------------------------------------------------------
-- Assertion ledger.
--
-- The table is pre-loaded with one row per assertion. A check that fails
-- re-inserts its own name, so the primary key rejects it (ERROR 1062) and the
-- run stops with the failing assertion in the message. This works on any
-- sql_mode, needs no stored procedure, creates no persistent object and never
-- changes the session configuration.
--
-- Diagnose a failure with, for example:
--   SELECT email, role, is_active, must_change_password FROM admin_users
--   WHERE role IS NULL OR role NOT IN ('admin','superadmin')
--      OR is_active IS NULL OR is_active NOT IN (0,1)
--      OR must_change_password IS NULL OR must_change_password NOT IN (0,1);
--   SELECT id, COUNT(*) FROM admin_audit_log GROUP BY id HAVING COUNT(*) > 1;
--   SELECT id FROM admin_audit_log WHERE id IS NULL;
-- ---------------------------------------------------------------------------
DROP TEMPORARY TABLE IF EXISTS `cho_admin_migration_guard`;
CREATE TEMPORARY TABLE `cho_admin_migration_guard` (
  `assertion` VARCHAR(128) NOT NULL,
  PRIMARY KEY (`assertion`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES
  ('server_is_mysql_8_0_16_or_newer__upgrade_before_migrating'),
  ('server_is_not_mariadb__use_mysql_8'),
  ('admin_users_table_missing__apply_mysql_schema_sql_first'),
  ('admin_users_role_type_incompatible__fix_column_then_rerun'),
  ('admin_users_is_active_type_incompatible__fix_column_then_rerun'),
  ('admin_users_must_change_type_incompatible__fix_column'),
  ('admin_users_check_constraint_name_taken__resolve_manually'),
  ('admin_users_role_invalid__fix_listed_rows_then_rerun'),
  ('admin_users_duplicate_usernames__resolve_rows_then_rerun'),
  ('admin_audit_log_id_negative__convert_manually'),
  ('admin_audit_log_actor_email_definition_incompatible'),
  ('admin_audit_log_action_definition_incompatible'),
  ('admin_audit_log_target_email_definition_incompatible'),
  ('admin_audit_log_details_definition_incompatible'),
  ('admin_audit_log_ip_address_definition_incompatible'),
  ('admin_audit_log_created_at_definition_incompatible'),
  ('admin_audit_log_table_collation_not_canonical__convert_manually'),
  ('admin_audit_log_actor_email_charset_or_collation_incompatible'),
  ('admin_audit_log_action_charset_or_collation_incompatible'),
  ('admin_audit_log_target_email_charset_or_collation_incompatible'),
  ('admin_audit_log_details_charset_or_collation_incompatible'),
  ('admin_audit_log_ip_address_charset_or_collation_incompatible'),
  ('admin_audit_log_created_at_charset_or_collation_incompatible'),
  ('admin_audit_log_target_email_key_too_long__shorten_column'),
  ('admin_audit_log_created_at_key_too_long__shorten_column'),
  ('admin_users_is_active_invalid__fix_listed_rows_then_rerun'),
  ('admin_users_must_change_invalid__fix_rows_then_rerun'),
  ('admin_audit_log_id_type_incompatible__convert_manually'),
  ('admin_audit_log_pk_conflict__resolve_manually_then_rerun'),
  ('admin_audit_log_id_null_or_duplicate__fix_rows_then_rerun');

SET @cho_sql := IF(
  @cho_version_num < 80016,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''server_is_mysql_8_0_16_or_newer__upgrade_before_migrating'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_is_mariadb = 1,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''server_is_not_mariadb__use_mysql_8'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_admin_users_exists = 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_table_missing__apply_mysql_schema_sql_first'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_role_exists = 1 AND @cho_role_type NOT IN ('varchar', 'char', 'enum', 'text', 'tinytext'),
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_role_type_incompatible__fix_column_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_active_exists = 1 AND @cho_active_type NOT IN ('tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'bit'),
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_is_active_type_incompatible__fix_column_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_must_change_exists = 1 AND @cho_must_change_type NOT IN ('tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'bit'),
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_must_change_type_incompatible__fix_column'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_check_name_conflict > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_check_constraint_name_taken__resolve_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

-- ---------------------------------------------------------------------------
-- Row-level validation. Reached only when admin_users exists, so a direct read
-- is safe. Built dynamically because MySQL evaluates both arguments of IF(): a
-- subquery naming a column that does not exist yet would fail even when the
-- branch is not taken.
-- ---------------------------------------------------------------------------
SET @cho_bad_role := 0;
SET @cho_bad_active := 0;
SET @cho_bad_must_change := 0;

SET @cho_sql := IF(
  @cho_role_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_role FROM admin_users WHERE role IS NULL OR role NOT IN (''admin'', ''superadmin'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;

SET @cho_sql := IF(
  @cho_active_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_active FROM admin_users WHERE is_active IS NULL OR is_active NOT IN (0, 1)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;

SET @cho_sql := IF(
  @cho_must_change_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_must_change FROM admin_users WHERE must_change_password IS NULL OR must_change_password NOT IN (0, 1)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;

-- Duplicate login aliases. A UNIQUE index cannot be created while two rows share
-- a username, and the migration never renames or deletes an existing alias, so
-- this is a preflight failure with a named diagnostic instead of a raw errno
-- 1062 from the ALTER TABLE in stage 4. Compared under the column collation so
-- the preflight rejects exactly what the index itself would reject.
SET @cho_sql := IF(
  @cho_username_exists = 1,
  'SELECT COUNT(*) INTO @cho_duplicate_usernames FROM (SELECT username FROM admin_users WHERE username IS NOT NULL GROUP BY username HAVING COUNT(*) > 1) AS cho_dup_usernames',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;

-- Audit id values that cannot become a NOT NULL primary key / AUTO_INCREMENT
-- column. Read dynamically so a missing table or id column is never referenced.
SET @cho_audit_null_ids := 0;
SET @cho_audit_duplicate_ids := 0;
SET @cho_audit_negative_ids := 0;

SET @cho_sql := IF(
  @cho_audit_exists = 1 AND @cho_audit_id_exists = 1,
  'SELECT COUNT(*) INTO @cho_audit_null_ids FROM admin_audit_log WHERE id IS NULL',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;

SET @cho_sql := IF(
  @cho_audit_exists = 1 AND @cho_audit_id_exists = 1,
  'SELECT COUNT(*) INTO @cho_audit_duplicate_ids FROM (SELECT id FROM admin_audit_log GROUP BY id HAVING COUNT(*) > 1) AS cho_duplicates',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;

-- Negative ids cannot survive the conversion to BIGINT UNSIGNED: MySQL would
-- raise out-of-range (and, on a non-strict connection, silently clamp to 0).
-- Rejecting them here keeps existing ids byte-identical and fails before DDL.
SET @cho_sql := IF(
  @cho_audit_exists = 1 AND @cho_audit_id_exists = 1
    AND @cho_audit_id_data_type IN ('tinyint', 'smallint', 'mediumint', 'int', 'bigint'),
  'SELECT COUNT(*) INTO @cho_audit_negative_ids FROM admin_audit_log WHERE id < 0',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;

-- Audit column DEFINITIONS, not just their names. A legacy table can carry a
-- correctly named column with the wrong type, a too-short length, a nullable
-- flag, or a missing required default; stage 3 would leave it alone and the app
-- would then write truncated or rejected values. Missing columns are not a
-- failure here - the additive stage creates them with the canonical shape.
-- Oversized columns are accepted on purpose: a wider column cannot truncate
-- existing data and narrowing it would rewrite the table for no benefit.
SET @cho_bad_audit_actor_email := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_actor_email FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''actor_email'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 254 AND IS_NULLABLE = ''NO'' AND (COLUMN_DEFAULT IS NULL OR CHAR_LENGTH(COLUMN_DEFAULT) = 0))',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_action := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_action FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''action'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 32 AND IS_NULLABLE = ''NO'' AND (COLUMN_DEFAULT IS NULL OR CHAR_LENGTH(COLUMN_DEFAULT) = 0))',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_target_email := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_target_email FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''target_email'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 254 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NOT NULL AND CHAR_LENGTH(COLUMN_DEFAULT) = 0)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_details := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_details FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''details'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 500 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NOT NULL AND CHAR_LENGTH(COLUMN_DEFAULT) = 0)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_ip_address := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_ip_address FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''ip_address'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 45 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NOT NULL AND CHAR_LENGTH(COLUMN_DEFAULT) = 0)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_created_at := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_created_at FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''created_at'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 32 AND IS_NULLABLE = ''NO'' AND (COLUMN_DEFAULT IS NULL OR CHAR_LENGTH(COLUMN_DEFAULT) = 0))',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
-- Character set and collation. The canonical table is utf8mb4 /
-- utf8mb4_0900_ai_ci; anything else writes under a different collation than the
-- rest of the schema and cannot store characters outside the legacy set. The
-- migration never converts a charset (that rewrites the table and can mangle
-- values), so an incompatible table is a preflight failure with a named
-- assertion instead.
SET @cho_bad_audit_table_collation := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_table_collation FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND TABLE_COLLATION <> ''utf8mb4_0900_ai_ci''',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_actor_email_charset := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_actor_email_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''actor_email'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_action_charset := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_action_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''action'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_target_email_charset := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_target_email_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''target_email'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_details_charset := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_details_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''details'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_ip_address_charset := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_ip_address_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''ip_address'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_bad_audit_created_at_charset := 0;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT COUNT(*) INTO @cho_bad_audit_created_at_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''created_at'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
-- Index-key headroom for the two indexed audit columns. Stage 4 creates plain
-- (unprefixed) indexes on them, so their declared width must fit InnoDB's key
-- limit on THIS server: bytes = characters x charset MAXLEN, capped by the page
-- size (16K/32K/64K -> 3072, 8K -> 1536, 4K -> 768) and by 767 for the COMPACT
-- and REDUNDANT row formats, which cannot use the large-prefix limit. A wider
-- column is rejected here rather than failing later inside CREATE INDEX, after
-- the earlier stages have already committed.
SET @cho_key_limit := CASE
  WHEN @@innodb_page_size >= 16384 THEN 3072
  WHEN @@innodb_page_size = 8192 THEN 1536
  ELSE 768
END;
SET @cho_row_format := (
  SELECT UPPER(ROW_FORMAT) FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
);
SET @cho_key_limit := IF(@cho_row_format IN ('COMPACT', 'REDUNDANT') AND @cho_key_limit > 767, 767, @cho_key_limit);
SET @cho_key_bytes_target_email := NULL;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT c.CHARACTER_MAXIMUM_LENGTH * cs.MAXLEN INTO @cho_key_bytes_target_email FROM information_schema.columns c JOIN information_schema.character_sets cs ON cs.CHARACTER_SET_NAME = c.CHARACTER_SET_NAME WHERE c.table_schema = DATABASE() AND c.table_name = ''admin_audit_log'' AND c.column_name = ''target_email''',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_key_bytes_created_at := NULL;
SET @cho_sql := IF(
  @cho_audit_exists = 1,
  'SELECT c.CHARACTER_MAXIMUM_LENGTH * cs.MAXLEN INTO @cho_key_bytes_created_at FROM information_schema.columns c JOIN information_schema.character_sets cs ON cs.CHARACTER_SET_NAME = c.CHARACTER_SET_NAME WHERE c.table_schema = DATABASE() AND c.table_name = ''admin_audit_log'' AND c.column_name = ''created_at''',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_sql := IF(
  @cho_bad_role > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_role_invalid__fix_listed_rows_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_bad_active > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_is_active_invalid__fix_listed_rows_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_bad_must_change > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_must_change_invalid__fix_rows_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_duplicate_usernames > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_users_duplicate_usernames__resolve_rows_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_audit_id_exists = 1 AND @cho_audit_id_data_type NOT IN ('tinyint', 'smallint', 'mediumint', 'int', 'bigint'),
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_id_type_incompatible__convert_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_audit_exists = 1 AND @cho_audit_pk_columns > 0 AND NOT (@cho_audit_pk_columns = 1 AND @cho_audit_pk_is_id_only = 1),
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_pk_conflict__resolve_manually_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_audit_id_exists = 1 AND (@cho_audit_null_ids > 0 OR @cho_audit_duplicate_ids > 0),
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_id_null_or_duplicate__fix_rows_then_rerun'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_audit_negative_ids > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_id_negative__convert_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_bad_audit_actor_email > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_actor_email_definition_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_action > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_action_definition_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_target_email > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_target_email_definition_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_details > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_details_definition_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_ip_address > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_ip_address_definition_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_created_at > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_created_at_definition_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_table_collation > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_table_collation_not_canonical__convert_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_actor_email_charset > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_actor_email_charset_or_collation_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_action_charset > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_action_charset_or_collation_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_target_email_charset > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_target_email_charset_or_collation_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_details_charset > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_details_charset_or_collation_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_ip_address_charset > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_ip_address_charset_or_collation_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_bad_audit_created_at_charset > 0,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_created_at_charset_or_collation_incompatible'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_key_bytes_target_email IS NOT NULL AND @cho_key_bytes_target_email > @cho_key_limit,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_target_email_key_too_long__shorten_column'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_key_bytes_created_at IS NOT NULL AND @cho_key_bytes_created_at > @cho_key_limit,
  'INSERT INTO `cho_admin_migration_guard` (`assertion`) VALUES (''admin_audit_log_created_at_key_too_long__shorten_column'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
DROP TEMPORARY TABLE IF EXISTS `cho_admin_migration_guard`;

-- ---------------------------------------------------------------------------
-- STAGE 2 - admin_users columns (additive, defaulted, no data rewritten)
--   role                 added with DEFAULT 'admin'  -> no promotion
--   is_active            added with DEFAULT 1        -> nobody deactivated
--   must_change_password added with DEFAULT 0        -> no forced reset
-- ---------------------------------------------------------------------------
SET @cho_had_role := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'role'
);
SET @cho_ddl := IF(
  @cho_had_role = 0,
  'ALTER TABLE admin_users ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT ''admin'' AFTER password_hash',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_full_name := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'full_name'
);
SET @cho_ddl := IF(
  @cho_had_full_name = 0,
  'ALTER TABLE admin_users ADD COLUMN full_name VARCHAR(100) NOT NULL DEFAULT '''' AFTER password_hash',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_username := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'username'
);
SET @cho_ddl := IF(
  @cho_had_username = 0,
  'ALTER TABLE admin_users ADD COLUMN username VARCHAR(64) NULL DEFAULT NULL AFTER full_name',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_is_active := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users' AND column_name = 'is_active'
);
SET @cho_ddl := IF(
  @cho_had_is_active = 0,
  'ALTER TABLE admin_users ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER role',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_must_change := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND column_name = 'must_change_password'
);
SET @cho_ddl := IF(
  @cho_had_must_change = 0,
  'ALTER TABLE admin_users ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0 AFTER is_active',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_last_login := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND column_name = 'last_login_at'
);
SET @cho_ddl := IF(
  @cho_had_last_login = 0,
  'ALTER TABLE admin_users ADD COLUMN last_login_at VARCHAR(32) NULL DEFAULT NULL AFTER must_change_password',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- Unique login alias. NULLs are allowed and do not conflict.
-- Exactly one statistics row must exist for the name, and that single row must
-- describe a UNIQUE index on username alone with no prefix length. Counting
-- matching rows alone is not enough: a composite UNIQUE (username, email) also
-- produces a matching row, yet does not enforce the uniqueness of username on
-- its own. Only the specifically named index is ever dropped, so an unrelated
-- index is never touched even when it also covers username.
SET @cho_username_idx_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND index_name = 'uq_admin_username'
);
SET @cho_username_idx_ok := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND index_name = 'uq_admin_username' AND column_name = 'username'
    AND seq_in_index = 1 AND non_unique = 0 AND sub_part IS NULL
);
SET @cho_ddl := IF(
  @cho_username_idx_rows = 0,
  'ALTER TABLE admin_users ADD UNIQUE KEY uq_admin_username (username)',
  IF(
    @cho_username_idx_rows = 1 AND @cho_username_idx_ok = 1,
    'DO 0',
    'ALTER TABLE admin_users DROP INDEX uq_admin_username, ADD UNIQUE KEY uq_admin_username (username)'
  )
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- ---------------------------------------------------------------------------
-- STAGE 3 - admin_audit_log: create if missing, otherwise add missing columns,
-- then normalise id to BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY.
-- Rows are never modified or deleted; id values stay exactly as they are.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  actor_email VARCHAR(254) NOT NULL,
  action VARCHAR(32) NOT NULL,
  target_email VARCHAR(254) NOT NULL DEFAULT '',
  details VARCHAR(500) NOT NULL DEFAULT '',
  ip_address VARCHAR(45) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_admin_audit_created (created_at),
  KEY idx_admin_audit_target (target_email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

SET @cho_audit_id_exists := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'id'
);
SET @cho_audit_pk_columns := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND index_name = 'PRIMARY'
);

-- No id and no primary key: add both in one statement (existing rows get
-- sequential ids). With a foreign primary key this is skipped: stage 1 aborted
-- already, and the statement would fail loudly rather than guess.
SET @cho_ddl := IF(
  @cho_audit_id_exists = 0 AND @cho_audit_pk_columns = 0,
  'ALTER TABLE admin_audit_log ADD COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_audit_actor := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'actor_email'
);
SET @cho_ddl := IF(
  @cho_had_audit_actor = 0,
  'ALTER TABLE admin_audit_log ADD COLUMN actor_email VARCHAR(254) NOT NULL DEFAULT ''''',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_audit_action := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'action'
);
SET @cho_ddl := IF(
  @cho_had_audit_action = 0,
  'ALTER TABLE admin_audit_log ADD COLUMN action VARCHAR(32) NOT NULL DEFAULT ''''',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_audit_target := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'target_email'
);
SET @cho_ddl := IF(
  @cho_had_audit_target = 0,
  'ALTER TABLE admin_audit_log ADD COLUMN target_email VARCHAR(254) NOT NULL DEFAULT ''''',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_audit_details := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'details'
);
SET @cho_ddl := IF(
  @cho_had_audit_details = 0,
  'ALTER TABLE admin_audit_log ADD COLUMN details VARCHAR(500) NOT NULL DEFAULT ''''',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_audit_ip := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'ip_address'
);
SET @cho_ddl := IF(
  @cho_had_audit_ip = 0,
  'ALTER TABLE admin_audit_log ADD COLUMN ip_address VARCHAR(45) NOT NULL DEFAULT ''''',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_had_audit_created := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'created_at'
);
SET @cho_ddl := IF(
  @cho_had_audit_created = 0,
  'ALTER TABLE admin_audit_log ADD COLUMN created_at VARCHAR(32) NOT NULL DEFAULT ''''',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- The three canonically defaultless columns are added with DEFAULT '' so a
-- populated table can be altered at all; the default is then removed, which is
-- metadata-only in MySQL 8 and touches no row. Conditional on the default still
-- existing, so a run that stopped between the two steps recovers here.
SET @cho_ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
      AND column_name = 'actor_email' AND COLUMN_DEFAULT IS NOT NULL) = 1,
  'ALTER TABLE admin_audit_log ALTER COLUMN actor_email DROP DEFAULT',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
      AND column_name = 'action' AND COLUMN_DEFAULT IS NOT NULL) = 1,
  'ALTER TABLE admin_audit_log ALTER COLUMN action DROP DEFAULT',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
      AND column_name = 'created_at' AND COLUMN_DEFAULT IS NOT NULL) = 1,
  'ALTER TABLE admin_audit_log ALTER COLUMN created_at DROP DEFAULT',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- id exists but the table has no primary key: add one, keeping every id value.
SET @cho_audit_pk_columns := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND index_name = 'PRIMARY'
);
SET @cho_ddl := IF(
  @cho_audit_pk_columns = 0,
  'ALTER TABLE admin_audit_log ADD PRIMARY KEY (id)',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- Normalise the column definition. MODIFY repeats AUTO_INCREMENT so widening an
-- existing auto-increment column never drops the attribute.
SET @cho_audit_id_column_type := (
  SELECT COLUMN_TYPE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'id'
);
SET @cho_audit_id_extra := (
  SELECT EXTRA FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'id'
);
SET @cho_audit_id_nullable := (
  SELECT IS_NULLABLE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'id'
);
SET @cho_ddl := IF(
  @cho_audit_id_column_type <> 'bigint unsigned'
  OR @cho_audit_id_nullable <> 'NO'
  OR @cho_audit_id_extra NOT LIKE '%auto_increment%',
  'ALTER TABLE admin_audit_log MODIFY COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT FIRST',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- ---------------------------------------------------------------------------
-- STAGE 4 - audit indexes: verify the DEFINITION, not just the name. An index
-- with the expected name but the wrong column, order, length or uniqueness is
-- dropped and recreated (an index holds no data, so no row is lost).
-- ---------------------------------------------------------------------------
SET @cho_created_idx_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'idx_admin_audit_created'
);
SET @cho_created_idx_ok := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'idx_admin_audit_created'
    AND column_name = 'created_at' AND non_unique = 1 AND sub_part IS NULL
    AND seq_in_index = 1
);
SET @cho_ddl := IF(
  @cho_created_idx_rows = 0,
  'ALTER TABLE admin_audit_log ADD KEY idx_admin_audit_created (created_at)',
  IF(
    @cho_created_idx_ok = 1 AND @cho_created_idx_rows = 1,
    'DO 0',
    'ALTER TABLE admin_audit_log DROP INDEX idx_admin_audit_created, ADD KEY idx_admin_audit_created (created_at)'
  )
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

SET @cho_target_idx_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'idx_admin_audit_target'
);
SET @cho_target_idx_ok := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'idx_admin_audit_target'
    AND column_name = 'target_email' AND non_unique = 1 AND sub_part IS NULL
    AND seq_in_index = 1
);
SET @cho_ddl := IF(
  @cho_target_idx_rows = 0,
  'ALTER TABLE admin_audit_log ADD KEY idx_admin_audit_target (target_email)',
  IF(
    @cho_target_idx_ok = 1 AND @cho_target_idx_rows = 1,
    'DO 0',
    'ALTER TABLE admin_audit_log DROP INDEX idx_admin_audit_target, ADD KEY idx_admin_audit_target (target_email)'
  )
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- ---------------------------------------------------------------------------
-- STAGE 5 - CHECK constraints: verify the DEFINITION, not only the name.
--   * missing             -> add
--   * same name, same rule -> leave alone (idempotent rerun)
--   * same name, other rule -> drop and re-add (CHECK clauses are metadata; the
--     table holds no rows in the constraint, the data was validated in stage 1,
--     and a stricter/looser leftover clause is exactly the silent drift this
--     step exists to remove)
--   * name used by a non-CHECK constraint -> stage 1 aborted before any DDL
-- ---------------------------------------------------------------------------
-- role must be admin or superadmin
SET @cho_role_check_exists := (
  SELECT COUNT(*) FROM information_schema.table_constraints
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND constraint_name = 'chk_admin_users_role' AND constraint_type = 'CHECK'
);
SET @cho_role_check_clause := (
  SELECT cc.CHECK_CLAUSE
  FROM information_schema.check_constraints cc
  JOIN information_schema.table_constraints tc
    ON tc.constraint_schema = cc.constraint_schema
   AND tc.constraint_name = cc.constraint_name
   AND tc.constraint_type = 'CHECK'
  WHERE cc.constraint_schema = DATABASE() AND tc.table_name = 'admin_users'
    AND cc.constraint_name = 'chk_admin_users_role'
  LIMIT 1
);
-- Normalise the stored clause (charset introducers, quotes, backticks,
-- parentheses, backslashes and spacing differ between MySQL 8.0 and 8.4).
SET @cho_role_check_norm := IFNULL(
  REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(@cho_role_check_clause),
    '_utf8mb4', ''), '`', ''), '\\', ''), '''', ''), '"', ''), '(', ''), ')', ''), ' ', ''),
  ''
);
SET @cho_ddl := CASE
  WHEN @cho_role_check_exists = 0 THEN 'ALTER TABLE admin_users ADD CONSTRAINT chk_admin_users_role CHECK (role IN (''admin'', ''superadmin''))'
  WHEN @cho_role_check_norm = 'roleinadmin,superadmin' THEN 'DO 0'
  ELSE 'ALTER TABLE admin_users DROP CHECK chk_admin_users_role, ADD CONSTRAINT chk_admin_users_role CHECK (role IN (''admin'', ''superadmin''))'
END;
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- is_active must be 0 or 1
SET @cho_active_check_exists := (
  SELECT COUNT(*) FROM information_schema.table_constraints
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND constraint_name = 'chk_admin_users_is_active' AND constraint_type = 'CHECK'
);
SET @cho_active_check_clause := (
  SELECT cc.CHECK_CLAUSE
  FROM information_schema.check_constraints cc
  JOIN information_schema.table_constraints tc
    ON tc.constraint_schema = cc.constraint_schema
   AND tc.constraint_name = cc.constraint_name
   AND tc.constraint_type = 'CHECK'
  WHERE cc.constraint_schema = DATABASE() AND tc.table_name = 'admin_users'
    AND cc.constraint_name = 'chk_admin_users_is_active'
  LIMIT 1
);
-- Normalise the stored clause (charset introducers, quotes, backticks,
-- parentheses, backslashes and spacing differ between MySQL 8.0 and 8.4).
SET @cho_active_check_norm := IFNULL(
  REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(@cho_active_check_clause),
    '_utf8mb4', ''), '`', ''), '\\', ''), '''', ''), '"', ''), '(', ''), ')', ''), ' ', ''),
  ''
);
SET @cho_ddl := CASE
  WHEN @cho_active_check_exists = 0 THEN 'ALTER TABLE admin_users ADD CONSTRAINT chk_admin_users_is_active CHECK (is_active IN (0, 1))'
  WHEN @cho_active_check_norm = 'is_activein0,1' THEN 'DO 0'
  ELSE 'ALTER TABLE admin_users DROP CHECK chk_admin_users_is_active, ADD CONSTRAINT chk_admin_users_is_active CHECK (is_active IN (0, 1))'
END;
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- must_change_password must be 0 or 1
SET @cho_must_change_check_exists := (
  SELECT COUNT(*) FROM information_schema.table_constraints
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND constraint_name = 'chk_admin_users_must_change_password' AND constraint_type = 'CHECK'
);
SET @cho_must_change_check_clause := (
  SELECT cc.CHECK_CLAUSE
  FROM information_schema.check_constraints cc
  JOIN information_schema.table_constraints tc
    ON tc.constraint_schema = cc.constraint_schema
   AND tc.constraint_name = cc.constraint_name
   AND tc.constraint_type = 'CHECK'
  WHERE cc.constraint_schema = DATABASE() AND tc.table_name = 'admin_users'
    AND cc.constraint_name = 'chk_admin_users_must_change_password'
  LIMIT 1
);
-- Normalise the stored clause (charset introducers, quotes, backticks,
-- parentheses, backslashes and spacing differ between MySQL 8.0 and 8.4).
SET @cho_must_change_check_norm := IFNULL(
  REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(@cho_must_change_check_clause),
    '_utf8mb4', ''), '`', ''), '\\', ''), '''', ''), '"', ''), '(', ''), ')', ''), ' ', ''),
  ''
);
SET @cho_ddl := CASE
  WHEN @cho_must_change_check_exists = 0 THEN 'ALTER TABLE admin_users ADD CONSTRAINT chk_admin_users_must_change_password CHECK (must_change_password IN (0, 1))'
  WHEN @cho_must_change_check_norm = 'must_change_passwordin0,1' THEN 'DO 0'
  ELSE 'ALTER TABLE admin_users DROP CHECK chk_admin_users_must_change_password, ADD CONSTRAINT chk_admin_users_must_change_password CHECK (must_change_password IN (0, 1))'
END;
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- ---------------------------------------------------------------------------
-- STAGE 6 - post-conditions. Proves the run actually produced the target shape
-- (a statement skipped with --force fails here instead of passing silently).
-- ---------------------------------------------------------------------------
SET @cho_final_users_cols := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND column_name IN ('role', 'full_name', 'username', 'is_active',
                        'must_change_password', 'last_login_at')
);
SET @cho_final_audit_cols := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND column_name IN ('id', 'actor_email', 'action', 'target_email',
                        'details', 'ip_address', 'created_at')
);
SET @cho_final_id_type := (
  SELECT COLUMN_TYPE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'id'
);
SET @cho_final_id_extra := (
  SELECT EXTRA FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'id'
);
SET @cho_final_id_nullable := (
  SELECT IS_NULLABLE FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log' AND column_name = 'id'
);
SET @cho_final_pk := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'PRIMARY' AND column_name = 'id'
);
-- The primary key must consist of id alone: exactly one statistics row for
-- PRIMARY, and that row is id in position 1.
SET @cho_final_pk_columns := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'PRIMARY'
);
SET @cho_final_pk_is_id := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'PRIMARY' AND column_name = 'id' AND seq_in_index = 1
);
SET @cho_final_pk_ok := IF(@cho_final_pk_columns = 1 AND @cho_final_pk_is_id = 1, 1, 0);
SET @cho_final_created_idx := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'idx_admin_audit_created' AND column_name = 'created_at'
    AND non_unique = 1 AND sub_part IS NULL AND seq_in_index = 1
);
SET @cho_final_target_idx := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
    AND index_name = 'idx_admin_audit_target' AND column_name = 'target_email'
    AND non_unique = 1 AND sub_part IS NULL AND seq_in_index = 1
);
SET @cho_post_bad_audit_actor_email := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_actor_email FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''actor_email'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 254 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NULL)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_action := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_action FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''action'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 32 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NULL)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_target_email := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_target_email FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''target_email'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 254 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NOT NULL AND CHAR_LENGTH(COLUMN_DEFAULT) = 0)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_details := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_details FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''details'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 500 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NOT NULL AND CHAR_LENGTH(COLUMN_DEFAULT) = 0)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_ip_address := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_ip_address FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''ip_address'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 45 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NOT NULL AND CHAR_LENGTH(COLUMN_DEFAULT) = 0)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_created_at := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_created_at FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''created_at'' AND NOT (DATA_TYPE = ''varchar'' AND CHARACTER_MAXIMUM_LENGTH >= 32 AND IS_NULLABLE = ''NO'' AND COLUMN_DEFAULT IS NULL)',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_table_collation := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_table_collation FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND TABLE_COLLATION <> ''utf8mb4_0900_ai_ci''',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_actor_email_charset := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_actor_email_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''actor_email'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_action_charset := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_action_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''action'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_target_email_charset := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_target_email_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''target_email'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_details_charset := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_details_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''details'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_ip_address_charset := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_ip_address_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''ip_address'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_post_bad_audit_created_at_charset := 0;
SET @cho_sql := IF(
  @cho_final_audit_cols = 7,
  'SELECT COUNT(*) INTO @cho_post_bad_audit_created_at_charset FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ''admin_audit_log'' AND column_name = ''created_at'' AND NOT (CHARACTER_SET_NAME = ''utf8mb4'' AND COLLATION_NAME = ''utf8mb4_0900_ai_ci'')',
  'DO 0'
);
PREPARE cho_count FROM @cho_sql;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @cho_final_checks := (
  SELECT COUNT(*) FROM information_schema.table_constraints
  WHERE table_schema = DATABASE() AND table_name = 'admin_users'
    AND constraint_name IN ('chk_admin_users_role', 'chk_admin_users_is_active',
                            'chk_admin_users_must_change_password')
    AND constraint_type = 'CHECK'
);

-- Recompute the constraint clauses now that stage 5 has run, so the checks
-- below verify the state that actually landed rather than the one read before.
SET @cho_role_check_clause := (
  SELECT cc.CHECK_CLAUSE
  FROM information_schema.check_constraints cc
  JOIN information_schema.table_constraints tc
    ON tc.constraint_schema = cc.constraint_schema
   AND tc.constraint_name = cc.constraint_name
   AND tc.constraint_type = 'CHECK'
  WHERE cc.constraint_schema = DATABASE() AND tc.table_name = 'admin_users'
    AND cc.constraint_name = 'chk_admin_users_role'
  LIMIT 1
);
SET @cho_role_check_norm := IFNULL(
  REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(@cho_role_check_clause),
    '_utf8mb4', ''), '`', ''), '\\', ''), '''', ''), '"', ''), '(', ''), ')', ''), ' ', ''),
  ''
);

SET @cho_active_check_clause := (
  SELECT cc.CHECK_CLAUSE
  FROM information_schema.check_constraints cc
  JOIN information_schema.table_constraints tc
    ON tc.constraint_schema = cc.constraint_schema
   AND tc.constraint_name = cc.constraint_name
   AND tc.constraint_type = 'CHECK'
  WHERE cc.constraint_schema = DATABASE() AND tc.table_name = 'admin_users'
    AND cc.constraint_name = 'chk_admin_users_is_active'
  LIMIT 1
);
SET @cho_active_check_norm := IFNULL(
  REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(@cho_active_check_clause),
    '_utf8mb4', ''), '`', ''), '\\', ''), '''', ''), '"', ''), '(', ''), ')', ''), ' ', ''),
  ''
);

SET @cho_must_change_check_clause := (
  SELECT cc.CHECK_CLAUSE
  FROM information_schema.check_constraints cc
  JOIN information_schema.table_constraints tc
    ON tc.constraint_schema = cc.constraint_schema
   AND tc.constraint_name = cc.constraint_name
   AND tc.constraint_type = 'CHECK'
  WHERE cc.constraint_schema = DATABASE() AND tc.table_name = 'admin_users'
    AND cc.constraint_name = 'chk_admin_users_must_change_password'
  LIMIT 1
);
SET @cho_must_change_check_norm := IFNULL(
  REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(@cho_must_change_check_clause),
    '_utf8mb4', ''), '`', ''), '\\', ''), '''', ''), '"', ''), '(', ''), ')', ''), ' ', ''),
  ''
);

SET @cho_final_checks_ok := IF(
  @cho_final_checks = 3
  AND @cho_role_check_norm = 'roleinadmin,superadmin'
  AND @cho_active_check_norm = 'is_activein0,1'
  AND @cho_must_change_check_norm = 'must_change_passwordin0,1',
  1, 0
);

DROP TEMPORARY TABLE IF EXISTS `cho_admin_migration_postcheck`;
CREATE TEMPORARY TABLE `cho_admin_migration_postcheck` (
  `assertion` VARCHAR(128) NOT NULL,
  PRIMARY KEY (`assertion`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES
  ('admin_users_columns_incomplete__rerun_migration'),
  ('admin_audit_log_columns_incomplete__rerun_migration'),
  ('admin_audit_log_id_is_not_bigint_unsigned__fix_manually'),
  ('admin_audit_log_id_is_not_auto_increment__fix_manually'),
  ('admin_audit_log_primary_key_incomplete__fix_manually'),
  ('admin_audit_log_id_nullable_or_pk__fix_manually'),
  ('admin_audit_log_actor_email_definition_incompatible__post'),
  ('admin_audit_log_action_definition_incompatible__post'),
  ('admin_audit_log_target_email_definition_incompatible__post'),
  ('admin_audit_log_details_definition_incompatible__post'),
  ('admin_audit_log_ip_address_definition_incompatible__post'),
  ('admin_audit_log_created_at_definition_incompatible__post'),
  ('admin_audit_log_actor_email_charset_incorrect__post'),
  ('admin_audit_log_action_charset_incorrect__post'),
  ('admin_audit_log_target_email_charset_incorrect__post'),
  ('admin_audit_log_details_charset_incorrect__post'),
  ('admin_audit_log_ip_address_charset_incorrect__post'),
  ('admin_audit_log_created_at_charset_incorrect__post'),
  ('admin_audit_log_table_collation_not_canonical__post'),
  ('admin_audit_created_index_incomplete__rerun_migration'),
  ('admin_audit_target_index_incomplete__rerun_migration'),
  ('admin_users_check_constraints_incomplete__rerun_migration');

SET @cho_sql := IF(
  @cho_final_users_cols <> 6,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_users_columns_incomplete__rerun_migration'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_final_audit_cols <> 7,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_columns_incomplete__rerun_migration'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_final_id_type <> 'bigint unsigned',
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_id_is_not_bigint_unsigned__fix_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_final_id_extra NOT LIKE '%auto_increment%',
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_id_is_not_auto_increment__fix_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_final_id_nullable <> 'NO',
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_id_nullable_or_pk__fix_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_final_pk_ok = 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_primary_key_incomplete__fix_manually'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_final_created_idx <> 1,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_created_index_incomplete__rerun_migration'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_final_target_idx <> 1,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_target_index_incomplete__rerun_migration'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SET @cho_sql := IF(
  @cho_post_bad_audit_actor_email > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_actor_email_definition_incompatible__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_action > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_action_definition_incompatible__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_target_email > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_target_email_definition_incompatible__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_details > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_details_definition_incompatible__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_ip_address > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_ip_address_definition_incompatible__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_created_at > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_created_at_definition_incompatible__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_table_collation > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_table_collation_not_canonical__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_actor_email_charset > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_actor_email_charset_incorrect__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_action_charset > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_action_charset_incorrect__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_target_email_charset > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_target_email_charset_incorrect__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_details_charset > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_details_charset_incorrect__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_ip_address_charset > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_ip_address_charset_incorrect__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_post_bad_audit_created_at_charset > 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_audit_log_created_at_charset_incorrect__post'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_sql := IF(
  @cho_final_checks_ok = 0,
  'INSERT INTO `cho_admin_migration_postcheck` (`assertion`) VALUES (''admin_users_check_constraints_incomplete__rerun_migration'')',
  'DO 0'
);
PREPARE cho_guard FROM @cho_sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

DROP TEMPORARY TABLE IF EXISTS `cho_admin_migration_postcheck`;

-- ---------------------------------------------------------------------------
-- Result: the migration completed without aborting.
-- ---------------------------------------------------------------------------
SELECT
  'OK' AS result,
  'admin account management migration applied' AS message,
  @cho_final_users_cols AS admin_users_columns,
  @cho_final_audit_cols AS admin_audit_log_columns,
  @cho_final_id_type AS audit_id_type,
  @cho_final_checks AS admin_users_check_constraints,
  (SELECT COUNT(*) FROM admin_users) AS admin_accounts,
  (SELECT COUNT(*) FROM admin_users WHERE role = 'superadmin') AS superadmins,
  (SELECT COUNT(*) FROM admin_audit_log) AS audit_rows;

-- Post-run verification (run manually, prints PASS/FAIL per object):
--   SELECT 'admin_users columns' AS check_name,
--          IF(COUNT(*) = 6, 'PASS', 'FAIL') AS result
--   FROM information_schema.columns
--   WHERE table_schema = DATABASE() AND table_name = 'admin_users'
--     AND column_name IN ('role','full_name','username','is_active',
--                         'must_change_password','last_login_at');
--   SELECT 'audit id' AS check_name,
--          IF(COUNT(*) = 1, 'PASS', 'FAIL') AS result
--   FROM information_schema.columns
--   WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
--     AND column_name = 'id' AND COLUMN_TYPE = 'bigint unsigned'
--     AND IS_NULLABLE = 'NO' AND EXTRA LIKE '%auto_increment%';
--   SELECT 'audit pk' AS check_name, IF(COUNT(*) = 1, 'PASS', 'FAIL') AS result
--   FROM information_schema.statistics
--   WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
--     AND index_name = 'PRIMARY' AND column_name = 'id';
--   SELECT index_name, column_name, non_unique, sub_part,
--          IF(COUNT(*) = 1 AND MAX(column_name) = 'created_at', 'PASS', 'FAIL') AS result
--   FROM information_schema.statistics
--   WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
--     AND index_name = 'idx_admin_audit_created';
--   SELECT index_name, column_name, non_unique, sub_part,
--          IF(COUNT(*) = 1 AND MAX(column_name) = 'target_email', 'PASS', 'FAIL') AS result
--   FROM information_schema.statistics
--   WHERE table_schema = DATABASE() AND table_name = 'admin_audit_log'
--     AND index_name = 'idx_admin_audit_target';
