# Feature Traceability Matrix

Prepared 24 Oct 2026. **Updated 12 Nov 2026 by Akanksha (Member 04)** against `main` at `2faf3ec` (merge of PR #29) and
the open pull requests as they stood that day. **Rows CLD-01 to CLD-05 and CLD-07 to CLD-10, and the statuses of SYNC-04
and CON-10, were refreshed on 18 Nov 2026 against `main` at `ede7e2b`; every other row is as of 12 Nov (or as its owner
last updated it) and was not re-checked.** This branch was rebased and the CLD-02, CLD-07, CLD-09, CLD-10 rows and the
open-questions summary further corrected on 27 Nov 2026 by Afzal, per Anamika's review: PR #61 (restore drill) and PR
#58 (OQ-64) had both merged since the 18 Nov snapshot, and the register is now OQ-01 to OQ-66 with no gaps — these are
the only rows touched in that pass. Companion to [README.md](README.md). Chain: product requirement → feature
ID → owner → implementation location → acceptance criteria → test cases → verification status.

## 0. How to read this matrix

The 24 Oct version said the repository contained no code. That is no longer true. Each row now records what actually
exists, with file paths and test evidence. A feature's acceptance criteria and specified tests (the `T-<ID>-*` counts)
are still those in the owner's sheet (sections B and E); a specified test is not the same as a test file that exists.

**Status** (one per row):

| Status                      | Meaning                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Merged                      | The implementation named in the row is on `main`. It may still miss parts of the spec; the row says which.       |
| Merged (partial)            | Some of the feature is on `main`; named parts are missing or exist only in an open PR.                           |
| Open PR                     | The implementation exists only in an open pull request. It is **not** on `main` and must not be counted as done. |
| Partial (dev runtime)       | Screens and logic are on `main` but run on a labelled fake data layer until the sync client exists.              |
| Templates only              | Blank sheets, calculators or documents exist; the activity itself (fieldwork, pilot) has not happened.           |
| Not implemented             | Nothing in the repository or in an open PR.                                                                      |
| Blocked                     | Not implemented, and waiting on a named decision, external setup or another feature.                             |
| Outside the repository      | The deliverable is not code (for example a partner agreement); nothing here can verify it.                       |

**Verification** (what evidence exists, never more):

- **CI**: covered by tests that GitHub Actions ran and passed on `main` at `2faf3ec` (`check` runs every package's
  unit tests and the Console build; `android-bundle` resolves the gate app bundle). On 12 Nov CI ran **no SQL tests** on `main`;
  since PR #27 the `db-tests` job does.
- **Local SQL**: pgTAP suites run with `pnpm test:db` against the local Supabase stack (Docker) on 12 Nov 2026, in a
  rolled-back transaction. Not repeatable from CI until PR #27 merges (it merged on 12 Nov; the refreshed CLD rows cite `db-tests`).
- **Not verified**: no test evidence, or the evidence covers only part of the acceptance criteria. No row is verified
  against a hosted environment, a real device or real pilot data: none of those exists yet.

Evidence for the counts below: CI run on `2faf3ec` (`check`, `android-bundle`, `secret-scan`, `audit` all passed):
`packages/contracts` 78 tests, `packages/sync-rules` 21, `packages/domain` 109, `apps/gate` 238, `apps/console` 238.
Local SQL on `main` (12 Nov 2026): `base_schema` 53/53, `events_schema` 71/71, `ingest_events` 36/36, `conflicts` 28/28,
`open_sessions` 26/27 (1 TODO blocked on CLD-03), `event_parity` 27/37 (10 failing, see SYNC-01 and SYNC-02).

## 1. Matrix

| Requirement source | Feature ID | Feature | Owner | Status | Implementation on `main` | Open PR or branch | Test evidence | Verification |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Handbook shared contracts; PRD FR-04, FR-55 (event record) | SYNC-01 | Contracts package | Afzal | Merged | `packages/contracts/src/{events,money,uuid,version,reasonCodes,tariffs}.ts` (PR #8, #12, #13) | #20 (OQ-42 docs follow-up) | 4 unit files (78 tests); SQL/zod parity `supabase/tests/event_parity.test.sql` (T-IC01-C1) | CI (unit). Parity: Local SQL fails 10 of 37, because `0004` does not validate payload values |
| P0-12; PRD FR-44, FR-45 | SYNC-02 | Outbox and idempotent ingest | Afzal | Merged (partial) | `packages/sync-rules/src/{outbox,backoff,ingestResponse}.ts` (PR #18); `supabase/migrations/0004_ingest_events.sql` (PR #15); `0005_open_sessions.sql` (PR #16). The sheet's `connector.ts` and `0004_events_ingest.sql` names were not used | #26 and #30: two competing fixes for SQL payload validation (team decision pending; tracked as OQ-52 in #30) | `sync-rules` 21 unit tests; `ingest_events.test.sql`, `open_sessions.test.sql`, `scripts/test-db-concurrency.mjs` | CI (unit); Local SQL. Payload validation in SQL is missing on `main` |
| P0-12; PRD FR-44 | SYNC-03 | Download sync | Afzal | Partial | `packages/sync-rules/src/{schema.ts, versionGate.ts, pull.ts}`: `syncConfig()`, `getConfig()`, `VersionGate`, following the spec's own fallback (`docs/decisions/0001-sync-stack.md`: hand-rolled outbox, not PowerSync — no PowerSync account or staging project exists to run the spec's go/no-go spike against). Migration `0019_sync_config_cursors.sql` adds `updated_at` + a trigger to `facilities`, `zones`, `tariffs`, `passes`, `staff` (and `staff_for_device`'s own column), so a pull can cursor by table instead of refetching everything; `staff_for_device` no longer filters `where active` (OQ-76, resolved on Akanksha's review), so a deactivation reaches a device on its next sync; an initially-empty config table is now marked synced on its first (zero-row) pull, so `getConfig()` can tell "never synced" apart from "synced, empty" (Akanksha's review, same PR); the cursor is a composite `(updated_at, id)` tuple, not plain `updated_at`, and deliberately lags the newest applied row by a short safety margin (`stableCursor()`), fixing two cases Akanksha's review found: rows tied on an identical `clock_timestamp()` reading being skipped at a page boundary, and a slower transaction committing after a faster one the cursor had already passed; `syncConfig()` now pages each table until a call returns zero rows (a table larger than one page could otherwise be marked synced after only the first), the margin is judged by the server's own clock (`ConfigPage.serverNowMs`, mirroring `ingest_events()`'s own `server_time`) rather than the device's (a phone clock ahead of the server could advance the cursor prematurely), and the trigger fires on insert as well as update (an insert used to rely on the column's `now()` default, the same frozen-transaction-time bug clock_timestamp() exists to avoid for updates) — three more issues from Akanksha's follow-up review. **Not written:** the gate app's own `PullTransport`/`ConfigStore` (Supabase PostgREST client, local SQLite) — this PR is the package-level logic only, same split SYNC-02's `Uploader`/`OutboxStore` already has | — | `packages/sync-rules/test/{schema,versionGate,pull}.test.ts`; `supabase/tests/{base_schema,rls_policies}.test.sql` (the new column/trigger, the dropped active filter) | CI (`db-tests`, unit). The decision record is acknowledged by Nikhil (review on #96), not yet by Akanksha (SYNC-03's own "Definition of done"); no integration test against a staging Supabase project (none exists) |
| P0-4; PRD FR-09 | SYNC-04 | Occupancy computation | Afzal | Merged | `packages/sync-rules/src/occupancy.ts` (PR #28, merged 13 Nov 2026). The occupancy definition is also written server-side in CLD-05's `v_zone_now` (`0020_v_zone_now.sql`, 14 Dec 2026, Akanksha's row, implemented on PR #105 pending her review) — the test suite shows the two agree on shared fixtures, but that is not the same as Akanksha's written sign-off that this is the right definition (OQ-86, #109) | — | `packages/sync-rules/test/occupancy.test.ts` | CI (unit). Afzal owns this row |
| P0-12; PRD FR-46, FR-22 (partial) | SYNC-05 | Conflict detection | Afzal | Merged | `supabase/migrations/0006_conflict_detector.sql` (PR #17). No TypeScript `conflicts.ts`; detection is in SQL | — | `conflicts.test.sql`, `scripts/test-db-concurrency.mjs` | Local SQL |
| P0-12; PRD FR-47, FR-42 (partial) | SYNC-06 | Sync health, heartbeat sender, quarantine | Afzal | Open PR (15 Nov 2026 update) | Quarantine after repeated rejection (`outbox.ts`, PR #18, merged). `health.ts` (`composeHealth`, `readHealth`, `listQuarantined`) and `heartbeat.ts` (`HeartbeatSender`, the 5-minute rate limit, battery-null handling) now written against `heartbeat()` (CLD-04, merged via #31). Not yet wired into the gate app shell (`FakeSync` is still the only client the screens use, same as every other GATE-* row); `quarantined()` is an optional `OutboxStore` member with no implementation yet (OQ-66, Nikhil's). Banner derivation (`deriveBanners.ts`) and the diagnostics blob (`diag.ts`) stay on the gate side by design, not duplicated here (see this PR's README note) | This PR (not yet merged) | `health.test.ts`, `heartbeat.test.ts` (19 new tests); `outbox.test.ts` | CI (unit, 98/98 in the package) |
| P0-12 evidence; PRD 9.6 offline target | SYNC-07 | Simulation harness | Afzal | Partial (explicitly — see Needs) | `tools/sim/{scenario,oracle,network,run,report}.mjs`: 300 vehicles, compressed 6-hour window, two virtual devices, through the real `ingest_events()` against the local Supabase stack (no staging project exists — see `tools/sim/README.md`'s Status table). Covers chaos cases C1/C3 (together), C2, C5, C6, C7; C4 (server 500) is not coverable headlessly (no real HTTP boundary). Each report's JSON names `networkLayerCovered: false` and `acceptanceGaps` explicitly, not only as README prose (Akanksha's review) | — | `tools/sim/{scenario,oracle,network,db,report}.test.mjs` (25 cases, no Docker); `run.mjs` itself run and passing (9/9 assertions) on 3 seeds at the full 300-vehicle scenario, after three rounds of Akanksha's review (determinism, idempotency-result assertion; environment guard reusing `scripts/test-db.mjs`, exact conflict-set comparison; CI wiring) (30 Nov 2026, local stack) | Run against the local stack only, never staging (none exists) or real GATE-01/02 devices (neither app can be driven this way yet). Not in `pnpm check` (`run.mjs` itself): the spec's own definition of done says this runs in a manual CI job, not the regular per-PR one. **Explicitly NOT covered at all** (Akanksha's review; SYNC-07's own definition of done lists both): six-checkpoint zone counts (spec assertion 5); an end-to-end demonstration that this harness detects a deliberately broken sync (only the comparison logic itself is proven, in `oracle.test.mjs`'s T-SYNC-07-N1) |
| Handbook; PRD 11.2 DevOps (simplified) | REL-01 | Monorepo, rules, release | Afzal | Merged (partial) | pnpm monorepo, `CLAUDE.md`, `.github/CODEOWNERS`, `scripts/check-branch-name.mjs`, `docs/development/github-repository-settings.md` (PR #1, #4). No `docs/release.md`; the branch ruleset is documented but recorded as not applied | #27 (second CODEOWNERS owner per path) | `branch-name` CI job | Not verified (ruleset not applied) |
| Phase 2 plan section 8, E7 | PRT-01 | Partner pipeline and pilot agreements | Afzal | Outside the repository | — | — | — | Not verified |
| P0-2; PRD FR-02, FR-04, FR-06 (FR-01 ANPR excluded) | GATE-01 | Vehicle entry | Nikhil | Partial (dev runtime) | `apps/gate/app/entry.tsx`, `src/domain/{entryFlow,token,suggestZone}.ts`, `src/data/writeEvent.ts` (PR #7) | — | `apps/gate/test/{domain,flow,data}.test.ts` | CI (unit). Not on a device; no real sync |
| P0-3; PRD FR-16 | GATE-02 | Vehicle exit, lost token | Nikhil | Partial (dev runtime) | `apps/gate/app/exit.tsx`, `src/domain/{exitFlow,findOpenSession}.ts` (PR #7) | — | `apps/gate/test/{flow,domain}.test.ts` | CI (unit) |
| P0-3; PRD FR-16, FR-20 (time tiers only) | GATE-03 | Fare engine | Nikhil | Merged | `packages/domain/src/{fare,explainFare}.ts` (PR #6, #13) | — | `packages/domain/test/fare.test.ts` (109 tests) | CI |
| P0-3; PRD FR-17 (recorded, not processed) | GATE-04 | Payment recording, UPI attestation | Nikhil | Partial (dev runtime) | `apps/gate/src/domain/{paymentRules,paise}.ts` (PR #7) | — | `apps/gate/test/{rules,paise}.test.ts` | CI (unit) |
| P0-5; PRD FR-51 (partial) | GATE-05 | Monthly pass validation | Nikhil | Partial (dev runtime) | `apps/gate/app/pass.tsx`, `src/domain/pass.ts` (PR #7) | — | `apps/gate/test/rules.test.ts` | CI (unit) |
| P0-6; PRD FR-21 | GATE-06 | Shift open and close (guard) | Nikhil | Partial (dev runtime) | `apps/gate/app/shift/{open,close}.tsx`, `src/domain/shiftTotals.ts` (PR #7) | — | `apps/gate/test/flow.test.ts` | CI (unit) |
| P0-7; PRD FR-06, FR-30 | GATE-07 | Override flow | Nikhil | Partial (dev runtime) | `apps/gate/app/override.tsx`, `src/domain/override.ts` (PR #7) | — | `apps/gate/test/flow.test.ts` | CI (unit) |
| P0-4; Phase 2 plan drift correction | GATE-08 | Zone count entry | Nikhil | Partial (dev runtime) | `apps/gate/app/zone-count.tsx`, `src/domain/zoneCount.ts` (PR #7) | — | `apps/gate/test/domain.test.ts` | CI (unit). Count limit is capacity + 50 (OQ-43, decided); warning vibration at the above-capacity confirm (OQ-44), not run on a phone |
| P0-11; PRD FR-48, 11.1 offline auth | GATE-09 | PIN login, offline auth, enrollment | Nikhil | Partial (dev runtime) | `apps/gate/app/(auth)/{login,enroll}.tsx`, `src/auth/{pinAuth,pinSession,lockout,secureIdentity,submissionGuard}.ts` (PR #7). `pinAuth.ts` verifies a PIN offline with PBKDF2-HMAC-SHA256, 100,000 iterations, 32-byte key (the OQ-74 scheme that `set_staff_pin()` writes), constant-time compare, via `@noble/hashes`; the login screen uses it and only a real mismatch counts toward the 5-fail lockout | Server side (`enroll_device`, CLD-03) not written. The device still has no real synced `staff_for_device` rows (SYNC-03), so the DEV seed answers "no PIN set". A synced guard's `GUARD`/`SUPERVISOR` role has no source in the database (OQ-77). Verification time on a real phone (sheet target under 300 ms) is not measured The enrollment client (`src/auth/{enrollment,deviceCredentials}.ts`) and the enroll screen call `enroll_device` as PR #106 defines it and store the returned credentials in secure storage; unit-tested with a fake `fetch`, never run against a server. | `apps/gate/test/{auth,pinauth,pinsession,secureidentity,lockoutStorage}.test.ts` | CI (unit; vectors computed with Node `crypto`, the same ones `set_staff_pin.test.sql` uses). Not run on a phone|
| P0-2; PRD FR-02 | GATE-10 | Printer, QR, fallback | Nikhil | Partial (dev runtime) | `apps/gate/src/print/{escpos,printMachine,printer,qr}.ts`, `app/settings/printer.tsx` (PR #7) | — | `apps/gate/test/{print,printmachine,qr}.test.ts` | CI (unit). No physical printer test |
| Handbook; PRD 9.5 graceful degradation | GATE-11 | Paper backfill | Nikhil | Partial (dev runtime) | `apps/gate/app/backfill.tsx`, `src/domain/backfill.ts`, `src/data/writeEvent.ts` (PR #7 for the rules). Saves ENTRY, and EXIT with PAYMENT, as `PAPER_BACKFILL` with `device_time` = paper time and `recorded_at` = keying time (OQ-42); a paper exit is priced by the fare engine unless an amount is typed (then a reason is required); the status screen and diagnostics blob show the 24-hour count | Dev runtime only: events go to `FakeSync`, not a database; not run on a phone; the Console flag display (Anamika) and the 30-event cloud check (T-GATE-11-E1) are not done | `apps/gate/test/{backfill,backfillWrite,diag}.test.ts` | CI (unit, `FakeSync` store inspection) |
| Handbook; Phase 2 plan Hindi and English | GATE-12 | App shell, i18n, diagnostics | Nikhil | Partial (dev runtime) | `apps/gate/app/{_layout,index,status}.tsx`, `src/i18n/*`, `src/syncGate.ts` (PR #7). The status screen reports "never synced" truthfully | — | `apps/gate/test/{i18n,i18nconfig,diag,syncGate,errorboundary}.test.ts`; `android-bundle` CI job | CI (unit, bundle resolves) |
| P0-1; PRD FR-49 | CON-01 | Setup wizard, tariff editor | Anamika | Merged (partial) | `apps/console/app/setup` (save: `app/setup/actions.ts`), `src/lib/{setupDraft,setupSave,tariffRules,fareTryIt}.ts` (PR #10, #14, #21). "Save to this facility" writes zones and new tariff versions to the selected facility (rules OQ-67). No new-facility creation, draft table, activation or overstay storage | Activation and the draft table need Akanksha's tables; overstay storage is CON-09 | `apps/console/test/{setupDraft,setupSave,consoleLogic}.test.ts` | CI (unit); save runs end to end on a local stack (owner, manager, repeat save) |
| P0-11; PRD FR-27, FR-48, FR-53 (blocklist excluded) | CON-02 | Staff, devices, roles, site switcher | Anamika | Merged (partial) | `apps/console/app/devices` (revoke a phone, deactivate a guard: `app/devices/actions.ts`), `src/lib/{permissions,pinPolicy,deviceHealth,credentialActions}.ts`; Set PIN and Reactivate call `set_staff_pin()` (`0015`) through `setGuardPin` and `src/components/PinDialog.tsx` | Writes need the #34 policies and `0015`; adding a guard needs a function that creates the staff row (`set_staff_pin` only sets the PIN of an existing guard), adding a phone needs `create_enrollment_code` (neither written) | `apps/console/test/{lib,liveData,credentialAndNotes}.test.ts` | CI (unit); revoke and deactivate run end to end on a local stack with #34 applied |
| P0-11; PRD FR-48 | CON-03 | Console login and session | Anamika | Merged | `apps/console/app/login`, `src/lib/{session,safeRedirect}.ts`, `src/lib/supabase/*` (PR #24, #25) | — | `apps/console/test/{lib,menuEscape}.test.ts` | CI (unit). Live data needs RLS (CLD-03, OQ-50) |
| P0-4; PRD FR-23 | CON-04 | Occupancy board | Anamika | Merged (partial) | `apps/console/app/occupancy`, `src/lib/{occupancyBand,openSessions}.ts`; counts `open_sessions` rows until `v_zone_now` exists (OQ-50) | — | `apps/console/test/{openSessions,liveData}.test.ts` | CI (unit) |
| P0-8; PRD FR-23, FR-24, FR-25 | CON-05 | Dashboard | Anamika | Merged (partial) | `apps/console/app/page.tsx`, `src/lib/kpi.ts`; reads tables directly until the KPI views exist on `main` | KPI views in #33 | `apps/console/test/{consoleLogic,liveData}.test.ts` | CI (unit) |
| P0-6; PRD FR-21 | CON-06 | Shift review and sign-off | Anamika | Merged (partial) | `apps/console/app/shifts`, `src/lib/shifts.ts`, `src/lib/data/shifts.ts` (PR #29); read only, built from events (OQ-51) | Sign-off table `shift_reviews` in #31 | `apps/console/test/shiftsAndOverstay.test.ts` | CI (unit) |
| P0-12; PRD FR-46 | CON-07 | Conflicts inbox | Anamika | Merged (partial) | `apps/console/app/conflicts` (`app/conflicts/actions.ts`: every note and decision, Keep first, Keep second, Mark as test entry, Acknowledge and Add note, calls `resolve_conflict()` from `0013`, PR #83), `src/lib/{conflicts,conflictNotes}.ts`, `src/components/ConflictReviewDialog.tsx`. The direct insert into `conflict_resolutions` is gone because `0013` dropped its policy. A decision records the choice only: how reports and KPIs count the events is OQ-55, still open | Needs `0013` applied; owner or manager role is enforced by the function | `apps/console/test/{conflicts,conflictsView,credentialAndNotes,credentialServerActions}.test.ts*` | CI (unit, against a fake client). Not run against a real database: the RPC call, its error codes and the dialog are untested end to end |
| P0-9; PRD FR-24, FR-25, FR-26, FR-28 | CON-08 | Report templates and render route | Anamika | Merged (partial) | `apps/console/app/api/reports/[type]/route.ts`, `src/lib/reports/*` (PR #3); answers 501 for real data until the KPI views exist (OQ-40) | KPI views in #33 | `apps/console/test/{reportRoute,reportModel,reportTemplates,reportParams,reportPeriod,demoReport}.test.ts` | CI (unit). No real PDF rendered on a host (OQ-40) |
| P0-10 (Phase 2 plan; no PRD FR) | CON-09 | Overstay list and settings | Anamika | Merged (partial) | `apps/console/app/overstay`, `src/lib/{overstay,overstayList,csv}.ts` (PR #23, #29); the threshold is not stored (OQ-46 default undecided) | — | `apps/console/test/{overstay,shiftsAndOverstay,reviewFollowups29}.test.ts` | CI (unit) |
| Handbook; PRD FR-50 (partial) | CON-10 | Pilot health page | Anamika | Merged (partial) | Health rules in `apps/console/src/lib/deviceHealth.ts`, `heartbeatHealth.ts`; the page reads `device_heartbeats` (PR #31, `0008`) through `apps/console/src/lib/data/facility.ts` (PR #40) | — | `apps/console/test/lib.test.ts` | CI (unit). Status checked by Akanksha on 18 Nov 2026; Anamika owns this row |
| Handbook; Phase 2 plan clickable prototype | CON-11 | Seed data and demo | Anamika | Merged (partial) | Labelled demo report data `apps/console/src/lib/reports/demoData.ts`. No `supabase/seed.sql` | — | `apps/console/test/demoReport.test.ts` | CI (unit, demo report only) |
| Phase 2 plan E1, E2 | CON-12 | Baseline study and ROI | Anamika | Templates only | `field/cons12/` (sheets, `roi.mjs`, `roi-statement.md`); no fieldwork done | — | `field/cons12/roi.test.mjs`, run in CI by `pnpm test:pilot` (`check` job) | Not verified |
| Handbook; PRD 9.9 | CLD-01 | Environments and secrets | Akanksha | Merged (partial) | `ops/secrets-inventory.md`, `secret-scan` (gitleaks) job in `.github/workflows/ci.yml`, `.env.example` (PR #9); `scripts/check-client-bundles.mjs` keeps the service-role key out of client bundles (PR #32, T-CLD-01-N1). A post-deploy health-check script, a check that the secrets inventory covers every variable in use, and the ordered provisioning steps are written but are **not in any pull request yet**. No Supabase projects or GitHub environments exist | — | `secret-scan` CI job; `scripts/check-client-bundles.test.mjs` | CI (secret scan, client-bundle check). T-CLD-01-U1 not run; T-CLD-01-I1 and X1 blocked on hosted projects. Blocked on an administrator creating the projects and environments (no account action has been taken) |
| Handbook; PRD ch.8 data needs | CLD-02 | Schema migrations | Akanksha | Merged (partial) | `supabase/migrations/0001` to `0010` (PR #5, #31, #33, #34); `0011` is the IC-01 payload validation (PR #56, Afzal). Test runner and forward rehearsal `scripts/{test-db,rehearse-forward,check-migrations}.mjs` (PR #5, #19). No generated types package (`packages/db-types`) | — | `supabase/tests/*.test.sql`; `scripts/*.test.mjs` (`pnpm test:scripts`) | CI (script tests, migration lint, `db-tests`: PostgreSQL 16 and pgTAP with a Supabase stub, not a real Supabase stack; the job installs PostgreSQL from the PGDG repository since PR #63). Later migrations take the next free number at promotion, never reserved in advance (OQ-64, Resolved, PR #58 merged 18 Nov) |
| P0-11; PRD FR-48, 9.3 security, 9.4 multi-tenant | CLD-03 | RLS, device auth, enroll_device | Akanksha | Merged (partial) | `supabase/migrations/0010_rls.sql`: RLS policies for every table (PR #34; fail-closed choices are OQ-58). **Not written:** `enroll_device` (IC-05 is not agreed), `set_staff_pin` (IC-06 hashing scheme not agreed, OQ-39) and `create_enrollment_code` | — | `rls_policies.test.sql`, `rls_sync_tables.test.sql` | CI (`db-tests`), using simulated JWT claims, not tokens from a real Supabase Auth flow. Blocked on decisions (Nikhil: IC-05 shape and errors; Afzal: PIN hashing, code burn and rate limiting; Anamika: who builds `create_enrollment_code`); nothing is implemented ahead of them |
| Handbook; PRD FR-42, FR-50 (partial) | CLD-04 | Heartbeat | Akanksha | Merged | `supabase/migrations/0008_device_heartbeats.sql` (PR #31). The sender side is `packages/sync-rules/src/heartbeat.ts` (SYNC-06, PR #57); the Console health page reads the table (PR #40) | — | `device_heartbeats.test.sql`; `packages/sync-rules/test/heartbeat.test.ts` | CI (`db-tests`, unit). Server-side 5-minute window can decline a reconnect heartbeat (`packages/sync-rules/README.md`). Not exercised against a real phone or hosted project |
| P0-8; PRD FR-24, FR-25 | CLD-05 | KPI views | Akanksha | Merged (partial) | `supabase/migrations/0009_views_kpis.sql`: `v_daily_kpis`, `v_hourly`; WAIVED excluded from every revenue total (PR #33). **`v_zone_now` is now written**: `supabase/migrations/0020_v_zone_now.sql` (14 Dec 2026, on PR #105, implemented by Afzal — this row's owner, Akanksha, has not yet signed off that it is the right definition, OQ-86 in #109), matching SYNC-04's `occupancy.ts` as documented in that migration's own header. The Console (CON-04, CON-05) has not yet been rewired to read it; it still counts `open_sessions` itself (OQ-50) and shows each zone's latest physical count (PR #52) — that wiring is a separate follow-up | — | `kpi_views.test.sql`, `kpi_oracle.test.sql`, `kpi_golden_day.test.sql`, `v_zone_now.test.sql` | CI (`db-tests`) for 0009; `v_zone_now.test.sql` now runs both locally and in CI (30 of 30, PR #105). T-CLD-05-U2 covered by `v_zone_now.test.sql`. Measured once (EXPLAIN ANALYZE, local Docker, PR #105): 159ms to 0.38ms after a planner-hint fix; not yet re-measured under 0009's own k6 load scenario (OQ-56 covered only the original two views) |
| P0-9; PRD FR-28 | CLD-06 | Report scheduler and email | Anamika | Merged (partial) | `supabase/migrations/0017_report_scheduler.sql` (`report_recipients`, `job_runs`, private `reports` bucket, `run_report_job`, three `pg_cron` jobs) and `supabase/functions/send_report_email/` (OQ-73, PR #78). Reads reports through the CON-08 route, which now has data via `0016_report_data.sql` (OQ-72). No Resend bounce webhook, no CLD-10 alert, no recipient screen | — | `supabase/tests/report_scheduler.test.sql`, `supabase/functions/send_report_email/reportJob.test.mjs` (`pnpm test:scripts`) | CI (`db-tests`), real PostgreSQL + pgTAP. Not verified: the Edge Function wrapper, Storage, a real email (no Edge runtime or Resend account) |
| P0-10; PRD FR-29 (partial), FR-42 (partial) | CLD-07 | Overstay and stale-device alerts | Akanksha | Blocked | — | — | — | Blocked: opening hours (OQ-47, open), delivery contract (OQ-48, open). The overstay rule and per-facility threshold are settled (OQ-46, Resolved 8 Nov). The migration number is taken at promotion, never reserved in advance (OQ-64, Resolved) |
| PRD FR-56, 15.1 legal risk | CLD-08 | Retention, export, delete | Akanksha | Blocked | `ops/dpdp.md` is a draft procedure (PR #45); none of its mechanisms is implemented | — | — | Blocked: legal review of retention period and consent text (OQ-12, open). Nothing irreversible is built before it |
| Handbook; PRD 11.2 DevOps (simplified) | CLD-09 | CI/CD | Akanksha | Merged (partial) | `.github/workflows/ci.yml`: `secret-scan`, `check`, `db-tests` (PR #27; PostgreSQL via the PGDG repository, PR #63), `android-bundle`, `branch-name`, `audit` (picomatch advisory accepted in `package.json`, `docs/development/dependency-security.md`). `deploy-staging.yml`, `deploy-prod.yml`, `scripts/deploy-preflight.mjs` and `scripts/verify-ci-checks.mjs` (PR #42), switched off until `DEPLOY_ENABLED` is set. `docs/release.md` (PR #53) | — | `scripts/deploy-preflight.test.mjs`, `scripts/deploy-workflows.test.mjs`, `scripts/verify-ci-checks.test.mjs` (`pnpm test:scripts`) | CI. The deploy workflows have never run: no hosted projects or GitHub environments exist (CLD-01), and `main` has no branch protection (OQ-65) |
| PRD 9.2, 9.7 | CLD-10 | Monitoring, backups, restore drill | Akanksha | Merged (partial) | `tools/load/ingest.k6.js` (PR #44; never run). The Console health route `apps/console/app/api/health/route.ts` (PR #40, Anamika). The local restore drill, `ops/runbook.md`, `ops/alerts.md` and `ops/restore-log.md` are now on `main` (PR #61, merged 18 Nov 2026, re-landing what PR #35 had merged into another PR's branch instead) | — | `tools/load/events.test.mjs`; `tools/restore/restore_drill.test.mjs` (`pnpm test:restore`, not part of CI — needs the local Supabase stack) | CI does not exercise this (no stack); locally, two independent 0001-0011 synthetic drills (Akanksha, Anamika) both MATCH (`ops/restore-log.md`). No Sentry, uptime monitor or backup is configured; they need accounts and the plan answer (OQ-07, open) |
| Phase 2 plan E3 | MET-01 | Physical occupancy audits | Anamika | Templates only | `ops/metrics/audit-sheet.csv`, `ops/metrics/pilot-metrics.mjs` | — | `ops/metrics/pilot-metrics.test.mjs`, run in CI by `pnpm test:pilot` (`check` job) | Not verified (no pilot) |
| Phase 2 plan E4 | MET-02 | Adherence checks | Anamika | Templates only | `ops/metrics/adherence-sheet.csv`, `ops/metrics/adherence.sql` | — | As MET-01 | Not verified (no pilot) |
| Phase 2 plan metrics section | MET-03 | Weekly metrics pack | Anamika | Templates only | `ops/metrics/weekly-pack.md`, `ops/metrics/weekly.sql` | — | As MET-01 | Not verified (no pilot) |

Total specified test cases (owner sheets): **422**. Features: **46**.

Status count (46): Merged 5 (SYNC-01, SYNC-05, GATE-03, CON-03, CLD-04); Merged (partial) 20, counting SYNC-06 as merged
(PR #57 merged on 18 Nov 2026; Afzal's SYNC-06 row on `main` still says "Open PR" from its 15 Nov update, so counting rows as
written gives 19 and Open PR 1); Partial (dev runtime) 11 (GATE-01, GATE-02, GATE-04 to GATE-12); Open PR 0; Templates
only 4 (CON-12, MET-01 to MET-03); Not implemented 0; Blocked 2 (CLD-07, CLD-08); Outside the
repository 1 (PRT-01). (SYNC-03 and SYNC-07 both moved to Partial in their own rows above; CLD-06's row already said "Partial
(unmerged)", not "Not implemented", even before this count was written, so this tally has been wrong about it since
before this update, not because of it; this tally was not otherwise re-walked row by row — the same caveat it
already carries about SYNC-06.)
On `main` the register holds OQ-01 to OQ-66, contiguous, no gaps (27 Nov 2026 recheck).

## 2. Gap and conflict analysis

- **Features with no owner:** none. Every feature has exactly one primary owner (README section 3).
- **Features with duplicate or conflicting ownership:** none by ID. Three capabilities are split across owners: (1)
  device enrollment: CON-02 (QR screen), CLD-03 (`enroll_device`, written on branch `feature/cld-03-enroll-device`,
  not yet merged), GATE-09 (scan); (2) occupancy: SYNC-04 (`occupancy.ts`, PR #28, merged, Afzal's) and CLD-05
  (`v_zone_now`, `0020_v_zone_now.sql`, 14 Dec 2026, Akanksha's) are tested to agree on shared fixtures, written down
  in `0020`'s header, but still need Akanksha's own written sign-off that this is the right definition (OQ-86, #109)
  — implementing both does not by itself make them one agreed definition; (3) fare: GATE-03 owns `fare.ts`, CON-01
  imports it (done).
- **Competing implementations:** none open. SQL payload validation for `ingest_events` was proposed twice (PR #26, which
  edited migration `0004`, was closed; PR #30 was the forward migration) and landed as `0011` in PR #56 (OQ-52).
- **Verification gaps:** the `db-tests` job (PR #27) runs the SQL tests on PostgreSQL 16 with a Supabase stub, not on a real
  Supabase stack, so Auth, Edge Function and storage behaviour is not covered. `event_parity.test.sql` passes in full
  since `0011` (PR #56). The two pilot test files are run in CI by `pnpm test:pilot` (PR #49). Nothing is verified on
  hardware, a hosted project or pilot data.
- **Dependencies without an assigned owner:** Hindi string review by a real guard (OQ-11); legal review of retention and
  consent text (OQ-12); procurement of the test phone, spare devices and thermal printers (OQ-15, OQ-31); access to
  partner facilities and rate cards (OQ-13, OQ-14); the incumbent system export question (OQ-06).
- **Existing MVP functionality to preserve:** the merged code listed in section 1; changes to it follow the shared-package
  review rule in `CLAUDE.md`.
- **Verification status summary:** 0 of 46 features are verified against all of their acceptance criteria. 4 are merged
  with test evidence for their own scope (SYNC-01, GATE-03 and CON-03 by CI; SYNC-05 by local SQL only); the rest are
  partial, in an open PR, blocked or not started.

## 3. PRD v1.1 functional requirements not covered, or only partly covered, by the MVP

The PRD lists 56 functional requirements (FR-01 to FR-56). The MVP is the Phase 2 P0 list, so many are deliberately excluded. This table prevents silent loss.

| PRD requirement | Disposition | Covered by | Note |
| --- | --- | --- | --- |
| FR-01 ANPR plate read | Out of MVP scope | none | Optional adapter only if a partner already owns cameras (OQ-21) |
| FR-02 QR fallback entry | Covered | GATE-01, GATE-10 | QR token is the primary entry token in the MVP |
| FR-03 FASTag identification | Out of MVP scope | none | OQ-21 |
| FR-04 Log entry with zone | Covered | GATE-01, SYNC-01 | Zone suggestion; vehicle number optional (OQ-03, OQ-04) |
| FR-05 Two-wheeler plate model | Out of MVP scope | none | Needs ANPR |
| FR-06 Staff manual override | Covered | GATE-07 | Reason code required |
| FR-07 Detect vehicle class | Changed | GATE-01 | Guard selects class manually |
| FR-08 Blocklist | Deferred | none | Should-have in PRD, not in P0 |
| FR-09 Occupancy per zone | Covered | SYNC-04 | Derived from events |
| FR-10 Allocate by occupancy and class | Partly covered | GATE-01 | Zone suggestion only; no allocation engine (OQ-28) |
| FR-11 to FR-14 Reservations, visitor slots, emergency lane, truck zones | Deferred | none | Not in P0 |
| FR-15 EV slots | Deferred | none | Could-have |
| FR-16 Automatic fee | Covered | GATE-02, GATE-03 | OQ-20 |
| FR-17 UPI and card at exit | Changed | GATE-04 | Payment recorded, not processed; operator's own QR (OQ-05) |
| FR-18 FASTag payment | Out of MVP scope | none |  |
| FR-19 Digital receipt via app or SMS | Partly covered | GATE-10 | Printed or on-screen token only; no SMS receipt |
| FR-20 Time-of-day tiers | Partly covered | GATE-03 | Night rate and slabs; no demand pricing |
| FR-21 Automatic shift summary | Covered | GATE-06, CON-06 |  |
| FR-22 Flag billing discrepancies | Partly covered | SYNC-05, GATE-06 | Orphan exit and variance flags |
| FR-23 to FR-25 Dashboard and reports | Covered | CON-04, CON-05, CON-08 |  |
| FR-26 Peak-hour analytics | Covered | CON-08 | Peak heatmap in reports |
| FR-27 Multi-facility view | Covered | CON-02 |  |
| FR-28 Export CSV or PDF | Covered | CON-08, CLD-06 | PDF and Excel |
| FR-29 Capacity alerts to operators | Deferred | none | Not in P0; overstay alerts only (CLD-07) |
| FR-30 Log overrides with staff id | Covered | GATE-07 | Events carry `staff_id` |
| FR-31 to FR-36 AI prediction and pricing | Deferred | none | Needs 30+ days of data |
| FR-37 to FR-39 Find My Vehicle | Deferred | none | P1 only if a partner commits to signage |
| FR-40 to FR-41, FR-43 Driver notifications | Deferred | none |  |
| FR-42 Hardware failure alerts | Partly covered | CLD-07, SYNC-06 | Stale-device alert instead of hardware alerts |
| FR-44 to FR-47 Offline mode | Covered | SYNC-02 to SYNC-06, GATE-11 |  |
| FR-48 Role-based access | Covered | CLD-03, CON-02 |  |
| FR-49 Facility onboarding | Covered | CON-01 |  |
| FR-50 System health | Partly covered | CON-10, CLD-04 |  |
| FR-51 Resident whitelist | Partly covered | GATE-05 | Passes cover regular vehicles |
| FR-52 Admin audit log | Partly covered | CLD-02 | Events are append-only; no separate admin-change log specified yet |
| FR-53 Blocklist management | Deferred | none |  |
| FR-54 CCTV link | Out of MVP scope | none |  |
| FR-55 Tamper-evident audit trail | Covered | SYNC-01, CLD-03 | Append-only events, revoked update and delete |
| FR-56 Retention | Covered | CLD-08 | OQ-12 |

## 4. Phase 2 plan items traced

| Plan item | Feature IDs |
| --- | --- |
| P0-1 Facility setup | CON-01, CLD-02 |
| P0-2 Entry offline | GATE-01, GATE-10, GATE-12 |
| P0-3 Exit, fare, collection | GATE-02, GATE-03, GATE-04 |
| P0-4 Zone occupancy board | SYNC-04, CON-04, GATE-08, CLD-05 |
| P0-5 Monthly pass validation | GATE-05 |
| P0-6 Shift-close reconciliation | GATE-06, CON-06 |
| P0-7 Override logging | GATE-07 |
| P0-8 Console dashboard | CON-05, CLD-05 |
| P0-9 Automated reports | CON-08, CLD-06 |
| P0-10 Overstay flagging | CLD-07, CON-09 |
| P0-11 Roles and multi-site switcher | CLD-03, CON-02, CON-03, GATE-09 |
| P0-12 Sync integrity and conflict log | SYNC-02 to SYNC-07, CON-07 |
| E1/E2 baseline and ROI | CON-12 |
| E3 occupancy accuracy | MET-01 |
| E4 adherence | MET-02 |
| E7 pricing and day-30 meeting | PRT-01 |
