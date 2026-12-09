import assert from "node:assert/strict";
import { test } from "node:test";
import { generateScenario } from "./scenario.mjs";

const opts = {
  seed: 42,
  vehicles: 20,
  facilityId: "fac",
  zoneId: "zone",
  deviceAId: "devA",
  deviceBId: "devB",
  staffAId: "staffA",
  staffBId: "staffB",
  // Fixed, not Date.now(): generateScenario is deterministic in its SEED and its NOW together, not in the seed
  // alone (the clock-skew injection has no other honest source for "ahead of whenever this actually runs" --
  // see scenario.mjs's own comment on nowMs). A reviewer (Akanksha) found this exact distinction missing: the
  // function used to read Date.now() internally, so two calls a few lines apart in this very test could already
  // disagree, making "the same seed produces an identical event list" true only by luck.
  nowMs: Date.parse("2026-11-30T00:00:00Z"),
};

test("the same seed AND now produce an identical event list (determinism, T-SYNC-07-U1)", () => {
  const a = generateScenario(opts);
  const b = generateScenario(opts);
  assert.deepEqual(a, b);
});

test("a different seed produces a different event list, same now", () => {
  const a = generateScenario(opts);
  const b = generateScenario({ ...opts, seed: 43 });
  assert.notDeepEqual(a.events, b.events);
});

test("a different now changes only the clock-skew injection's own timestamp, same seed", () => {
  const a = generateScenario(opts);
  const b = generateScenario({ ...opts, nowMs: opts.nowMs + 60_000 });
  const aSkew = a.events.find((e) => e.id === a.injected.clockSkewEventId);
  const bSkew = b.events.find((e) => e.id === b.injected.clockSkewEventId);
  assert.notEqual(aSkew.device_time, bSkew.device_time);
  // Everything else -- every other event, every other injected id -- is unaffected by nowMs.
  const withoutSkew = (list, skewId) => list.filter((e) => e.id !== skewId);
  assert.deepEqual(
    withoutSkew(a.events, a.injected.clockSkewEventId),
    withoutSkew(b.events, b.injected.clockSkewEventId),
  );
  assert.deepEqual(a.injected, b.injected);
});

test("every event belongs to one of the two devices named in opts", () => {
  const { events } = generateScenario(opts);
  for (const e of events)
    assert.ok(e.device_id === opts.deviceAId || e.device_id === opts.deviceBId);
});

test("the injected duplicate exit shares its session with another EXIT from the other device", () => {
  const { events, injected } = generateScenario(opts);
  const dup = events.find((e) => e.id === injected.duplicateExitEventId);
  const others = events.filter(
    (e) => e.type === "EXIT" && e.session_id === dup.session_id && e.id !== dup.id,
  );
  assert.equal(others.length, 1);
  assert.notEqual(others[0].device_id, dup.device_id);
});

test("the injected late entry is sent after its own EXIT", () => {
  const { events, injected } = generateScenario(opts);
  const entryIdx = events.findIndex((e) => e.id === injected.lateEntryEventId);
  const exitIdx = events.findIndex(
    (e) => e.type === "EXIT" && e.session_id === events[entryIdx].session_id,
  );
  assert.ok(
    exitIdx < entryIdx,
    `expected the EXIT (index ${exitIdx}) to precede the ENTRY (index ${entryIdx})`,
  );
});

test("the injected skewed-clock event's device_time is a day ahead of the given nowMs", () => {
  const { events, injected } = generateScenario(opts);
  const skew = events.find((e) => e.id === injected.clockSkewEventId);
  assert.equal(Date.parse(skew.device_time), opts.nowMs + 24 * 60 * 60 * 1000);
});

test("the injected below-minimum-version event carries schema_version 0", () => {
  const { events, injected } = generateScenario(opts);
  const bad = events.find((e) => e.id === injected.schemaTooOldEventId);
  assert.equal(bad.schema_version, 0);
});

test("produces exactly 2*vehicles + 3 events (the duplicate exit, clock-skew exit and below-version exit)", () => {
  const { events } = generateScenario(opts);
  assert.equal(events.length, 2 * opts.vehicles + 3);
});
