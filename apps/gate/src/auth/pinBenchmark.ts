import { verifyPin, type StaffPinRecord } from "./pinAuth";

/**
 * Times the offline PIN check on the phone itself (T-GATE-09-U2: "20 verifications, median under
 * 300 ms on the test phone"). The DEV seed has no PIN hashes, so the login screen cannot be used
 * to measure this; a development build exposes a button that calls `runPinBenchmark` instead.
 *
 * The record below is a fixed test vector (PBKDF2-HMAC-SHA256, 100,000 iterations, 32-byte key,
 * 16-byte salt) that is not any real guard's PIN: it is the same vector `pinauth.test.ts` checks
 * against an independent Node implementation. Every run must come back correct; a benchmark that
 * got a wrong answer is reported as such instead of as a number.
 */

export const BENCH_STAFF_ID = "00000000-0000-7000-8000-00000000be7c";
export const BENCH_PIN = "123456";
export const BENCH_RECORD: StaffPinRecord = {
  staffId: BENCH_STAFF_ID,
  pinHash: "1d44f879854c5e777dd01c8275d58b1e976e7038ae2860fd82d69d1d2f3d610b",
  pinSalt: "00112233445566778899aabbccddeeff",
  active: true,
};

export const BENCH_TARGET_MEDIAN_MS = 300;
export const BENCH_DEFAULT_RUNS = 20;

export type PinBenchmark = {
  runs: number;
  firstMs: number;
  minMs: number;
  medianMs: number;
  maxMs: number;
  /** False when any run returned a wrong answer: the timings then mean nothing. */
  allCorrect: boolean;
  /** Median at or under the sheet's target. */
  withinTarget: boolean;
};

export function medianOf(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Runs `verify` `runs` times back to back and summarises the wall-clock time of each. */
export async function benchmarkPinCheck(
  runs: number,
  now: () => number,
  verify: () => Promise<boolean>,
): Promise<PinBenchmark> {
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError("runs must be a positive integer");
  const times: number[] = [];
  let allCorrect = true;
  for (let i = 0; i < runs; i += 1) {
    const started = now();
    const correct = await verify();
    times.push(now() - started);
    if (!correct) allCorrect = false;
  }
  const medianMs = medianOf(times);
  return {
    runs,
    firstMs: times[0] as number,
    minMs: Math.min(...times),
    medianMs,
    maxMs: Math.max(...times),
    allCorrect,
    withinTarget: medianMs <= BENCH_TARGET_MEDIAN_MS,
  };
}

/** The real thing: the production `verifyPin` against the fixed test vector. */
export function runPinBenchmark(now: () => number, runs: number = BENCH_DEFAULT_RUNS) {
  return benchmarkPinCheck(runs, now, async () => {
    const result = await verifyPin(BENCH_STAFF_ID, BENCH_PIN, BENCH_RECORD);
    return result.ok;
  });
}
