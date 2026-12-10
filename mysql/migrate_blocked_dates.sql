-- Additive migration: the `blocked_dates` table (admin closure dates).
--
-- WHY
--   mysql/schema.sql has always contained this table, but there was no upgrade
--   migration for existing databases and the application created it at runtime
--   (src/lib/blocked-dates.ts), which needs CREATE privilege for a web request.
--
-- APPLY (DBA account, never the application account)
--   mysql -h <host> -u <dba_user> -p <database> < ./mysql/migrate_blocked_dates.sql
--   (no --force: the run must stop at the first failed assertion)
--
-- WHAT IT DOES
--   * creates the table with the exact definition from schema.sql when it is
--     absent
--   * when the table already exists, verifies it and reports the exact
--     discrepancy instead of changing it
--   * no row is read into a new value, no row is rewritten, no table or column
--     is dropped, no column is widened or narrowed
--
-- VALIDATION
--     table    storage engine, table collation
--     columns  data type, exact length, nullability, character set, collation,
--              EXTRA, GENERATION_EXPRESSION, and the default in three distinct
--              states
--     key      exactly one PRIMARY row, on blocked_date, position 1, unique,
--              no prefix, BTREE, ascending, visible
--     data     the longest stored note must fit the canonical 160 characters;
--              the column is never shrunk and no note is truncated
--
--   DEFAULTS: INFORMATION_SCHEMA.COLUMNS.COLUMN_DEFAULT reports NULL both for a
--   column with no default clause and for an explicit DEFAULT NULL, so this
--   migration requires EQUIVALENT EFFECTIVE DEFAULT METADATA rather than
--   DDL-clause fidelity. It does NOT treat NULL as equal to ''. The empty-string
--   defaults on `note` and `created_by` require
--   `COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = ''`, because a NULL
--   column would make the comparison UNKNOWN and slip past a WHERE filter.
--
--   MISSING `note`: if the column is absent the run stops with
--   blocked_dates_note_missing__add_column_or_recreate_table BEFORE the data
--   check reads it. If it is present with an incompatible definition the run
--   stops with blocked_dates_note_definition_incompatible. The length check
--   only runs when the column exists and matches, so it can never raise an
--   unknown-column error.
--
-- SAFETY
--   * re-runnable: the second run performs no DDL
--   * a structurally incompatible table STOPS the run with a named assertion;
--     nothing is silently altered
--   * MySQL 8.0 only (the canonical collation utf8mb4_0900_ai_ci does not exist
--     on MariaDB); no stored procedures, no persistent helper tables, no
--     session SQL mode changes, no `mysql --force`
--   * MySQL DDL is not transactional: an interrupted run leaves whatever
--     completed and the next run continues from there
--
-- PRIVILEGES
--   SELECT, CREATE. No INSERT/UPDATE/DELETE on any application table, no DROP,
--   and no temporary-table privilege: the migration creates no temporary object.
--
-- VERIFY
--   node scripts/verify-production-schema.mjs   (read-only, same expectations)
--
-- ROLLBACK
--   No rollback statement is provided: dropping the table would discard the
--   administrator's closure notes. Restore from the pre-migration dump instead.

SET NAMES utf8mb4;

-- ---------------------------------------------------------------------------
-- Assertion mechanism. A failing check executes a statement that references a
-- column name which does not exist, so MySQL aborts the run with
--   ERROR 1054 (42S22): Unknown column '<assertion_name>' in 'field list'
-- and the assertion name itself is the diagnostic. It needs no temporary table,
-- no stored procedure, no extra privilege and creates no schema object.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- STAGE 1 - server preconditions (no schema change)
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
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates'
);

-- ---------------------------------------------------------------------------
-- STAGE 2 - create the table only when it is absent.
-- ---------------------------------------------------------------------------
SET @cho_ddl := IF(
  @cho_has_table = 0,
  'CREATE TABLE blocked_dates (
     blocked_date VARCHAR(10) NOT NULL,
     note VARCHAR(160) NOT NULL DEFAULT '''',
     created_at VARCHAR(32) NOT NULL,
     created_by VARCHAR(254) NOT NULL DEFAULT '''',
     PRIMARY KEY (blocked_date)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci',
  'DO 0'
);
PREPARE cho_stmt FROM @cho_ddl;
EXECUTE cho_stmt;
DEALLOCATE PREPARE cho_stmt;

