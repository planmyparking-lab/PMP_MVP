import { describe, expect, it } from "vitest";

import {
  PIN_PBKDF2_ITERATIONS,
  PIN_PBKDF2_KEY_BYTES,
  PIN_SALT_BYTES,
  bytesToHex,
  constantTimeEqual,
  countsTowardLockout,
  derivePinKey,
  hexToBytes,
  verifyPin,
  type StaffPinRecord,
} from "../src/auth/pinAuth";

/**
 * T-GATE-09 PIN verification (offline). Every expected hash below was computed independently
 * with Node's `crypto.pbkdf2Sync(pin, salt, 100000, 32, "sha256")`, not with the library under
 * test; the four short vectors are the same ones `supabase/tests/set_staff_pin.test.sql` asserts
 * for the database function, so both halves are held to the same answers.
 *
 * The two full-strength vectors (PIN 7319 with the 32-byte salt, PIN 123456 with the 16-byte
 * salt) were also produced by running PR #84's own `pbkdf2_hmac_sha256()` SQL function in
 * PostgreSQL 16 and came out identical, so a hash written by `set_staff_pin()` verifies here.
 */

const STAFF = "0190a000-0000-7000-8000-0000000000a1";
const OTHER_STAFF = "0190a000-0000-7000-8000-0000000000a2";

const SALT_32 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const HASH_7319_SALT_32 = "5a2fcef16e3d3dcb981eed3347070ad6716330e8162ced99aaf0eb23fc257492";
const SALT_16 = "00112233445566778899aabbccddeeff";
const HASH_123456_SALT_16 = "1d44f879854c5e777dd01c8275d58b1e976e7038ae2860fd82d69d1d2f3d610b";
const HASH_0000_SALT_16 = "c60064d3d5d63d0940ff484da6e2cd214fdffbcbc75f58c767d20ae24ea73dc5";
const HASH_7319_SALT_16 = "68d497830d34c9e8097592af6654b274ae057a48694fb988e80be42e7cfbc53d";

/**
 * Two rows exactly as `supabase/seed/generate.mjs` writes them (first two guards of the first
 * facility, PINs 1111 and 2222): bare hex hash, 16-byte salt stored as hex. If the generator's
 * format ever drifts from `set_staff_pin()` again, these stop verifying.
 */
const SEEDED = [
  {
    pin: "1111",
    pinSalt: "be8a02ac4c2db21d4003da5ea3820ce8",
    pinHash: "fbfe76a2f71c99fd3a6d90a6776cb2d71c6de4b57c981a72164ae10b3c91e329",
  },
  {
    pin: "2222",
    pinSalt: "c0b490c9ad77f0603c92322e9f592055",
    pinHash: "6279c6a6842e006a50914ea421ab9ef6bc991283052395b72182632fce6c827a",
  },
];

function record(overrides: Partial<StaffPinRecord> = {}): StaffPinRecord {
  return {
    staffId: STAFF,
    pinHash: HASH_7319_SALT_16,
    pinSalt: SALT_16,
    active: true,
    ...overrides,
  };
}

describe("scheme parameters (OQ-74)", () => {
  it("are PBKDF2-HMAC-SHA256 at 100,000 iterations with a 32-byte key and a 16-byte salt", () => {
    expect(PIN_PBKDF2_ITERATIONS).toBe(100_000);
    expect(PIN_PBKDF2_KEY_BYTES).toBe(32);
    expect(PIN_SALT_BYTES).toBe(16);
  });
});

