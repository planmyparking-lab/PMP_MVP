import assert from "node:assert/strict";
import { test } from "node:test";
import { planBatches, MAX_BATCH } from "./network.mjs";

const events = (n) => Array.from({ length: n }, (_, i) => ({ id: i }));

test("with no outage groups, batches of MAX_BATCH in order, covering every event exactly once", () => {
  const batches = planBatches(events(1200));
  assert.equal(batches.length, 3);
  assert.equal(batches[0].length, MAX_BATCH);
  assert.equal(batches[2].length, 1200 - 2 * MAX_BATCH);
  assert.deepEqual(
    batches.flat().map((e) => e.id),
    events(1200).map((e) => e.id),
  );
});

test("an outage group of 40 (C2) is sent as its own batch, held back from the ordinary stream", () => {
  const batches = planBatches(events(100), [40]);
  assert.equal(batches[0].length, 40);
  assert.deepEqual(
    batches[0].map((e) => e.id),
    events(40).map((e) => e.id),
  );
  assert.equal(batches[1].length, 60);
});

test("an outage group larger than the remaining events is clamped, not an error", () => {
  const batches = planBatches(events(10), [999]);
  assert.equal(batches.flat().length, 10);
});

test("an empty event list produces no batches", () => {
  assert.deepEqual(planBatches([]), []);
});
