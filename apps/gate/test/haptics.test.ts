import { beforeEach, describe, expect, it, vi } from "vitest";

const notificationAsync = vi.fn<(type: string) => Promise<void>>();

vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
  notificationAsync: (type: string) => notificationAsync(type),
}));

const { hapticAboveCapacityConfirm, hapticTokenSaved } = await import("../src/ui/haptics");
const { recentLogLines, resetLogForTests } = await import("../src/lib/log");

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("haptics (OQ-44)", () => {
  beforeEach(() => {
    notificationAsync.mockReset();
    resetLogForTests();
  });

  it("uses the success pattern for a saved token and the warning one above capacity", async () => {
    notificationAsync.mockResolvedValue(undefined);
    hapticTokenSaved();
    hapticAboveCapacityConfirm();
    await settle();
    expect(notificationAsync.mock.calls).toEqual([["success"], ["warning"]]);
    expect(recentLogLines(10)).toEqual([]);
  });

  it("never throws, and logs a rejected call", async () => {
    notificationAsync.mockRejectedValue(new TypeError("unavailable"));
    expect(() => hapticTokenSaved()).not.toThrow();
    await settle();
    expect(recentLogLines(10).map((entry) => entry.line)).toEqual([
      "haptic_failed cue=token_saved error=TypeError",
    ]);
  });

  it("never throws, and logs a native call that throws synchronously", async () => {
    notificationAsync.mockImplementation(() => {
      throw new Error("no vibrator");
    });
    expect(() => hapticAboveCapacityConfirm()).not.toThrow();
    await settle();
    expect(recentLogLines(10).map((entry) => entry.line)).toEqual([
      "haptic_failed cue=above_capacity_confirm error=Error",
    ]);
  });
});