describe("derivePinKey: known-answer vectors", () => {
  const salt = new TextEncoder().encode("salt");
  const hexOf = async (pin: string, bytes: Uint8Array, iterations: number) =>
    bytesToHex(await derivePinKey(pin, bytes, iterations));

  it("matches the same vectors as set_staff_pin.test.sql", async () => {
    expect(await hexOf("password", salt, 1)).toBe(
      "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
    );
    expect(await hexOf("password", salt, 2)).toBe(
      "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43",
    );
    expect(await hexOf("password", salt, 4096)).toBe(
      "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a",
    );
    expect(await hexOf("1234", new TextEncoder().encode("abc"), 10)).toBe(
      "47077125208fd83de057de0b010b9fc628514f161567374b062772f859f14310",
    );
  });

  it("matches full-strength (100,000 iteration) hashes for 16- and 32-byte salts", async () => {
    expect(await hexOf("7319", hexToBytes(SALT_32)!, PIN_PBKDF2_ITERATIONS)).toBe(
      HASH_7319_SALT_32,
    );
    expect(await hexOf("7319", hexToBytes(SALT_16)!, PIN_PBKDF2_ITERATIONS)).toBe(
      HASH_7319_SALT_16,
    );
    expect(await hexOf("123456", hexToBytes(SALT_16)!, PIN_PBKDF2_ITERATIONS)).toBe(
      HASH_123456_SALT_16,
    );
    expect(await hexOf("0000", hexToBytes(SALT_16)!, PIN_PBKDF2_ITERATIONS)).toBe(
      HASH_0000_SALT_16,
    );
  });
});

describe("hexToBytes", () => {
  it("decodes hex of either case and rejects everything else", () => {
    expect(Array.from(hexToBytes("00ff10")!)).toEqual([0, 255, 16]);
    expect(Array.from(hexToBytes("AbCd")!)).toEqual([171, 205]);
    for (const bad of ["", "abc", "zz", "12 34", "0x12", "12\n", "ÿ0"]) {
      expect(hexToBytes(bad)).toBeNull();
    }
  });
});

describe("constantTimeEqual", () => {
  it("is true only for identical bytes, including different lengths and empty input", () => {
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 0]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });
});

