import type { StaffRow } from "@pmp/sync-rules";

import type { StaffSeed } from "./appConfig";

/**
 * Turns the synced `staff_for_device` rows (IC-06: id, name, pin_hash, pin_salt, active) into the
 * staff records the login screen and `verifyPin` read.
 *
 * ROLE (OQ-77, open): the synced row has no role, and `public.staff` has no role column, so the
 * device cannot know who is a supervisor. Until that is decided, EVERY synced guard is `GUARD`:
 * the supervisor-only paths (late wrong-class correction, back-filling an entry older than 24
 * hours) stay closed instead of opening to everyone. Fail closed, never guess a privilege.
 *
 * A deactivated guard keeps its row with `active: false`: the picker hides it and `verifyPin`
 * refuses it (SYNC-03: deactivation is a flag, never a delete).
 */
export function staffSeedsFromRows(rows: readonly StaffRow[]): StaffSeed[] {
  return rows
    .map((row) => ({
      staffId: row.id,
      name: row.name,
      role: "GUARD" as const,
      pinHash: row.pin_hash,
      pinSalt: row.pin_salt,
      active: row.active,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.staffId.localeCompare(b.staffId));
}
