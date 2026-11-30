// SYNC-07's "report.ts": a machine-readable JSON report and a human summary, stored under tools/sim/reports/ (the
// spec's own file name for this -- not committed: see .gitignore, a report is a run artifact, not source).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPORTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "reports");

/**
 * @param {{ seed: number, assertions: {name: string, pass: boolean, detail: string}[], startedAt: string,
 *   finishedAt: string, notCovered: string[] }} run
 */
export function writeReport({ seed, assertions, startedAt, finishedAt, notCovered }) {
  mkdirSync(REPORTS_DIR, { recursive: true });
  const passed = assertions.every((a) => a.pass);
  const base = `run-${seed}-${startedAt.replace(/[:.]/g, "-")}`;
  const jsonPath = join(REPORTS_DIR, `${base}.json`);
  const textPath = join(REPORTS_DIR, `${base}.txt`);

  // network_layer_covered: the spec's own named field (member-01-afzal.md, SYNC-07 edge case 11: "Toxiproxy not
  // installable -> fall back to an in-process fake transport and record that the network layer was not covered"),
  // not left as README prose alone -- a machine reading this report can tell, without parsing text, that this run
  // never exercised a real network boundary (see network.mjs's own header comment for why).
  // acceptance_gaps: acceptance criteria this harness does not check at all, named explicitly rather than only
  // documented in README.md, so a reader of just this JSON (not the prose) still sees what "passed" does not cover.
  const networkLayerCovered = false;
  const acceptanceGaps = [
    "six-checkpoint zone counts: this run never computes or compares per-zone occupancy at any checkpoint",
    "seeded-sync-bug detection end-to-end: oracle.test.mjs proves the comparison itself catches a missing " +
      "conflict (T-SYNC-07-N1), but no run here deliberately breaks the real sync pipeline and confirms this " +
      "harness reports FAILED against it",
  ];

  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        seed,
        startedAt,
        finishedAt,
        passed,
        assertions,
        notCovered,
        networkLayerCovered,
        acceptanceGaps,
      },
      null,
      2,
    ) + "\n",
  );

  const lines = [
    `SYNC-07 simulation run -- seed ${seed}`,
    `Started:  ${startedAt}`,
    `Finished: ${finishedAt}`,
    `Result:   ${passed ? "PASSED" : "FAILED"}`,
    `network_layer_covered: ${networkLayerCovered}`,
    "",
    ...assertions.map(
      (a) => `  [${a.pass ? "ok" : "FAIL"}] ${a.name}${a.pass ? "" : ` -- ${a.detail}`}`,
    ),
    "",
    "Not covered by this run:",
    ...notCovered.map((n) => `  - ${n}`),
    "",
    "Acceptance criteria this harness does not check at all (see README.md's Status table):",
    ...acceptanceGaps.map((g) => `  - ${g}`),
    "",
  ];
  writeFileSync(textPath, lines.join("\n"));

  return { passed, jsonPath, textPath };
}
