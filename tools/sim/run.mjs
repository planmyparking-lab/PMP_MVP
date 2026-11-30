#!/usr/bin/env node
// SYNC-07 simulation harness (member-01-afzal.md). Drives two virtual gate devices through a seeded 300-vehicle,
// compressed-6-hour scenario against the LOCAL Supabase Postgres container (see README.md's Status table for why:
// no staging project exists to run this against, which the spec itself names as a precondition), through the real
// ingest_events() RPC -- not a mock -- then compares the resulting database state to an independent oracle.
// Usage: node tools/sim/run.mjs [seed] [vehicles]
import { randomUUID } from "node:crypto";
import { generateScenario } from "./scenario.mjs";
import { computeOracle } from "./oracle.mjs";
import { planBatches } from "./network.mjs";
import { checkLocalEnvironment, ingestAsDevice, queryColumn, runSql } from "./db.mjs";
import { writeReport } from "./report.mjs";

const seed = Number(process.argv[2] ?? 20261130);
const vehicles = Number(process.argv[3] ?? 300);

async function main() {
  // Before anything else, including the fixture insert below: this tool runs as a superuser and its cleanup
  // deletes rows, so it must refuse to run against anything but the local dev stack (see db.mjs's own comment).
  checkLocalEnvironment();

  const startedAt = new Date().toISOString();
  const assertions = [];
  const ok = (name, pass, detail = "") => assertions.push({ name, pass: Boolean(pass), detail });

  // A dedicated test facility, never a real one (SYNC-07 rule 8). Entity ids are fresh random UUIDs every run --
  // only the SCENARIO (arrivals, injections) is seeded/deterministic, not these fixture ids, so repeat runs never
  // collide with a previous run's leftover data even if an earlier run's cleanup somehow failed.
  const orgId = randomUUID();
  const facilityId = randomUUID();
  const zoneId = randomUUID();
  const deviceAId = randomUUID();
  const deviceBId = randomUUID();
  const staffAId = randomUUID();
  const staffBId = randomUUID();
  const authAId = randomUUID();
  const authBId = randomUUID();

  runSql(`
insert into public.organizations (id, name) values ('${orgId}', 'SYNC-07 sim');
insert into public.facilities (id, org_id, name, timezone, slot_count)
  values ('${facilityId}', '${orgId}', 'SYNC-07 sim facility', 'Asia/Kolkata', 500);
insert into public.zones (id, facility_id, name, capacity, vehicle_class)
  values ('${zoneId}', '${facilityId}', 'Main', 500, 'CAR');
insert into public.staff (id, facility_id, name, pin_hash, pin_salt, active) values
  ('${staffAId}', '${facilityId}', 'Sim Guard A', 'x', 'y', true),
  ('${staffBId}', '${facilityId}', 'Sim Guard B', 'x', 'y', true);
insert into auth.users (id, email) values
  ('${authAId}', 'sim-device-a@example.test'),
  ('${authBId}', 'sim-device-b@example.test');
insert into public.devices (id, facility_id, name, auth_user_id) values
  ('${deviceAId}', '${facilityId}', 'Sim Device A', '${authAId}'),
  ('${deviceBId}', '${facilityId}', 'Sim Device B', '${authBId}');
`);

  try {
    // One "now" for both the scenario's clock-skew injection and the oracle's own CLOCK_SKEW check, captured once,
    // before either runs: generateScenario() is otherwise a pure function of its inputs (seed included), and the
    // oracle must judge "ahead of received_at" against the same reference point the scenario used to construct it.
    const nowMs = Date.now();
    const { events, injected } = generateScenario({
      seed,
      vehicles,
      facilityId,
      zoneId,
      deviceAId,
      deviceBId,
      staffAId,
      staffBId,
      nowMs,
    });
    const deviceIds = [
      { id: deviceAId, authId: authAId },
      { id: deviceBId, authId: authBId },
    ];
    // The oracle must replay events in the SAME order they are actually submitted, not the scenario's own combined
    // order: two devices sync independently, with no ordering guarantee between them in reality either, and this
    // harness submits every one of device A's events before any of device B's (see the loop below) -- an earlier
    // version of this harness passed the scenario's raw combined order to computeOracle instead, and the two
    // orders disagreeing produced a real, reproducible mismatch (an injected duplicate-exit's session picking up
    // an extra, order-dependent ORPHAN_EXIT) that only this fix, not a change to oracle.mjs's own rules, resolves.
    const submissionOrder = deviceIds.flatMap((d) => events.filter((e) => e.device_id === d.id));
    const expected = computeOracle(submissionOrder, nowMs);

    let accepted = 0;
    let rejected = 0;
    const outcomesByReason = {};
    let firstBatchForIdempotencyCheck = null;
    let firstBatchDevice = null;

    for (const device of deviceIds) {
      const deviceEvents = events.filter((e) => e.device_id === device.id);
      // C2 ("reboot offline with 40 unsynced events"): device A's first 40 events are held back as one outage
      // flush instead of streamed as they occur.
      const outageGroups = device.id === deviceAId ? [Math.min(40, deviceEvents.length)] : [];
      const batches = planBatches(deviceEvents, outageGroups);
      for (const batch of batches) {
        if (batch.length === 0) continue;
        const result = ingestAsDevice(device.authId, batch);
        if (!firstBatchForIdempotencyCheck) {
          firstBatchForIdempotencyCheck = batch;
          firstBatchDevice = device;
        }
        // ingest_events returns its own accepted/duplicates/rejected totals for the call, not just per-result
        // status strings, so the harness trusts those directly rather than recounting results itself.
        accepted += result.accepted;
        rejected += result.rejected;
        for (const r of result.results) {
          if (r.status !== "ACCEPTED" && r.status !== "DUPLICATE") {
            outcomesByReason[r.reason] = (outcomesByReason[r.reason] ?? 0) + 1;
          }
        }
      }
    }

    ok(
      "every accepted/rejected count matches the oracle",
      accepted === expected.accepted && rejected === expected.rejected,
      `accepted ${accepted} (expected ${expected.accepted}), rejected ${rejected} (expected ${expected.rejected}), reasons ${JSON.stringify(outcomesByReason)}`,
    );

    // C1/C3 ("kill mid-save" and "same batch sent three times" collapse to the same observable property in a
    // headless harness that calls ingest_events directly: a client that re-sends a batch it already sent (because
    // it crashed before marking the batch SENT, or because a retry fired twice) must see every event come back
    // DUPLICATE, not ACCEPTED again, and must create no second open_sessions row or conflict.
    const before = {
      events: queryColumn(
        `select count(*) from public.events where facility_id = '${facilityId}'`,
      )[0],
      openSessions: queryColumn(
        `select count(*) from public.open_sessions where facility_id = '${facilityId}'`,
      )[0],
    };
    const resendResults = [];
    for (let i = 0; i < 2; i++)
      resendResults.push(ingestAsDevice(firstBatchDevice.authId, firstBatchForIdempotencyCheck));
    const allDuplicate = resendResults.every(
      (r) =>
        r.accepted === 0 &&
        r.rejected === 0 &&
        r.duplicates === firstBatchForIdempotencyCheck.length,
    );
    ok(
      "every event in a resent batch comes back DUPLICATE, both times, not just ACCEPTED once more",
      allDuplicate,
      `resend totals: ${JSON.stringify(resendResults.map((r) => ({ accepted: r.accepted, duplicates: r.duplicates, rejected: r.rejected })))}, batch size ${firstBatchForIdempotencyCheck.length}`,
    );
    const after = {
      events: queryColumn(
        `select count(*) from public.events where facility_id = '${facilityId}'`,
      )[0],
      openSessions: queryColumn(
        `select count(*) from public.open_sessions where facility_id = '${facilityId}'`,
      )[0],
    };
    ok(
      "resending an already-accepted batch twice more creates no new event or open_sessions row (C1/C3)",
      before.events === after.events && before.openSessions === after.openSessions,
      `events ${before.events} -> ${after.events}, open_sessions ${before.openSessions} -> ${after.openSessions}`,
    );

    const actualOpenSessions = Number(
      queryColumn(
        `select count(*) from public.open_sessions where facility_id = '${facilityId}'`,
      )[0],
    );
    ok(
      "open_sessions count matches the oracle",
      actualOpenSessions === expected.openSessionCount,
      `actual ${actualOpenSessions}, expected ${expected.openSessionCount}`,
    );

    const conflictRows = runSql(
      `select type, dedupe_key, status from public.sync_conflicts where facility_id = '${facilityId}' order by type`,
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [type, dedupe_key, status] = l.split("|");
        return { type, dedupe_key, status };
      });
    // A real set comparison, not just a count: the oracle's `key` is the same value the DB calls `dedupe_key`
    // (session id for DUPLICATE_EXIT/ORPHAN_EXIT, the event's own id for CLOCK_SKEW -- 0006_conflict_detector.sql),
    // so every {type, key, status} triple is checked, not only how many rows exist (two counts matching by
    // coincidence, while the actual types or which row resolved were wrong, must not pass this assertion).
    const canon = (rows) =>
      rows
        .map((r) => `${r.type}:${r.key ?? r.dedupe_key}:${r.status}`)
        .sort()
        .join(",");
    const actualCanon = canon(conflictRows);
    const expectedCanon = canon(expected.conflicts);
    ok(
      "the exact set of conflicts (type, dedupe key, status) matches the oracle, not just the count",
      actualCanon === expectedCanon,
      `actual: ${actualCanon || "(none)"}\nexpected: ${expectedCanon || "(none)"}`,
    );

    const dup = conflictRows.find((c) => c.type === "DUPLICATE_EXIT");
    ok(
      "the injected cross-device duplicate exit is flagged, open",
      Boolean(dup && dup.status === "OPEN"),
      JSON.stringify(dup),
    );

    const orphan = conflictRows.find((c) => c.type === "ORPHAN_EXIT");
    ok(
      "the injected late-arriving entry's ORPHAN_EXIT auto-resolved once the entry arrived",
      Boolean(orphan && orphan.status === "RESOLVED"),
      JSON.stringify(orphan),
    );

    const skew = conflictRows.find(
      (c) => c.type === "CLOCK_SKEW" && c.dedupe_key === injected.clockSkewEventId,
    );
    ok(
      "the injected skewed-clock event is flagged, open",
      Boolean(skew && skew.status === "OPEN"),
      JSON.stringify(skew),
    );

    const schemaTooOldAccepted =
      Number(
        queryColumn(
          `select count(*) from public.events where id = '${injected.schemaTooOldEventId}' and facility_id = '${facilityId}'`,
        )[0],
      ) === 0;
    ok(
      "the injected below-minimum-schema-version event was rejected, never inserted",
      schemaTooOldAccepted,
    );
  } finally {
    // Cleanup by facility id (SYNC-07 rule 8), children before parents.
    runSql(`
delete from public.sync_conflicts where facility_id = '${facilityId}';
delete from public.open_sessions where facility_id = '${facilityId}';
delete from public.events where facility_id = '${facilityId}';
delete from public.devices where facility_id = '${facilityId}';
delete from public.staff where facility_id = '${facilityId}';
delete from public.zones where facility_id = '${facilityId}';
delete from public.facilities where id = '${facilityId}';
delete from public.organizations where id = '${orgId}';
delete from auth.users where id in ('${authAId}', '${authBId}');
`);
  }

  const finishedAt = new Date().toISOString();
  const notCovered = [
    "C4 (server 500 for 10 minutes): no real HTTP boundary exists -- this harness calls ingest_events directly " +
      "against a local Postgres, never over HTTP, so there is no 500 response to inject.",
    "The end-to-end variant (real GATE-01/02 flows on real devices) and any run against a staging Supabase " +
      "project: neither exists in this environment (README.md's Status table).",
  ];
  const { passed, jsonPath, textPath } = writeReport({
    seed,
    assertions,
    startedAt,
    finishedAt,
    notCovered,
  });
  for (const a of assertions)
    console.log(`[${a.pass ? "ok" : "FAIL"}] ${a.name}${a.pass ? "" : ` -- ${a.detail}`}`);
  console.log(`\nReport written to ${textPath} (and ${jsonPath})`);
  if (!passed) {
    console.error("\nFAILED: at least one assertion did not hold.");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
