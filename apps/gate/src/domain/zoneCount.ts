/**
 * Zone-count validation and gap display (GATE-08 sequence 4.3, rules; logs feed MET-01).
 *
 * Rule (GATE-08 seq 4.3, as decided in OQ-43): an integer from 0 to capacity + 50, a fixed
 * buffer. Above capacity the screen warns and asks for confirmation; above capacity + 50 the
 * count is refused. This is the reading D.8-U2 tests (capacity 50: 76 is "warn + confirm").
 *
 * Persistence: the merged IC-01 ZONE_COUNT payload (zone_id, counted, system_count_at_time) can
 * represent the submitted data; the screen writes it through writeEvent (see app/zone-count.tsx).
 */

/** The only safety limit rule (OQ-43). Kept as a named value for the status and diagnostics screens. */
export type SafetyLimitMode = "ABSOLUTE_PLUS_50";
export const ACTIVE_SAFETY_LIMIT_MODE: SafetyLimitMode = "ABSOLUTE_PLUS_50";

/** How far above capacity a count may go before it is refused. */
export const ZONE_COUNT_BUFFER = 50;

export type ZoneCountValidation =
  | { ok: true; warning?: "ABOVE_CAPACITY" }
  | { ok: false; issue: "NOT_AN_INTEGER" | "NEGATIVE" | "ABOVE_SAFETY_LIMIT" | "INVALID_CAPACITY" };

export function zoneSafetyLimit(capacity: number): number {
  return capacity + ZONE_COUNT_BUFFER;
}

export function validateZoneCount(actualCount: number, capacity: number): ZoneCountValidation {
  if (!Number.isInteger(capacity) || capacity < 0) return { ok: false, issue: "INVALID_CAPACITY" };
  if (!Number.isInteger(actualCount)) return { ok: false, issue: "NOT_AN_INTEGER" };
  if (actualCount < 0) return { ok: false, issue: "NEGATIVE" };
  if (actualCount > zoneSafetyLimit(capacity)) return { ok: false, issue: "ABOVE_SAFETY_LIMIT" };
  return actualCount > capacity ? { ok: true, warning: "ABOVE_CAPACITY" } : { ok: true };
}

export type ZoneGap = {
  /** actual − system; negative means the system over-counts (drift to reconcile). */
  gap: number;
  direction: "OVER" | "UNDER" | "EXACT";
};

/**
 * Gap shown to the guard ("app shows the system value and gap", GATE-08 behaviour) and logged
 * per zone for MET-01 (gap magnitude). actual = what the guard counted; system = the displayed
 * occupancy from `observeOccupancy` (IC-02).
 */
export function zoneGap(actualCount: number, systemCount: number): ZoneGap {
  const gap = actualCount - systemCount;
  if (gap > 0) return { gap, direction: "OVER" };
  if (gap < 0) return { gap, direction: "UNDER" };
  return { gap: 0, direction: "EXACT" };
}
