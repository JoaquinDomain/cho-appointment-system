# CHO Laboratory Appointment System — Architecture

Companion to `SYSTEM_CONTEXT.md` (facts, versions, API table) and
`PRODUCTION_ENVIRONMENT_INVENTORY.md` (what is verified on the server).

Everything below is derived from this checkout (`4daa82b` + uncommitted superadmin work)
and, where marked, from the live production surface. The uncommitted feature is drawn
with a dashed border: **it is not deployed**.

---

## 1. Application architecture

```mermaid
flowchart TB
  subgraph Browser
    P["Patient UI<br/>AppointmentForm 1069 lines<br/>DatePicker, TurnstileWidget, ConfirmationQRCode"]
    A["Staff UI<br/>AdminApp 307 lines<br/>AdminDashboard 1409 lines"]
    S["Superadmin UI (dashed)<br/>AdminManagement 936 lines<br/>ChangePasswordModal"]
    A -.->|role === superadmin| S
  end

  subgraph Next["Next.js 16 App Router (one build, one origin)"]
    L["SSR / RSC<br/>app/layout.tsx · app/page.tsx · app/admin/page.tsx · app/privacy-policy/page.tsx"]
    M["src/proxy.ts (middleware)<br/>default-deny /api/*"]
    R["Route handlers (18)<br/>src/app/api/**/route.ts"]
    V["Domain<br/>lib/validation.ts · lib/types.ts<br/>lib/dates/holidays.ts · lib/quota-count.ts"]
    B["Capacity & closure<br/>lib/test-capacities.ts<br/>lib/blocked-dates.ts · lib/quota-rows.ts"]
    AU["Auth<br/>lib/auth/session.ts · password.ts<br/>admin-accounts.ts (dashed) · password-policy.ts (dashed)"]
    SEC["Security<br/>lib/security/rate-limit.ts<br/>turnstile.ts · origin.ts (dashed)"]
    D["Data access<br/>lib/db/mysql.ts<br/>pool · dbQuery · dbFirst · dbRun · dbTransaction"]
  end

  subgraph External["External"]
    T["Cloudflare Turnstile<br/>widget + siteverify"]
  end

  DB[("MySQL 8.0<br/>bcho_lab_appointment<br/>6 tables")]

  P --> L
  A --> L
  S --> L
  L --> M --> R
  R --> AU
  R --> SEC
  R --> V
  R --> B
  R --> D
  B --> D
  AU --> D
  D --> DB
  P <-->|"script + fetch"| T
  R <-->|"siteverify"| T
```

Layering rules the code actually follows:

- `lib/db/*` is **server-only**. No client component imports it; credentials never enter
  the bundle.
- `lib/types.ts`, `lib/dates/holidays.ts` and `lib/patient-site-url.ts` are **pure** and are
  imported by both the browser and the server — the catalogue, holiday list and URL rules
  therefore cannot drift between the two sides.
- Route handlers are thin: auth → rate limit → validation → business rule → SQL → JSON.
  There is no service layer and no ORM; the domain rules live in `validation.ts`,
  `test-capacities.ts`, `blocked-dates.ts`, `quota-count.ts`.

---

## 2. HTTP request flow (patient booking page)

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant N as nginx 1.20.1 (verified)
  participant X as Next.js (proxy.ts)
  participant H as Route handler
  participant DB as MySQL

  B->>N: GET / (TLS, wildcard cert)
  N->>X: proxy to 127.0.0.1:3000 (documented)
  X-->>B: HTML + RSC + static chunks + security headers
  B->>N: GET /api/blocked-dates
  N->>X: allowed (public allowlist)
  X->>H: GET handler
  H->>DB: SELECT blocked_date, note
  DB-->>H: rows
  H-->>B: { blocked: [...] } no-store
  B->>N: GET /api/quotas?date=YYYY-MM-DD
  X->>H: GET handler
  H->>DB: SELECT * FROM test_capacities
  H->>DB: SELECT selected_tests,status,source WHERE appointment_date=?
  H-->>B: counts, capacities, available, walkin*
  Note over B,X: Calendar enables only weekdays, non-holidays, unblocked dates with slots
