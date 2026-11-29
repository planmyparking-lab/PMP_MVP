import { describe, expect, it } from "vitest";

import { playHaptic, type HapticDriver } from "../src/ui/hapticFeedback";

function recorder(overrides: Partial<HapticDriver> = {}) {
  const calls: string[] = [];
  const driver: HapticDriver = {
    success: () => {
      calls.push("success");
      return Promise.resolve();
    },
    warning: () => {
      calls.push("warning");
      return Promise.resolve();
    },
    ...overrides,
  };
  return { calls, driver };
}

describe("playHaptic (OQ-44)", () => {
  it("uses the success pattern for a saved token and the warning one for above capacity", () => {
    const { calls, driver } = recorder();
    playHaptic(driver, "TOKEN_SAVED");
    playHaptic(driver, "ABOVE_CAPACITY_CONFIRM");
    expect(calls).toEqual(["success", "warning"]);
  });

  it("never throws when the driver throws or rejects", async () => {
    const { driver } = recorder({
      success: () => {
        throw new Error("no vibrator");
      },
      warning: () => Promise.reject(new Error("unavailable")),
    });
    expect(() => playHaptic(driver, "TOKEN_SAVED")).not.toThrow();
    expect(() => playHaptic(driver, "ABOVE_CAPACITY_CONFIRM")).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
