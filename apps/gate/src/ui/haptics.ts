import * as Haptics from "expo-haptics";

import { playHaptic, type HapticCue, type HapticDriver } from "./hapticFeedback";

const expoDriver: HapticDriver = {
  success: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
  warning: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning),
};

/** Vibrate for a confirm point on a real phone (see `hapticFeedback.ts`). */
export function haptic(cue: HapticCue): void {
  playHaptic(expoDriver, cue);
}
