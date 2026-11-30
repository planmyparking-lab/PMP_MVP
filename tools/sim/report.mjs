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

  writeFileSync(
    jsonPath,
    JSON.stringify({ seed, startedAt, finishedAt, passed, assertions, notCovered }, null, 2) + "\n",
  );

  const lines = [
    `SYNC-07 simulation run -- seed ${seed}`,
    `Started:  ${startedAt}`,
    `Finished: ${finishedAt}`,
    `Result:   ${passed ? "PASSED" : "FAILED"}`,
    "",
    ...assertions.map(
      (a) => `  [${a.pass ? "ok" : "FAIL"}] ${a.name}${a.pass ? "" : ` -- ${a.detail}`}`,
    ),
    "",
    "Not covered by this run:",
    ...notCovered.map((n) => `  - ${n}`),
    "",
  ];
  writeFileSync(textPath, lines.join("\n"));

  return { passed, jsonPath, textPath };
}
