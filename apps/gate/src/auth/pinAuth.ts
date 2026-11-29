import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { pinShapeError } from "./pinSession";

/**
 * Offline PIN verification (GATE-09 sequence 4, `src/auth/pinAuth.ts`).
 *
 * This is the verifying half of the scheme decided in OQ-74 and written on the database side
 * by `set_staff_pin()` (`supabase/migrations/0015_set_staff_pin.sql`). It must reproduce that
 * algorithm exactly, or no guard can ever log in:
 *
 *   PBKDF2-HMAC-SHA256, 100,000 iterations, 32-byte derived key, 16-byte random salt,
 *   password = the entered PIN as UTF-8, salt = `pin_salt` hex-decoded to raw bytes,
 *   result hex-encoded (lowercase) and compared with `pin_hash`.
 *
 * Library: `@noble/hashes` (audited, pure JavaScript, no native module, so it runs in Hermes and
 * in the Expo dev shell). The async variant yields to the event loop between chunks of work, so
 * the login screen stays responsive while the 100,000 rounds run.
 *
 * Rules kept here (sheet GATE-09 rules 7 and 11):
 * - the plain PIN is never stored, logged or returned, and appears in no error text;
 * - the comparison is constant-time over the bytes (the PIN keyspace is tiny, so this is
 *   hygiene, not the real defence — the real defence is the lockout in `lockout.ts`);
 * - everything fails closed: a missing, malformed or inactive record never verifies;
 * - only a real mismatch is reported as `MISMATCH`. The caller counts only that toward the
 *   lockout: a record problem is not the guard's wrong guess.
 */

/** Parameters of the OQ-74 scheme. Changing any of them breaks every stored hash. */
export const PIN_PBKDF2_ITERATIONS = 100_000;
export const PIN_PBKDF2_KEY_BYTES = 32;
/** `set_staff_pin()` writes a fresh 16-byte salt (`gen_random_bytes(16)`); any other size is not ours. */
export const PIN_SALT_BYTES = 16;

/** The row shape synced to the device (IC-06): what `staff_for_device` gives per guard. */
export type StaffPinRecord = {
  staffId: string;
  /** Lowercase hex of the PBKDF2 output (64 characters for the 32-byte key). */
  pinHash: string | null | undefined;
  /** Lowercase hex of the per-PIN random salt: 16 bytes, so 32 hex characters. */
  pinSalt: string | null | undefined;
  /** Deactivated staff never log in; they also leave the picker after the next sync. */
  active: boolean;
};

export type PinVerification =
  | { ok: true }
  | {
      ok: false;
      /**
       * - `MISMATCH`: the record is fine and the PIN is wrong (counts toward the lockout);
       * - `BAD_PIN_SHAPE`: not 4 to 6 digits (cannot match; not counted, same as the entry check);
       * - `INACTIVE`: the guard is deactivated;
       * - `WRONG_STAFF`: the record is not the one the guard chose (a caller bug; refused);
       * - `NO_PIN_SET`: no hash or salt on this phone yet (never synced, or no PIN set);
       * - `CORRUPT_RECORD`: hash or salt is not valid hex of the expected size (32-byte hash, 16-byte salt).
       */
      reason:
        "MISMATCH" | "BAD_PIN_SHAPE" | "INACTIVE" | "WRONG_STAFF" | "NO_PIN_SET" | "CORRUPT_RECORD";
    };

/** Strict hex decode: even length, hex digits only (either case). `null` when it is not hex. */
export function hexToBytes(hex: string): Uint8Array | null {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Constant-time equality of two byte strings: the work does not depend on where they differ. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/**
 * The raw PBKDF2-HMAC-SHA256 step, with the iteration count explicit so the published test
 * vectors (RFC 6070 style, as in `set_staff_pin.test.sql`) can check it cheaply. Exported for
 * those tests only: app code must go through `verifyPin`, which always uses
 * `PIN_PBKDF2_ITERATIONS` and checks the salt and hash sizes first.
 */
export async function derivePinKey(
  pin: string,
  salt: Uint8Array,
  iterations: number = PIN_PBKDF2_ITERATIONS,
): Promise<Uint8Array> {
  return pbkdf2Async(sha256, new TextEncoder().encode(pin), salt, {
    c: iterations,
    dkLen: PIN_PBKDF2_KEY_BYTES,
  });
}

/** Lowercase hex of a byte string (the form `pin_hash` is stored in). */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/**
 * Whether a refused login counts as a wrong guess toward the 5-fail lockout. Only a genuine
 * mismatch does: a missing, unreadable or deactivated record is not the guard's fault, and
 * counting it would lock a guard out for a sync problem.
 */
export function countsTowardLockout(result: PinVerification): boolean {
  return !result.ok && result.reason === "MISMATCH";
}

/**
 * Verify what a guard typed against the synced record for the guard they picked.
 *
 * `staffId` is the picker's choice and `record` the synced row for it; they must agree. The
 * order of the checks keeps cheap refusals ahead of the 100,000 rounds, and it never reveals
 * through timing which check failed for a record that is merely wrong (all `MISMATCH` paths do
 * the full derivation).
 */
export async function verifyPin(
  staffId: string,
  pin: string,
  record: StaffPinRecord,
): Promise<PinVerification> {
  if (record.staffId !== staffId) return { ok: false, reason: "WRONG_STAFF" };
  if (!record.active) return { ok: false, reason: "INACTIVE" };
  if (pinShapeError(pin) !== null) return { ok: false, reason: "BAD_PIN_SHAPE" };
  if (!record.pinHash || !record.pinSalt) return { ok: false, reason: "NO_PIN_SET" };

  const salt = hexToBytes(record.pinSalt);
  const expected = hexToBytes(record.pinHash);
  if (
    salt === null ||
    expected === null ||
    salt.length !== PIN_SALT_BYTES ||
    expected.length !== PIN_PBKDF2_KEY_BYTES
  ) {
    return { ok: false, reason: "CORRUPT_RECORD" };
  }

  const derived = await derivePinKey(pin, salt);
  return constantTimeEqual(derived, expected) ? { ok: true } : { ok: false, reason: "MISMATCH" };
}
