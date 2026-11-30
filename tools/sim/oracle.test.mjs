import assert from "node:assert/strict";
import { test } from "node:test";
import { computeOracle, CLOCK_SKEW_THRESHOLD_MS, MIN_SCHEMA_VERSION } from "./oracle.mjs";

const T0 = Date.parse("2026-10-01T00:00:00Z");
const RECEIVED_AT = Date.now();

function entry(id, sessionId, deviceTimeMs = T0, schemaVersion = MIN_SCHEMA_VERSION) {
  return {
    id,
    type: "ENTRY",
    session_id: sessionId,
    device_time: new Date(deviceTimeMs).toISOString(),
    source: "LIVE",
    schema_version: schemaVersion,
  };
}
function exit(id, sessionId, deviceTimeMs = T0 + 60_000, schemaVersion = MIN_SCHEMA_VERSION) {
  return {
    id,
    type: "EXIT",
    session_id: sessionId,
    device_time: new Date(deviceTimeMs).toISOString(),
    source: "LIVE",
    schema_version: schemaVersion,
  };
}

test("a hand-made clean scenario (T-SYNC-07-U2): every vehicle closes, no conflicts", () => {
  const events = [entry("e1", "s1"), exit("x1", "s1"), entry("e2", "s2"), exit("x2", "s2")];
  const result = computeOracle(events, RECEIVED_AT);
  assert.equal(result.accepted, 4);
  assert.equal(result.rejected, 0);
  assert.equal(result.openSessionCount, 0);
  assert.deepEqual(result.conflicts, []);
});

test("an ENTRY with no matching EXIT stays open", () => {
  const events = [entry("e1", "s1")];
  const result = computeOracle(events, RECEIVED_AT);
  assert.equal(result.openSessionCount, 1);
});

test("a second EXIT for an already-closed session is a DUPLICATE_EXIT, open", () => {
  const events = [entry("e1", "s1"), exit("x1", "s1"), exit("x2", "s1")];
  const result = computeOracle(events, RECEIVED_AT);
  assert.deepEqual(result.conflicts, [{ type: "DUPLICATE_EXIT", key: "s1", status: "OPEN" }]);
  assert.equal(result.openSessionCount, 0);
});

test("a third EXIT for the same session does not add a second DUPLICATE_EXIT conflict", () => {
  const events = [entry("e1", "s1"), exit("x1", "s1"), exit("x2", "s1"), exit("x3", "s1")];
  const result = computeOracle(events, RECEIVED_AT);
  assert.equal(result.conflicts.filter((c) => c.type === "DUPLICATE_EXIT").length, 1);
});

test("an EXIT with no ENTRY yet is ORPHAN_EXIT, open, and resolves once the ENTRY arrives", () => {
  const events = [exit("x1", "s1")];
  const openResult = computeOracle(events, RECEIVED_AT);
  assert.deepEqual(openResult.conflicts, [{ type: "ORPHAN_EXIT", key: "s1", status: "OPEN" }]);

  const resolved = computeOracle([...events, entry("e1", "s1")], RECEIVED_AT);
  assert.deepEqual(resolved.conflicts, [{ type: "ORPHAN_EXIT", key: "s1", status: "RESOLVED" }]);
  // The late ENTRY does not open a session either (0005_open_sessions.sql: "already closed").
  assert.equal(resolved.openSessionCount, 0);
});

test("a LIVE event ahead of received_at by more than the threshold is CLOCK_SKEW", () => {
  const skewed = exit("x1", "s1", RECEIVED_AT + CLOCK_SKEW_THRESHOLD_MS + 1000);
  const result = computeOracle([entry("e1", "s1"), skewed], RECEIVED_AT);
  assert.ok(result.conflicts.some((c) => c.type === "CLOCK_SKEW" && c.key === "x1"));
});

test("a device_time behind received_at (a late upload) is never CLOCK_SKEW, however old", () => {
  const old = exit("x1", "s1", RECEIVED_AT - 365 * 24 * 60 * 60 * 1000);
  const result = computeOracle([entry("e1", "s1"), old], RECEIVED_AT);
  assert.ok(!result.conflicts.some((c) => c.type === "CLOCK_SKEW"));
});

test("an event below the minimum schema version is rejected, never reaches the session/conflict rules", () => {
  const events = [entry("e1", "s1", T0, 0)];
  const result = computeOracle(events, RECEIVED_AT);
  assert.equal(result.accepted, 0);
  assert.equal(result.rejected, 1);
  assert.equal(result.openSessionCount, 0);
});

test("detects an intentionally broken sync (T-SYNC-07-N1): a DB that is missing an expected conflict fails the comparison", () => {
  // The same comparison run.mjs performs (conflictRows.length === expected.conflicts.length, plus a find() for the
  // specific type): simulate a broken detector by using an "actual" conflict list with the DUPLICATE_EXIT dropped,
  // and confirm the comparison a real run would make actually catches it rather than passing vacuously.
  const events = [entry("e1", "s1"), exit("x1", "s1"), exit("x2", "s1")];
  const expected = computeOracle(events, RECEIVED_AT);
  const brokenActual = []; // the detector failed to insert the DUPLICATE_EXIT row
  assert.notEqual(brokenActual.length, expected.conflicts.length);
  assert.equal(
    brokenActual.find((c) => c.type === "DUPLICATE_EXIT"),
    undefined,
  );
});
