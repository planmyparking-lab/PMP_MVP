import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";
import { writeReport } from "./report.mjs";

test("the JSON report carries network_layer_covered and acceptance_gaps explicitly, not only as README prose", () => {
  const result = writeReport({
    seed: 1,
    assertions: [{ name: "a", pass: true, detail: "" }],
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    notCovered: ["something"],
  });
  const json = JSON.parse(readFileSync(result.jsonPath, "utf8"));
  assert.equal(json.networkLayerCovered, false);
  assert.ok(Array.isArray(json.acceptanceGaps) && json.acceptanceGaps.length > 0);
  assert.ok(json.acceptanceGaps.some((g) => /zone count/i.test(g)));
  assert.ok(json.acceptanceGaps.some((g) => /seeded-sync-bug|broken sync/i.test(g)));
  const text = readFileSync(result.textPath, "utf8");
  assert.ok(text.includes("network_layer_covered: false"));
  rmSync(result.jsonPath);
  rmSync(result.textPath);
});
