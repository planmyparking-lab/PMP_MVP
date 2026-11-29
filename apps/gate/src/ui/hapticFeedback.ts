/**
 * Confirm feedback by vibration (OQ-44: GATE-01 token confirm, GATE-08 above-capacity confirm).
 *
 * Haptics add to the visible confirm state on screen, they never replace it, so a phone with
 * vibration off, or a call that fails, changes nothing: `playHaptic` never throws and never
 * waits. The driver is passed in so this stays testable without the native module
 * (`haptics.ts` binds it to `expo-haptics`).
 */

/** Where a vibration is used. Success = token saved; warning = a count above capacity needs confirming. */
export type HapticCue = "TOKEN_SAVED" | "ABOVE_CAPACITY_CONFIRM";

export type HapticDriver = {
  success: () => Promise<void>;
  warning: () => Promise<void>;
};

export function playHaptic(driver: HapticDriver, cue: HapticCue): void {
  try {
    const run = cue === "TOKEN_SAVED" ? driver.success : driver.warning;
    void run().catch(() => undefined);
  } catch {
    // A missing or broken vibration motor must not block a save.
  }
}