describe("verifyPin", () => {
  it("accepts the right PIN for the synced record", async () => {
    expect(await verifyPin(STAFF, "7319", record())).toEqual({ ok: true });
  });

  it("accepts a six-digit PIN", async () => {
    const r = record({ pinSalt: SALT_16, pinHash: HASH_123456_SALT_16 });
    expect(await verifyPin(STAFF, "123456", r)).toEqual({ ok: true });
  });

  it("refuses a salt that is not 16 bytes, even when the hash matches it", async () => {
    // HASH_7319_SALT_32 is the right PBKDF2 output for this 32-byte salt, but set_staff_pin()
    // never writes one, so such a row is not ours and must not log anyone in.
    const r = record({ pinSalt: SALT_32, pinHash: HASH_7319_SALT_32 });
    expect(await verifyPin(STAFF, "7319", r)).toEqual({ ok: false, reason: "CORRUPT_RECORD" });
  });

  it("verifies the demo rows written by supabase/seed/generate.mjs", async () => {
    for (const row of SEEDED) {
      const r = record({ pinSalt: row.pinSalt, pinHash: row.pinHash });
      expect(await verifyPin(STAFF, row.pin, r)).toEqual({ ok: true });
    }
  });

  it("accepts a PIN with leading zeros", async () => {
    const r = record({ pinSalt: SALT_16, pinHash: HASH_0000_SALT_16 });
    expect(await verifyPin(STAFF, "0000", r)).toEqual({ ok: true });
  });

  it("accepts upper-case hex in the stored record", async () => {
    const r = record({ pinSalt: SALT_16.toUpperCase(), pinHash: HASH_7319_SALT_16.toUpperCase() });
    expect(await verifyPin(STAFF, "7319", r)).toEqual({ ok: true });
  });

  it("reports MISMATCH for a wrong PIN, including a near miss and a longer PIN", async () => {
    for (const wrong of ["7318", "0000", "73190", "731", "1234"]) {
      const result = await verifyPin(STAFF, wrong, record());
      expect(result.ok).toBe(false);
      if (wrong.length >= 4 && wrong.length <= 6) {
        expect(result).toEqual({ ok: false, reason: "MISMATCH" });
      }
    }
  });

  it("does not verify a PIN against another guard's salt and hash", async () => {
    const other = record({ pinSalt: SALT_16, pinHash: HASH_123456_SALT_16 });
    expect(await verifyPin(STAFF, "7319", other)).toEqual({ ok: false, reason: "MISMATCH" });
  });

  it("refuses a deactivated guard even with the right PIN", async () => {
    expect(await verifyPin(STAFF, "7319", record({ active: false }))).toEqual({
      ok: false,
      reason: "INACTIVE",
    });
  });

  it("refuses a record that belongs to a different guard than the one picked", async () => {
    expect(await verifyPin(OTHER_STAFF, "7319", record())).toEqual({
      ok: false,
      reason: "WRONG_STAFF",
    });
  });

  it("refuses PINs that are not 4 to 6 digits without deriving anything", async () => {
    for (const bad of ["", "123", "1234567", "12a4", "12 4", "１２３４"]) {
      expect(await verifyPin(STAFF, bad, record())).toEqual({ ok: false, reason: "BAD_PIN_SHAPE" });
    }
  });

  it("fails closed when no hash or salt is on the phone", async () => {
    for (const r of [
      record({ pinHash: null }),
      record({ pinSalt: null }),
      record({ pinHash: undefined }),
      record({ pinSalt: "" }),
    ]) {
      expect(await verifyPin(STAFF, "7319", r)).toEqual({ ok: false, reason: "NO_PIN_SET" });
    }
  });

  it("fails closed on a malformed or wrong-size hash or salt", async () => {
    for (const r of [
      record({ pinHash: "not-hex" }),
      record({ pinSalt: "abc" }),
      record({ pinHash: HASH_7319_SALT_16.slice(0, 62) }),
      record({ pinHash: `${HASH_7319_SALT_16}00` }),
      record({ pinSalt: SALT_16.slice(0, 30) }),
    ]) {
      expect(await verifyPin(STAFF, "7319", r)).toEqual({ ok: false, reason: "CORRUPT_RECORD" });
    }
  });

  it("reports CORRUPT_RECORD for the old 'pbkdf2-sha256$...' hash format", async () => {
    // The seed generator used to store `pbkdf2-sha256$100000$<hex>` (fixed in #84). A phone that
    // still has such a row from an old seed must fail closed, never log a guard in.
    const seeded = record({ pinHash: `pbkdf2-sha256$100000$${HASH_7319_SALT_16}` });
    expect(await verifyPin(STAFF, "7319", seeded)).toEqual({
      ok: false,
      reason: "CORRUPT_RECORD",
    });
  });

  it("refuses a deactivated guard whatever PIN is typed, without deriving anything", async () => {
    expect(await verifyPin(STAFF, "0000", record({ active: false }))).toEqual({
      ok: false,
      reason: "INACTIVE",
    });
  });

  it("never puts the PIN in its result", async () => {
    const result = await verifyPin(STAFF, "7318", record());
    expect(JSON.stringify(result)).not.toContain("7318");
  });
});

describe("countsTowardLockout", () => {
  it("counts a real mismatch and nothing else", async () => {
    expect(countsTowardLockout(await verifyPin(STAFF, "7318", record()))).toBe(true);
    expect(countsTowardLockout(await verifyPin(STAFF, "7319", record()))).toBe(false);
    for (const r of [
      record({ active: false }),
      record({ pinHash: null }),
      record({ pinHash: "zz" }),
    ]) {
      expect(countsTowardLockout(await verifyPin(STAFF, "7319", r))).toBe(false);
    }
    expect(countsTowardLockout(await verifyPin(STAFF, "12", record()))).toBe(false);
    expect(countsTowardLockout(await verifyPin(OTHER_STAFF, "7319", record()))).toBe(false);
  });
});
