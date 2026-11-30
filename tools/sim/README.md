# Simulation harness (SYNC-07) — Partial

Owner: Afzal (Member 01). Implements `docs/team/member-01-afzal.md`'s SYNC-07 section for tests **T-SYNC-07-\***.
Drives two virtual gate devices through a seeded, 300-vehicle, compressed-6-hour scenario against a real
`ingest_events()` call, then compares the resulting database state to an independent oracle. **Delivered as
Partial, intentionally** (Akanksha's review): three acceptance items are not covered at all — see "Acceptance
gaps" below before treating a green run as satisfying SYNC-07's full definition of done.

## Status: runs locally; the real target it is meant for does not exist

| Part                                                                                       | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scenario.ts`/`oracle.ts`/`network.ts` (pure logic)                                        | **Tested.** `node --test tools/sim/{scenario,oracle,network,db,report}.test.mjs`, 25 cases, no Docker needed.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `run.ts` against the **local** Supabase Postgres container                                 | **Run and passing**, repeatedly, at the full 300-vehicle scenario, on three different seeds (20261130, 7, 999999), rerun after each of two rounds of review (see "What changed in review" below and the "Runs so far" table). Reports for those runs are not committed (run artifacts, see `.gitignore`); rerun to reproduce.                                                                                                                                                                                             |
| `run.ts` against a **staging Supabase project** (what the spec actually asks for)          | **Not run. No staging project exists** (CLD-01) — the same gap `tools/load/README.md` documents for the load test. Everything below is therefore verified against the local stack only, never a hosted one. **This limitation stands as written here**; it is not closed by anything in this PR.                                                                                                                                                                                                                          |
| The end-to-end variant (real `GATE-01`/`GATE-02` flows on real devices)                    | **Not run.** Neither app exists in a form this harness can drive; this is the "package-level variant" the spec allows to run before them. **This limitation stands as written here** too.                                                                                                                                                                                                                                                                                                                                 |
| Network chaos via Toxiproxy                                                                | **Not used — the spec's own named fallback.** This harness calls `ingest_events()` directly against Postgres, never over HTTP, so there is nothing for a proxy to sit in front of. `network.mjs` instead models the one part of "the network" that changes what the conflict detector sees: a device buffering its own events during an outage and sending them as one batch on reconnect. Every report's JSON names this explicitly (`networkLayerCovered: false`), not only in this README's prose (Akanksha's review). |
| Six-checkpoint zone counts (spec assertion 5: "zone counts equal oracle at 6 checkpoints") | **Not implemented at all.** This run never computes or compares per-zone occupancy at any point in the virtual timeline — see "Acceptance gaps" below. Intentionally deferred, not an oversight; named explicitly here and in each report's `acceptanceGaps` field so it is never mistaken for covered.                                                                                                                                                                                                                   |
| Seeded-sync-bug detection, end to end (spec's own T-SYNC-07-* test list)                   | **Partially covered.** `oracle.test.mjs`'s T-SYNC-07-N1 case proves the _comparison itself_ catches a missing conflict; no run here deliberately breaks the real sync pipeline (a bad trigger, a skipped check) and confirms this harness's own `run.mjs` reports FAILED against it end to end. See "Acceptance gaps" below.                                                                                                                                                                                              |

## Acceptance gaps (Akanksha's review, 30 Nov 2026)

SYNC-07's own definition of done lists more than this harness checks. A passing `run.mjs` (9/9 assertions) is real
evidence for what it does assert — correctness of event counts, open sessions, and the four injected conflicts —
but does **not** mean every SYNC-07 acceptance criterion is met. These three are intentionally deferred, not
silently dropped:

1. **Six-checkpoint zone counts.** The spec's own assertion list (step 4.5) includes "zone counts equal oracle at 6
   checkpoints." This harness never computes a per-zone occupancy figure at all, at any point in the run. A real
   implementation would need `oracle.mjs` to track zone assignment and occupancy over the virtual timeline (reusing
   `packages/sync-rules`'s already-tested `occupancy.ts` as the independent model it is built to be, per SYNC-04),
   `run.mjs` to compute the same from the real database (likely via `v_zone_now` or the raw `open_sessions`/`events`
   rows) at 6 points spread across the run, and a new assertion comparing them. Not attempted here: a materially
   larger piece of work than a review-feedback fix, and a decision about _when_ in the virtual timeline the 6
   checkpoints should fall is itself open.
2. **Seeded-sync-bug detection, end to end.** The spec names this as one of the harness's own self-tests
   (`T-SYNC-07-*`: "detection of an intentionally broken sync"). `oracle.test.mjs`'s T-SYNC-07-N1 case demonstrates
   that the _comparison_ `run.mjs` performs would catch a missing conflict — but nothing here deliberately
   introduces a real bug into the sync pipeline this harness actually drives (for example, a temporarily disabled
   conflict-detector trigger) and confirms `run.mjs` itself exits non-zero against it. The N1 case is evidence the
   mechanism works; it is not the end-to-end demonstration the spec asks for.
3. **The `network_layer_covered` report flag** (spec edge case 11) is now implemented (`report.mjs`'s
   `networkLayerCovered` field, always `false` here) — this one is **resolved**, listed for completeness since it
   was asked about together with the two above.

Every report this harness writes carries an `acceptanceGaps` array (JSON) naming gaps 1 and 2 explicitly, so a
reader of a report file alone — not just this README — sees them without having to already know to look here.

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

**Not covered:** C4 (server 500 for 10 minutes) has no real HTTP boundary to inject a 500 into, since this harness
calls `ingest_events()` directly. **This stays true after both rounds of review fixes below** — it is a property of
how this harness reaches the database, not something a test addition closes.

## What changed in review (Akanksha, 30 Nov 2026 — two rounds)

**Round 1:**

1. **Determinism bug**: the clock-skew injection (C6) read `Date.now()` directly inside `generateScenario()`, so two
   calls with the identical seed could produce different event lists — contradicting this file's own "deterministic
   given a seed" claim. Fixed by taking `nowMs` as an explicit parameter (default `Date.now()` for a real run, a
   fixed value in tests): `generateScenario` is now a pure function of `seed` _and_ `nowMs` together, and `run.mjs`
   captures one `nowMs` up front and passes the same value to both the scenario and the oracle.
2. **Idempotency assertion was too weak**: the C1/C3 check only compared database row counts before and after
   resending a batch, never checking that the returned `results` actually said `DUPLICATE` for every event (a
   bug that silently discarded events, say, could pass the row-count check by accident). `run.mjs` now asserts
   directly on each resend's own `accepted`/`duplicates`/`rejected` totals.

**Round 2:**

3. **No environment guard on a tool that deletes rows as a superuser**: `db.mjs` previously ran `docker exec`
   against a hardcoded container name with no verification that it was actually the local dev stack — no check for
   a remote `DOCKER_HOST`/`DOCKER_CONTEXT`, a forwarded-but-remote local-looking socket, or the container actually
   being this project's own Supabase Postgres. `db.mjs` now exports `checkLocalEnvironment()`, which **reuses**
   `scripts/test-db.mjs`'s own exported guards (`assertLocalEnvironment`, `localDockerProblem`,
   `containerIdentityProblem`) rather than a second, divergent implementation of "is this local" — the same checks
   `pnpm test:db` itself is built on. `run.mjs` calls it before touching the database at all. (Deliberately not
   reused: `test-db.mjs`'s `checkPrerequisites` also requires `pgtap` enabled, which this tool does not use and
   which a fresh `supabase db reset` always disables — requiring it here would make this tool fail for a reason
   that has nothing to do with the safety property being checked.)
4. **The conflict assertion compared only a count**: two totals matching by coincidence, while the actual conflict
   types or which one resolved were wrong, would have passed. `run.mjs` now canonicalizes both sides to
   `type:key:status` triples (the oracle's `key` is the same value the database calls `dedupe_key`) and compares
   the exact sets.
5. **The Docker-free unit tests were not in CI**: `tools/sim/{scenario,oracle,network,db,report}.test.mjs` are now in
   `pnpm test:scripts`, so they run on every PR via `pnpm check`. `run.mjs` itself still needs Docker and the local
   Supabase stack, which CI's regular per-PR jobs do not provide, so it stays out of `pnpm check` — the spec's own
   "definition of done" says this harness runs in a manual CI job, not the regular one.

## Run it

Needs the local Supabase stack (`npx supabase@2.122.0 start`, or `db reset` for a clean one) and Docker, the same as
`pnpm test:db`. **Writes to, and cleans up, the local stack's own database — never a hosted project** (there isn't
one to point it at), and refuses to run at all (`checkLocalEnvironment()`, `db.mjs`) unless it can verify the target
really is this project's own local Supabase Postgres container — the same guards `pnpm test:db` enforces.

```text
node tools/sim/run.mjs [seed] [vehicles]
# defaults: seed 20261130, 300 vehicles
```

Prints each assertion, writes a JSON and a text report to `tools/sim/reports/` (gitignored: a report is a run
artifact, not source), and exits non-zero if anything failed.

## Tests that exist

```text
node --test tools/sim/scenario.test.mjs tools/sim/oracle.test.mjs tools/sim/network.test.mjs tools/sim/db.test.mjs tools/sim/report.test.mjs
```

25 cases, no Docker needed: scenario determinism given the SAME seed and now, including that a different `nowMs`
changes only the clock-skew injection's own timestamp and nothing else (T-SYNC-07-U1), the shape of each injection,
the oracle against hand-made scenarios including the clean case, duplicate exit, orphan exit auto-resolution, clock
skew and the schema-version rejection (T-SYNC-07-U2), a demonstration that the harness's own comparison actually
catches a missing conflict rather than passing vacuously (T-SYNC-07-N1), the outage-batching rules in isolation,
and the local-environment guard refusing a remote `DOCKER_HOST`/`DOCKER_CONTEXT` before any Docker call.
In `pnpm test:scripts`, so they run on every PR via `pnpm check` (per Akanksha's review on #97). `run.mjs` itself
stays out of `pnpm check` on purpose, though: it needs Docker and the local Supabase stack, which CI's regular
per-PR jobs do not provide, and the spec's own "definition of done" says this harness runs in a manual CI job, not
the regular one.

## Runs so far (30 Nov 2026, local stack only)

| Seed     | Vehicles | Result                | Notes                                         |
| -------- | -------- | --------------------- | --------------------------------------------- |
| 20261130 | 50       | 8/8 assertions passed | Before any review fixes                       |
| 20261130 | 300      | 9/9 assertions passed | After round 1 (determinism, idempotency)      |
| 7        | 300      | 9/9 assertions passed | After round 1                                 |
| 999999   | 300      | 9/9 assertions passed | After round 1                                 |
| 20261130 | 300      | 9/9 assertions passed | After round 2 (env guard, exact conflict set) |
| 7        | 300      | 9/9 assertions passed | After round 2                                 |
| 999999   | 300      | 9/9 assertions passed | After round 2                                 |

The env guard itself was confirmed to refuse (before touching the database) with `DOCKER_HOST` set to a remote
address.

Not re-covered by these reruns, and not claimed to be: a staging Supabase project and real `GATE-01`/`GATE-02`
devices (neither exists in this environment — see the Status table above), and chaos case C4 (no real HTTP boundary
to inject a 500 into, see "What it simulates" above).

Do not read timing from these runs: this harness measures correctness (lost/duplicated sessions, conflict
detection), not latency, and a single `docker exec psql` connection on a laptop says nothing about a real network or
a staging project's own performance.
