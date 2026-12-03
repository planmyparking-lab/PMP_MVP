import { describe, expect, it } from "vitest";

import type { StaffRow } from "@pmp/sync-rules";

import { verifyPin } from "../src/auth/pinAuth";
import { staffSeedsFromRows } from "../src/data/syncedStaff";

/**
 * Synced staff rows → the login's staff records (OQ-77 interim: every synced guard is GUARD).
 * The hash below is PBKDF2-HMAC-SHA256, 100,000 iterations, of PIN 123456 with a 16-byte salt,
 * computed with Node's crypto (the same vector `pinauth.test.ts` uses).
 */

const SALT = "00112233445566778899aabbccddeeff"; // 16 bytes, as set_staff_pin() writes
const HASH = "1d44f879854c5e777dd01c8275d58b1e976e7038ae2860fd82d69d1d2f3d610b";

function row(id: string, name: string, overrides: Partial<StaffRow> = {}): StaffRow {
  return {
    id,
    name,
    pin_hash: HASH,
    pin_salt: SALT,
    active: true,
    updated_at: "2026-12-01T05:00:00.000000+00:00",
    ...overrides,
  };
}

describe("staffSeedsFromRows", () => {
  it("maps the synced columns and makes every guard a GUARD, whatever the row says", () => {
    const seeds = staffSeedsFromRows([
      { ...row("0190a000-0000-7000-8000-0000000000a1", "Asha"), role: "SUPERVISOR" } as StaffRow,
    ]);
    expect(seeds).toEqual([
      {
        staffId: "0190a000-0000-7000-8000-0000000000a1",
        name: "Asha",
        role: "GUARD",
        pinHash: HASH,
        pinSalt: SALT,
        active: true,
      },
    ]);
  });

  it("keeps a deactivated guard with active false instead of dropping it", () => {
    const seeds = staffSeedsFromRows([row("b", "Bela", { active: false })]);
    expect(seeds).toHaveLength(1);
    expect(seeds[0]?.active).toBe(false);
  });

  it("orders by name, then id, so the picker is stable", () => {
    const seeds = staffSeedsFromRows([row("c", "Chitra"), row("a2", "Asha"), row("a1", "Asha")]);
    expect(seeds.map((s) => s.staffId)).toEqual(["a1", "a2", "c"]);
  });

  it("returns an empty list for no rows", () => {
    expect(staffSeedsFromRows([])).toEqual([]);
  });
});

describe("a synced row verifies on the phone", () => {
  it("accepts the right PIN and refuses a wrong one, using the mapped record", async () => {
    const [seed] = staffSeedsFromRows([row("0190a000-0000-7000-8000-0000000000a1", "Asha")]);
    if (seed === undefined) throw new Error("no seed");
    const record = {
      staffId: seed.staffId,
      pinHash: seed.pinHash,
      pinSalt: seed.pinSalt,
      active: seed.active !== false,
    };
    expect(await verifyPin(seed.staffId, "123456", record)).toEqual({ ok: true });
    expect(await verifyPin(seed.staffId, "123455", record)).toEqual({
      ok: false,
      reason: "MISMATCH",
    });
  });

  it("refuses a guard who was deactivated on the server, even with the right PIN", async () => {
    const [seed] = staffSeedsFromRows([
      row("0190a000-0000-7000-8000-0000000000a1", "Asha", { active: false }),
    ]);
    if (seed === undefined) throw new Error("no seed");
    expect(
      await verifyPin(seed.staffId, "123456", {
        staffId: seed.staffId,
        pinHash: seed.pinHash,
        pinSalt: seed.pinSalt,
        active: seed.active !== false,
      }),
    ).toEqual({ ok: false, reason: "INACTIVE" });
  });
});
