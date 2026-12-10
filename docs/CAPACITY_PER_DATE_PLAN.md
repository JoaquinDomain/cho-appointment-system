# Per-Date Laboratory Capacity — Migration and Compatibility Plan

Status: implemented in the worktree on `feature/superadmin-admin-management`, verified
locally. Not committed, not pushed, not deployed.

## 1. What changes

| Area | Before | After |
| --- | --- | --- |
| Capacity storage | `test_capacities` only, PK `test_label` | `test_capacities` = the default per test; `test_capacity_overrides` = optional per test **and** date |
| Effective capacity | the test row | `override(test, date) ?? default(test)` |
| Admin capacity editor | one global value per test; the date picker only changed the counts | the selected date decides which override is edited; a test without an override shows its default |
| Removing an override | not possible | `DELETE /api/admin/capacities` → the date falls back to the default |
| Admin appointment edit | free-form date/test change | a date or test change is checked exactly like a new booking (capacity + blocked dates) |
| Restoring a cancelled appointment | always allowed | re-checked against capacity |

Unchanged: patient booking, walk-in registration, check-in, status transitions, the
public quota API shape (fields were added, none removed), the audit trail, and every
existing appointment.

## 2. Data model

```sql
CREATE TABLE test_capacity_overrides (
  test_label VARCHAR(120) NOT NULL,
  appointment_date VARCHAR(10) NOT NULL,       -- YYYY-MM-DD
  max_online_capacity INT UNSIGNED NOT NULL,
  max_walkin_capacity INT UNSIGNED NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  updated_by VARCHAR(254) NOT NULL DEFAULT '',
  PRIMARY KEY (test_label, appointment_date),
  KEY idx_capacity_overrides_date (appointment_date),
  CHECK (max_online_capacity BETWEEN 0 AND 100000),
  CHECK (max_walkin_capacity BETWEEN 0 AND 100000),
  CHECK (CHAR_LENGTH(appointment_date) = 10)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
```

Resolution, used by booking, walk-in, the quota API and the admin snapshot:

```
effective(test, date) = override(test, date) ?? default(test)
available(test, date) = max(0, effective − counted(test, date))
counted                = non-cancelled appointments on that date whose selected_tests
                         contains the label and whose source matches the bucket
```

## 3. Migration

Files:

- `mysql/migrate_test_capacity_overrides.sql` — additive, idempotent (`CREATE TABLE IF NOT EXISTS`), no data statements.
- `mysql/schema.sql` — the same table for fresh installs.
- `src/lib/test-capacities.ts` — **read-only** availability check. The runtime never creates, alters or repairs `test_capacity_overrides`; the runtime account needs only SELECT/INSERT/UPDATE/DELETE for this feature. A missing table is reported as unavailable (HTTP 503 on per-date writes) and bookings keep using the test-level defaults.
- **Apply `migrate_test_capacity_overrides.sql` before enabling per-date capacity administration.** Until then the dashboard shows the "per-date capacity is unavailable" warning and every date uses its test default.

What it does **not** do:

- It does not copy, rewrite or delete a single row of `test_capacities` or `appointments`.
- It does not backfill overrides. A missing override means "use the default", so **every existing date keeps exactly the capacity it has today**.
- It does not require a maintenance window: the table is empty after the migration.

Rollback: `DROP TABLE test_capacity_overrides;` — defaults and appointments are untouched,
and the previous release ignores the table entirely.

## 4. Compatibility matrix

| Combination | Behaviour |
| --- | --- |
| Old code + new table | Table ignored. Capacity is the test default, as before. |
| New code + old database (no overrides table) | `ensureTestCapacityOverridesTable()` creates it when the DB user may `CREATE`. If creation is refused, the read path treats the table as empty and logs one warning: the app keeps serving on defaults (no booking outage). |
| New code + overrides present | Overrides apply on their date only. |
| Existing API clients (old cached JS) | `PATCH /api/admin/capacities` with `date` now writes an override — which is the new, intended semantics. Without `date` it still writes the default. Response fields were only added. |
| Existing E2E suites | Two capacity assertions that encoded the old global behaviour were rewritten to the new contract (see §7); no coverage was removed. |