```

Verified on production: `/` returns 200 with the repo's exact CSP/HSTS header set
(nginx 1.20.1 + `X-Powered-By: Next.js`), and both public endpoints answer without a
session.

---

## 3. Appointment submission flow (the only unauthenticated write)

```mermaid
flowchart TD
  A["POST /api/appointments<br/>JSON body"] --> B{"rate limit<br/>book:ip 10 / 10 min"}
  B -- exceeded --> B1["429 + Retry-After"]
  B -- ok --> C{"TURNSTILE_SECRET_KEY set?"}
  C -- "no (production)" --> C1["503 fail closed"]
  C -- "yes" --> D{"token present?"}
  D -- "token" --> E["verifyTurnstile → siteverify"]
  D -- "no token, turnstileUnavailable:true" --> F{"honeypot empty<br/>AND fill ≥4s <6h<br/>AND unverified ip <3/h"}
  F -- fail --> E1["403 human verification failed"]
  F -- pass --> G
  E -- invalid --> E1
  E -- valid --> G["validateAppointmentInput"]
  G -- errors --> G1["400 + details[]"]
  G -- ok --> H{"getDateBlockNote(date)"}
  H -- blocked --> H1["409 date unavailable + admin note"]
  H -- "lookup error" --> H2["500 fail closed"]
  H -- null --> I["ensureTestCapacitiesTable()"]
  I --> J["dbTransaction READ COMMITTED"]
  J --> K["SELECT caps FOR UPDATE<br/>ORDER BY test_label"]
  K --> L["SELECT appointments<br/>WHERE date = ? FOR UPDATE"]
  L --> M{"per test: booked < capacity?"}
  M -- no --> M1["400 slots full (no insert)"]
  M -- yes --> N["INSERT status=pending source=online"]
  N --> O["COMMIT → 201 {success,id}"]
  M1 --> P["ROLLBACK"]
  J -.->|deadlock / lock timeout| Q["retry ≤3, 25/50/75 ms"]
  Q --> J
```

Why the locks are ordered that way: sorting capacity rows by label gives every
transaction the same lock order (no lock-cycle between two bookings that share tests), and
`READ COMMITTED` avoids InnoDB gap locks on a date with no bookings yet.

---

## 4. Capacity enforcement model

```mermaid
flowchart LR
  subgraph Config["test_capacities (defaults per test)"]
    C1["max_online_capacity"]
    C2["max_walkin_capacity"]
  end
  subgraph Override["test_capacity_overrides (one test, one date)"]
    O1["max_online_capacity"]
    O2["max_walkin_capacity"]
  end
  O1 -->|"wins when a row exists"| R1e
  O2 -->|"wins when a row exists"| R2e
  C1 -->|"fallback"| R1e["effective online"]
  C2 -->|"fallback"| R2e["effective walk-in"]
  subgraph Rows["appointments WHERE appointment_date = D"]
    A1["online, not cancelled"]
    A2["walkin, not cancelled"]
    A3["cancelled → ignored"]
    A4["legacy: no source → online"]
    A5["legacy: no status → counts"]
  end
  R1e --> ON["available_online = max(0, effective − count(A1))"]
  R2e --> WK["available_walkin = max(0, effective − count(A2))"]
  A1 --> ON
  A2 --> WK
  ON --> U1["patient calendar + submit gate"]
  WK --> U2["walk-in modal gate"]
```

- Capacity is independent **per test and per date**: `test_capacity_overrides` wins when a row exists, otherwise the test default applies. Changing one (test, date) touches nothing else.
- Only `cancelled` frees a slot.
- Admin edits re-run the same checks: a date move or an added test must fit, restoring a cancelled row must fit, patient-info edits never need capacity.
- Reducing capacity below the current count is permitted; availability clamps at 0.
- Online booking and walk-in registration enforce the same way: one `READ COMMITTED`
  transaction that locks the capacity rows (defaults, then that date's overrides) before
  counting and inserting, so neither can oversell and neither can interleave with a
  capacity edit.

---

## 5. Authentication and session flow

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant L as POST /api/admin/login
  participant S as lib/auth/session.ts
  participant DB as MySQL

  B->>L: {identifier, password}
  L->>L: rate limit ip 10/10min, then identifier fails 5/15min
  L->>DB: SELECT ... WHERE email = ? OR username = ?
  alt account missing
    L->>L: verifyAgainstDummy  (timing equalisation)
    L->>L: recordRateLimit(failKey)
    L-->>B: 401 invalid credentials
  else wrong password / inactive
    L->>L: recordRateLimit(failKey)
    L-->>B: 401 invalid credentials
  else valid
    L->>S: createSession(email)
    S->>DB: INSERT admin_sessions(token_hash, expires_at=+7d, created_at)
    S-->>L: raw token
    L->>DB: UPDATE admin_users.last_login_at
    L-->>B: 200 {email, fullName, username, role, mustChangePassword}<br/>Set-Cookie cho_admin_session=…; HttpOnly; Secure; SameSite=Lax
  end

  Note over B,DB: every later request
  B->>DB: cookie → requireAdmin()
  DB-->>B: session row + account row (role, is_active, must_change_password)
```

