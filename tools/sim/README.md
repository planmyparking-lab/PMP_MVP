# Simulation harness (SYNC-07)

Owner: Afzal (Member 01). Implements `docs/team/member-01-afzal.md`'s SYNC-07 section for tests **T-SYNC-07-\***.
Drives two virtual gate devices through a seeded, 300-vehicle, compressed-6-hour scenario against a real
`ingest_events()` call, then compares the resulting database state to an independent oracle.

## Status: runs locally; the real target it is meant for does not exist

| Part                                                                              | State                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scenario.ts`/`oracle.ts`/`network.ts` (pure logic)                               | **Tested.** `node --test tools/sim/{scenario,oracle,network}.test.mjs`, 22 cases, no Docker needed.                                                                                                                                                                                                                                                                                        |
| `run.ts` against the **local** Supabase Postgres container                        | **Run and passing**, repeatedly, at the full 300-vehicle scenario, on three different seeds (20261130, 7, 999999) on 30 Nov 2026 (rerun after Akanksha's review — see "What changed in review" below; results unchanged, now with a stronger idempotency check). Reports for those runs are not committed (run artifacts, see `.gitignore`); rerun to reproduce.                           |
| `run.ts` against a **staging Supabase project** (what the spec actually asks for) | **Not run. No staging project exists** (CLD-01) — the same gap `tools/load/README.md` documents for the load test. Everything below is therefore verified against the local stack only, never a hosted one. **This limitation stands as written here**; it is not closed by anything in this PR.                                                                                           |
| The end-to-end variant (real `GATE-01`/`GATE-02` flows on real devices)           | **Not run.** Neither app exists in a form this harness can drive; this is the "package-level variant" the spec allows to run before them. **This limitation stands as written here** too.                                                                                                                                                                                                  |
| Network chaos via Toxiproxy                                                       | **Not used — the spec's own named fallback.** This harness calls `ingest_events()` directly against Postgres, never over HTTP, so there is nothing for a proxy to sit in front of. `network.mjs` instead models the one part of "the network" that changes what the conflict detector sees: a device buffering its own events during an outage and sending them as one batch on reconnect. |

## Why a .mjs file, not .ts as the spec names it

The spec's own file names (`run.ts`, `scenario.ts`, ...) are marked `[REC]` (recommended, not yet decided). This
repository has no `tsx`/`ts-node` for standalone scripts outside the `packages/`/`apps/` workspaces — every existing
tool in this position (`scripts/*.mjs`, `tools/load/*.js`) is plain ES modules run directly by `node`, with no build
step. `tools/sim` follows that existing convention instead of introducing a new one for this one tool.

## What it simulates

Two virtual gate devices, 300 vehicles, arrivals spread over a compressed virtual 6-hour window (`scenario.mjs`), each
vehicle an ENTRY/EXIT pair with a random dwell time, plus four deliberate injections:

1. **A duplicate exit across devices** (chaos case C5): the device that did not see the vehicle leave independently
   records its own EXIT for the same session.
2. **An exit whose entry arrives late** (out-of-order sync): the ENTRY is sent after its own EXIT.
3. **A skewed clock** (chaos case C6, "a day ahead"): one EXIT's `device_time` is a day ahead of when it is actually
   sent.
4. **A build below the minimum schema version** (chaos case C7): one EXIT carries `schema_version: 0`.

`oracle.mjs` is a second, independent reimplementation of the rules `0004_ingest_events.sql`, `0005_open_sessions.sql`
and `0006_conflict_detector.sql` enforce in SQL — not a reader of `scenario.mjs`'s own injection bookkeeping — so it
can catch a real regression on the SQL side, which is the entire point of an oracle. `run.mjs` submits every one of
device A's events, then every one of device B's (see its own comment on why the oracle must replay that same order,
not the scenario's combined one: an earlier draft that didn't do this found a genuine, reproducible mismatch), via
the real `ingest_events()` RPC — simulating each device's own JWT the same way `supabase/tests/ingest_events.test.sql`
does — against a dedicated test facility created and torn down (by facility id, never a real facility) in the same
run.

**Chaos cases covered:** C1 (kill mid-save) and C3 (same batch sent three times) collapse to the same observable
property in a harness with no real client process to kill — resending an already-accepted batch must come back
`DUPLICATE` for every event in it (checked directly against `ingest_events()`'s own per-call `accepted`/`duplicates`/
`rejected` totals, not just inferred from row counts staying the same, per Akanksha's review), and must create no
second row of anything — and are tested together. C2 (reboot offline with 40 unsynced events), C5 and C6 are the
injections above. C7 is the schema-version injection.

## What changed in review (Akanksha, 30 Nov 2026)

1. **Determinism bug**: the clock-skew injection (C6) read `Date.now()` directly inside `generateScenario()`, so two
   calls with the identical seed could produce different event lists — contradicting this file's own "deterministic
   given a seed" claim. Fixed by taking `nowMs` as an explicit parameter (default `Date.now()` for a real run, a
   fixed value in tests): `generateScenario` is now a pure function of `seed` _and_ `nowMs` together, and `run.mjs`
   captures one `nowMs` up front and passes the same value to both the scenario and the oracle.
2. **Idempotency assertion was too weak**: the C1/C3 check only compared database row counts before and after
   resending a batch, never checking that the returned `results` actually said `DUPLICATE` for every event (a
   bug that silently discarded events, say, could pass the row-count check by accident). `run.mjs` now asserts
   directly on each resend's own `accepted`/`duplicates`/`rejected` totals.
   **Not covered:** C4 (server 500 for 10 minutes) has no real HTTP boundary to inject a 500 into, since this harness
   calls `ingest_events()` directly. **This stays true after this PR's fixes** — it is a property of how this harness
   reaches the database, not something a test addition closes.

## Run it

Needs the local Supabase stack (`npx supabase@2.122.0 start`, or `db reset` for a clean one) and Docker, the same as
`pnpm test:db`. **Writes to, and cleans up, the local stack's own database — never a hosted project** (there isn't
one to point it at).

```text
node tools/sim/run.mjs [seed] [vehicles]
# defaults: seed 20261130, 300 vehicles
```

Prints each assertion, writes a JSON and a text report to `tools/sim/reports/` (gitignored: a report is a run
artifact, not source), and exits non-zero if anything failed.

## Tests that exist

```text
node --test tools/sim/scenario.test.mjs tools/sim/oracle.test.mjs tools/sim/network.test.mjs
```

22 cases, no Docker needed: scenario determinism given the SAME seed and now, including that a different `nowMs`
changes only the clock-skew injection's own timestamp and nothing else (T-SYNC-07-U1), the shape of each injection,
the oracle against hand-made scenarios including the clean case, duplicate exit, orphan exit auto-resolution, clock
skew and the schema-version rejection (T-SYNC-07-U2), a demonstration that the harness's own comparison actually
catches a missing conflict rather than passing vacuously (T-SYNC-07-N1), and the outage-batching rules in isolation.
Not yet in `pnpm test:scripts` (same reason `tools/load/events.test.mjs` is not: that list is edited by other work)
or in `pnpm check` — `run.mjs` itself is also deliberately not in `pnpm check`: the spec's own "definition of done"
says "harness runs in a manual CI job," not the regular per-PR one.

## Runs so far (30 Nov 2026, local stack only)

| Seed     | Vehicles | Result                | Notes                                    |
| -------- | -------- | --------------------- | ---------------------------------------- |
| 20261130 | 50       | 8/8 assertions passed | Before review fixes                      |
| 20261130 | 300      | 9/9 assertions passed | After review fixes (one assertion added) |
| 7        | 300      | 9/9 assertions passed | After review fixes                       |
| 999999   | 300      | 9/9 assertions passed | After review fixes                       |

Not re-covered by these reruns, and not claimed to be: a staging Supabase project and real `GATE-01`/`GATE-02`
devices (neither exists in this environment — see the Status table above), and chaos case C4 (no real HTTP boundary
to inject a 500 into, see "What it simulates" above).

Do not read timing from these runs: this harness measures correctness (lost/duplicated sessions, conflict
detection), not latency, and a single `docker exec psql` connection on a laptop says nothing about a real network or
a staging project's own performance.