## 5. Enforcement points and lock order

Every path that can consume or change capacity takes the same locks, in the same order,
inside one transaction:

1. `SELECT … FROM test_capacities WHERE test_label IN (…) ORDER BY test_label FOR UPDATE`
2. `SELECT … FROM test_capacity_overrides WHERE appointment_date = ? AND test_label IN (…) ORDER BY test_label FOR UPDATE`
3. `SELECT … FROM appointments WHERE appointment_date = ? FOR UPDATE`

Locking the **default row** even when an override exists gives every writer for a test one
serialisation point, so a per-date override cannot be edited concurrently with a booking
that is counting that test. `READ COMMITTED` keeps gap locks out of the empty-date case.

| Path | Transaction | Capacity check | Notes |
| --- | --- | --- | --- |
| `POST /api/appointments` | yes | online bucket | inserts only when the count is below capacity |
| `POST /api/admin/walkins` | yes | walk-in bucket | same helper, same order |
| `PUT /api/appointments/[id]` | yes | only for *added* load | a date move checks every target test; an in-place test change checks only the new labels; patient edits take no capacity locks |
| `PATCH /api/appointments/[id]` (restore) | yes | bucket of that row | `cancelled → pending/confirmed/completed` re-counts, excluding the row itself |
| `PATCH/DELETE /api/admin/capacities` | yes | — | locks the default row, then the override row |

A stale edit is detected by re-reading the row under lock after the capacity locks; if the
row changed in between the request is answered `409` ("changed by another request").

## 6. Admin edit policy (implemented now)

- Patient information (names, birthdate, contact, facility, YAKAP) — always editable.
- Date move — refused (`409`) when the target date is admin-blocked or has no free slot
  for every test the appointment carries.
- Test change in place — refused (`409`) when any **added** label is full on that date;
  removing a test is always allowed.
- Restoring a cancelled appointment — refused (`409`) when the date has no free slot.
- Cancelling — always allowed and releases the slot immediately.
- **No administrative override feature.** Bypassing capacity stays impossible for now; an
  explicit, reason-required, audited override is a separate, later decision.

## 7. Test plan

| Suite | Added | Total after change |
| --- | --- | --- |
| `security-tests/mysql-e2e.mjs` | 12 checks: edit into a full date (409 + row unchanged), edit into a blocked date (409), adding a full test (409), patient-info-only edit (200), valid move (200 + persisted), restore on a full date (409 + still cancelled), restore after a slot frees (200), concurrent edits into the last slot (exactly one wins) | 155 |
| `security-tests/capacity-e2e.mjs` | 9 checks: override shown in the admin snapshot with its default, another date unaffected, second-date override leaves the first alone, override deletion returns to default, public quota follows, three validation cases, walk-in respects the date override | 58 |
| `security-tests/audit-diagnostics.mjs` | rewritten §B/§F: per-date scope, override reporting, delete→default, missing-row fallback agreement, edit/restore rejection | diagnostic (PASS/FINDING list) |

Rewritten (not removed) assertions in `capacity-e2e.mjs`: the persistence check now reads
the override row instead of the default row; the "isolated per date" check now asserts the
default on a date without an override; the migration-idempotence check asserts both the
override and the untouched default.

## 8. Residual risks

1. Defaults are no longer editable from the admin UI (only overrides are). `PATCH` with
   `scope: "default"` still exists for operations; a UI control is a follow-up decision.
2. Per-date rows are per date only — there is no "apply to a date range" action. Setting a
   week of closures still means seven overrides (or blocking the dates).
3. The overrides table grows with the number of (test, date) pairs an admin actually sets.
   No pruning job exists; rows are tiny and only created on demand.
4. Existing appointments are never re-validated in bulk: reducing capacity below the
   current count is allowed, availability clamps at 0, and no appointment is touched.