Session lifecycle:

- Sliding: extended only when < 48 h remain; hard stop at 30 days from creation.
- Revoked on: logout, deactivation, password reset by superadmin, own password change.
- `must_change_password` blocks everything except `/api/admin/me` and change-password.

---

## 6. Authorization layers

```mermaid
flowchart TD
  REQ["Request to /api/…"] --> MW{"proxy.ts<br/>is path+method in the 5-entry<br/>public allowlist?"}
  MW -- yes --> H
  MW -- no --> SESS{"hasValidSession<br/>token hash + not expired + created < 30d"}
  SESS -- no --> R401["401 Unauthorized"]
  SESS -- yes --> H["Route handler"]
  H --> RA["requireAdmin<br/>loads account, checks is_active,<br/>blocks must_change_password"]
  RA -- fail --> R401b["401 / 403"]
  RA -- ok --> RS{"route needs superadmin?"}
  RS -- yes --> RSC["requireSuperadmin"]
  RSC -- fail --> R403["403 Superadmin access required"]
  RS -- no --> BIZ["business logic"]
  RSC -- ok --> BIZ
```

Two independent layers on purpose: the middleware is a cheap deny for everything not
explicitly public, and each handler repeats the check because a handler can be reached in
tests or after a matcher change. Public allowlist: `POST /api/admin/login`,
`POST /api/admin/logout`, `GET /api/quotas`, `GET /api/blocked-dates`,
`POST /api/appointments`.

---

## 7. Database connection and transaction flow

```mermaid
sequenceDiagram
  autonumber
  participant H as Route handler
  participant M as lib/db/mysql.ts
  participant P as mysql2 pool (max 10)
  participant DB as MySQL

  H->>M: dbQuery(sql, params)
  M->>P: execute(sql, values)   // prepared statement, ? binding
  P->>DB: COM_STMT_EXECUTE
  DB-->>P: rows
  P-->>M: rows[]  (dateStrings: true, timezone Z)
  M-->>H: T[]

  H->>M: dbTransaction(fn, {readCommitted:true})
  M->>P: getConnection()
  M->>DB: SET TRANSACTION ISOLATION LEVEL READ COMMITTED
  M->>DB: BEGIN
  H->>M: tx.query(... FOR UPDATE)
  H->>M: tx.run(INSERT/UPDATE)
  alt success
    M->>DB: COMMIT
  else throw
    M->>DB: ROLLBACK
  end
  M->>P: release()
```

Pool is created lazily and cached on `globalThis` so Next.js dev reloads reuse it.
Only the booking path uses transactions; every other handler runs single statements, which
MySQL treats as autocommit.

---

## 8. Superadmin account-management flow (uncommitted — not deployed)

```mermaid
sequenceDiagram
  autonumber
  participant SA as Superadmin
  participant API as /api/admin/users*
  participant AC as lib/auth/admin-accounts.ts
  participant DB as MySQL

  SA->>API: POST /api/admin/users {email, full_name, username, password}
  API->>API: requireSuperadmin → crossOriginRejection → 30/10min limit
  API->>API: reject body.role ; validate email/name/username/password(≥12)
  API->>AC: createAdminUser(actor, input, ip)
  AC->>DB: BEGIN
  AC->>DB: INSERT admin_users (role='admin', is_active=1, must_change=0)
  AC->>DB: INSERT admin_audit_log('admin.created', actor, target)
  AC->>DB: COMMIT
  API-->>SA: 201 {user}

  SA->>API: POST /api/admin/users/{email}/reset-password
  API->>AC: resetAdminPassword (refuses self)
  AC->>DB: BEGIN · SELECT … FOR UPDATE
  AC->>DB: UPDATE password_hash, must_change_password=1
  AC->>DB: DELETE FROM admin_sessions WHERE email=target
  AC->>DB: INSERT audit 'admin.password_reset'
  AC->>DB: COMMIT
  API-->>SA: 200 {temporaryPassword}  ← shown once, never logged

  SA->>API: PATCH /api/admin/users/{email} {is_active:false}
  API->>AC: updateAdminUser
  AC->>AC: refuse self-deactivation, refuse removing last active superadmin
  AC->>DB: UPDATE is_active=0 ; DELETE sessions ; INSERT audit
```