-- ---------------------------------------------------------------------------
-- STAGE 3 - validate the table that is now present, whoever created it.
-- ---------------------------------------------------------------------------
SET @cho_engine := (
  SELECT ENGINE FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates'
);
SET @sql := IF(
  UPPER(IFNULL(@cho_engine, '')) <> 'INNODB',
  'SELECT `blocked_dates_is_not_innodb__fix_storage_engine` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_collation := (
  SELECT TABLE_COLLATION FROM information_schema.tables
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates'
);
SET @sql := IF(
  IFNULL(@cho_collation, '') <> 'utf8mb4_0900_ai_ci',
  'SELECT `blocked_dates_collation_incompatible__convert_manually` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_has_blocked_date := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'blocked_date'
);
SELECT COUNT(*) INTO @cho_bad_blocked_date
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'blocked_date'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 10 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_blocked_date > 0,
  'SELECT `blocked_dates_blocked_date_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_has_note := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'note'
);
SELECT COUNT(*) INTO @cho_bad_note
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'note'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 160 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_note > 0,
  'SELECT `blocked_dates_note_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_has_created_at := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'created_at'
);
SELECT COUNT(*) INTO @cho_bad_created_at
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'created_at'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 32 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_created_at > 0,
  'SELECT `blocked_dates_created_at_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_has_created_by := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'created_by'
);
SELECT COUNT(*) INTO @cho_bad_created_by
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND column_name = 'created_by'
  AND NOT (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 254 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = '');
SET @sql := IF(
  @cho_bad_created_by > 0,
  'SELECT `blocked_dates_created_by_definition_incompatible` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @sql := IF(
  @cho_has_note = 0,
  'SELECT `blocked_dates_note_missing__add_column_or_recreate_table` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

-- ---------------------------------------------------------------------------
-- STAGE 4 - primary key and stored data.
-- ---------------------------------------------------------------------------
SET @cho_pk_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND index_name = 'PRIMARY'
);
SELECT COUNT(*) INTO @cho_pk_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'blocked_dates'
  AND index_name = 'PRIMARY' AND column_name = 'blocked_date' AND seq_in_index = 1
  AND non_unique = 0 AND sub_part IS NULL AND index_type = 'BTREE'
  AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  NOT (@cho_pk_rows = 1 AND @cho_pk_ok = 1),
  'SELECT `blocked_dates_primary_key_incompatible__fix_manually` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
-- Read-only data check. It runs only when `note` exists AND matches the
-- canonical definition; a missing column stopped the run above, and an
-- incompatible one stopped it in stage 3. A note longer than the canonical 160
-- characters means the column is wider than the schema allows: the migration
-- never shrinks it and never truncates data, it reports the discrepancy.
SET @cho_max_note := 0;

SET @cho_ddl := IF(
  @cho_has_note = 1 AND @cho_bad_note = 0,
  'SELECT IFNULL(MAX(CHAR_LENGTH(note)), 0) INTO @cho_max_note FROM blocked_dates',
  'DO 0'
);
PREPARE cho_count FROM @cho_ddl;
EXECUTE cho_count;
DEALLOCATE PREPARE cho_count;
SET @sql := IF(
  @cho_max_note > 160,
  'SELECT `blocked_dates_note_longer_than_160__inspect_before_migrating` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

-- ---------------------------------------------------------------------------
-- STAGE 5 - independent postconditions, re-read from information_schema.
-- ---------------------------------------------------------------------------
SET @cho_final_column_count := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates'
    AND column_name IN ('blocked_date', 'note', 'created_at', 'created_by')
);
SET @sql := IF(
  @cho_final_column_count <> 4,
  'SELECT `blocked_dates_table_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SELECT COUNT(*) INTO @cho_final_bad_columns
FROM information_schema.columns
WHERE table_schema = DATABASE() AND table_name = 'blocked_dates'
  AND column_name IN ('blocked_date', 'note', 'created_at', 'created_by')
  AND NOT (
    (column_name = 'blocked_date' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 10 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'note' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 160 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'created_at' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 32 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
    OR (column_name = 'created_by' AND (DATA_TYPE = 'varchar' AND CHARACTER_MAXIMUM_LENGTH = 254 AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NOT NULL AND BINARY COLUMN_DEFAULT = '' AND CHARACTER_SET_NAME = 'utf8mb4' AND COLLATION_NAME = 'utf8mb4_0900_ai_ci' AND EXTRA = '' AND GENERATION_EXPRESSION = ''))
  );
SET @sql := IF(
  @cho_final_bad_columns > 0,
  'SELECT `blocked_dates_table_incomplete__rerun_migration` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;
SET @cho_final_pk_rows := (
  SELECT COUNT(*) FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'blocked_dates' AND index_name = 'PRIMARY'
);
SELECT COUNT(*) INTO @cho_final_pk_ok
FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = 'blocked_dates'
  AND index_name = 'PRIMARY' AND column_name = 'blocked_date' AND seq_in_index = 1
  AND non_unique = 0 AND sub_part IS NULL AND index_type = 'BTREE'
  AND collation = 'A' AND is_visible = 'YES';
SET @sql := IF(
  NOT (@cho_final_pk_rows = 1 AND @cho_final_pk_ok = 1),
  'SELECT `blocked_dates_primary_key_incompatible__fix_manually` FROM information_schema.tables LIMIT 0',
  'DO 0'
);
PREPARE cho_guard FROM @sql;
EXECUTE cho_guard;
DEALLOCATE PREPARE cho_guard;

SELECT
  'OK' AS result,
  'blocked_dates matches mysql/schema.sql' AS message,
  @cho_version AS server_version,
  @cho_engine AS storage_engine,
  @cho_collation AS table_collation,
  @cho_max_note AS longest_note;
