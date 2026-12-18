import { describe, expect, it } from "vitest";

import {
  BENCH_PIN,
  BENCH_RECORD,
  BENCH_STAFF_ID,
  BENCH_TARGET_MEDIAN_MS,
  benchmarkPinCheck,
  medianOf,
  runPinBenchmark,
} from "../src/auth/pinBenchmark";
import { verifyPin } from "../src/auth/pinAuth";

describe("medianOf", () => {
  it("takes the middle value, or the mean of the two middle ones", () => {
    expect(medianOf([5, 1, 3])).toBe(3);
    expect(medianOf([4, 1, 3, 2])).toBe(2.5);
    expect(medianOf([7])).toBe(7);
    expect(Number.isNaN(medianOf([]))).toBe(true);
  });
});

describe("benchmarkPinCheck", () => {
  function clockOf(durations: number[]) {
    let t = 0;
    let call = 0;
    return () => {
      // Each run reads the clock twice: the first read starts it, the second ends it.
      const value = t;
      if (call % 2 === 0) t += durations[call / 2] ?? 0;
      call += 1;
      return value;
    };
  }

  it("summarises the time of each run", async () => {
    const now = clockOf([100, 400, 200, 300, 250]);
    const result = await benchmarkPinCheck(5, now, async () => true);
    expect(result).toMatchObject({
      runs: 5,
      firstMs: 100,
      minMs: 100,
      medianMs: 250,
      maxMs: 400,
      allCorrect: true,
      withinTarget: true,
    });
  });

  it("reports a median above the target as not within it", async () => {
    const result = await benchmarkPinCheck(3, clockOf([350, 400, 500]), async () => true);
    expect(result.medianMs).toBe(400);
    expect(result.withinTarget).toBe(false);
    expect(BENCH_TARGET_MEDIAN_MS).toBe(300);
  });

  it("flags any wrong answer, because the timings then mean nothing", async () => {
    let call = 0;
    const result = await benchmarkPinCheck(3, clockOf([1, 1, 1]), async () => {
      call += 1;
      return call !== 2;
    });
    expect(result.allCorrect).toBe(false);
  });

  it("refuses zero or a fractional number of runs", async () => {
    await expect(
      benchmarkPinCheck(
        0,
        () => 0,
        async () => true,
      ),
    ).rejects.toThrow(RangeError);
    await expect(
      benchmarkPinCheck(
        1.5,
        () => 0,
        async () => true,
      ),
    ).rejects.toThrow(RangeError);
  });
});

describe("the benchmark fixture", () => {
  it("is a record the production verifyPin accepts for its own PIN, and refuses for another", async () => {
    expect(await verifyPin(BENCH_STAFF_ID, BENCH_PIN, BENCH_RECORD)).toEqual({ ok: true });
    expect(await verifyPin(BENCH_STAFF_ID, "123455", BENCH_RECORD)).toEqual({
      ok: false,
      reason: "MISMATCH",
    });
  });

  it("runs the real check end to end with a real clock, and every run is correct", async () => {
    const result = await runPinBenchmark(() => performance.now(), 3);
    expect(result.runs).toBe(3);
    expect(result.allCorrect).toBe(true);
    expect(result.minMs).toBeGreaterThan(0);
    expect(result.maxMs).toBeGreaterThanOrEqual(result.medianMs);
  });
});