The audit insert is deliberately inside the same transaction and has no `catch`: a change
that cannot be logged does not commit.

Role escalation is impossible through HTTP: account creation hard-codes `'admin'`, and any
request containing a `role` field is rejected with 400. Only
`scripts/provision-superadmin.mjs` can create or promote a `superadmin`, using a MySQL
advisory lock (`GET_LOCK`) plus explicit one-run flags (`PROMOTE_EXISTING`,
`ALLOW_ADDITIONAL`, `RESET_PASSWORD`).

---

## 9. Check-in flow

```mermaid
flowchart TD
  Q["QR scan → POST /api/appointments/:id/check-in"] --> A["requireAdmin + 60/min"]
  A --> U{"valid UUID?"}
  U -- no --> U1["400"]
  U -- yes --> L["SELECT * FROM appointments WHERE id=?"]
  L -- none --> L1["404"]
  L --> C1{"checked_in_at set?"}
  C1 -- yes --> C2["409 already checked in + original timestamp"]
  C1 -- no --> C3{"status cancelled/completed?"}
  C3 -- yes --> C4["409 + record payload"]
  C3 -- no --> C5{"appointment_date > Manila today?"}
  C5 -- yes --> C6["409 not yet due"]
  C5 -- no --> W["UPDATE … SET checked_in_at=? WHERE id=? AND checked_in_at IS NULL"]
  W -- affectedRows 1 --> OK["200 checked_in_at"]
  W -- affectedRows 0 --> R["re-read → 409 already checked in (race loser)"]
```

The conditional `UPDATE` is what makes one-time use race-safe; the pre-reads exist only to
return a useful message.

---

## 10. Deployment flow (documented, not verified on the host)

```mermaid
flowchart LR
  DEV["Local checkout<br/>4daa82b + uncommitted work"] -->|commit| BR["feature branch"]
  BR -->|PR| MAIN["GitHub main<br/>origin/main = 4daa82b"]
  MAIN -->|"MITCS approved window"| STG["staging/release dir<br/>npm ci && npm run build"]
  STG -->|"release swap (MITCS)"| LIVE["live release dir<br/>/var/www/… (documented)"]
  LIVE -->|"systemctl restart<br/>cho-services-appointment.service"| SVC["Node on 127.0.0.1:3000"]
  SVC --> NGX["nginx 1.20.1 (verified)"]
  NGX --> PUB["https://cho-laboratory-services-appointment…"]
  MAIN -.->|"migrations (approved window)"| DB[("MySQL bcho_lab_appointment")]
  LIVE -.->|"runtime self-healing ALTER"| DB
  PUB -->|"npm run verify:deploy"| VER["headless verifier<br/>static assets + hydration + click a date"]
```

Two facts to keep in mind when planning any release:

1. The deployed build **does not contain** the uncommitted superadmin feature (proven by
   inspecting the served admin bundle). Publishing it requires commit → push → build →
   release swap, plus `mysql/migrate_admin_management.sql` on the database.
2. The superadmin migration is additive and safe to apply *before* the code, per
   `DEPLOY.md`; the previous release ignores the new columns and audit table.

---

## 11. Data ownership: who decides what

| Decision | Source of truth | Notes |
| --- | --- | --- |
| Test catalogue, labels, fasting flags | `src/lib/types.ts` (`TEST_CONFIG`) | Shared client+server; a test must exist here to be bookable |
| Default capacity seeds | `schema.sql` `INSERT IGNORE` **and** `ensureTestCapacitiesTable()` | Only seed missing rows; after that MySQL wins |
| Live capacity | `test_capacities` (default) + `test_capacity_overrides` (per test, per date) | Admin-managed; override wins, default is the fallback |
| Holiday / weekend closure | `src/lib/dates/holidays.ts` | Code, not DB; 2026 complete, 2027 partial |
| Ad-hoc closure | `blocked_dates` table | Admin-managed, per date |
| Facility list | `src/lib/types.ts` (`HEALTH_FACILITIES`) | Validated server-side |
| Appointment status | `appointments.status` | Transitions enforced in the route, not the DB |
| Staff identity / role | `admin_users` | Role change only via provisioning script |
| Session validity | `admin_sessions` + cookie | Hash only in DB |
| Patient site URL for the QR poster | build-time `NEXT_PUBLIC_PATIENT_SITE_URL` | Requires a rebuild to change |
