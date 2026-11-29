import * as Haptics from "expo-haptics";

import { addLogLine } from "../lib/log";

/**
 * Confirm feedback by vibration (OQ-44: GATE-01 token confirm, GATE-08 above-capacity confirm).
 *
 * Vibration adds to the visible confirm state on screen, it never replaces it, so these never
 * throw and never make a caller wait: a phone with vibration off, a missing native module or a
 * rejected call changes nothing on screen. A failure is still written to the gate log, so it
 * shows up in the diagnostics export if vibration ever stops working on a whole fleet.
 */

function vibrate(type: Haptics.NotificationFeedbackType, cue: string): void {
  // Promise.resolve().then(...) also turns a synchronous throw into a rejection, so one catch
  // covers both ways the native call can fail.
  void Promise.resolve()
    .then(() => Haptics.notificationAsync(type))
    .catch((error: unknown) => {
      const name = error instanceof Error ? error.name : "unknown";
      addLogLine(`haptic_failed cue=${cue} error=${name}`, new Date().toISOString());
    });
}

/** GATE-01: the entry is saved and the token is on screen. */
export function hapticTokenSaved(): void {
  vibrate(Haptics.NotificationFeedbackType.Success, "token_saved");
}

/** GATE-08: a count above capacity is waiting for the guard's confirm. */
export function hapticAboveCapacityConfirm(): void {
  vibrate(Haptics.NotificationFeedbackType.Warning, "above_capacity_confirm");
}
