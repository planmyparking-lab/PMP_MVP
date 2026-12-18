import { parseEnrollmentResponse, type DeviceCredentials } from "./enrollment";
import type { SecureKv } from "./secureIdentity";

/**
 * Where the phone keeps the credentials `enroll_device` hands out once (GATE-09 sequence 2:
 * "store credentials with expo-secure-store; never in MMKV or logs"). The injectable half: every
 * read and write goes through the `SecureKv` port, so the same logic runs under vitest.
 *
 * - A write is read back and compared before it counts: a store that silently drops the value
 *   would leave a phone enrolled on the server with no way to sign in (the password is returned
 *   only once).
 * - A stored record that no longer parses is `CORRUPTED`, never treated as "not enrolled": fail
 *   closed, so a damaged record cannot quietly send the phone back to the enrolment screen with a
 *   second code while the first device row still exists.
 * - The password is never put in an error, a result detail or a log line by this module.
 */

export const DEVICE_CREDENTIALS_KEY = "gate.deviceCredentials";
const RECORD_VERSION = 1;

type CredentialKv = SecureKv & { delete?(key: string): Promise<void> };

export type SaveResult = { ok: true } | { ok: false; reason: "STORE_UNAVAILABLE" };

export type LoadResult =
  | { ok: true; credentials: DeviceCredentials | null }
  | { ok: false; reason: "STORE_UNAVAILABLE" | "CORRUPTED" };

function encode(credentials: DeviceCredentials): string {
  return JSON.stringify({
    v: RECORD_VERSION,
    device_id: credentials.deviceId,
    email: credentials.email,
    password: credentials.password,
    facility_id: credentials.facilityId,
  });
}

export async function saveDeviceCredentials(
  kv: CredentialKv,
  credentials: DeviceCredentials,
): Promise<SaveResult> {
  const record = encode(credentials);
  try {
    await kv.set(DEVICE_CREDENTIALS_KEY, record);
    const reRead = await kv.get(DEVICE_CREDENTIALS_KEY);
    return reRead === record ? { ok: true } : { ok: false, reason: "STORE_UNAVAILABLE" };
  } catch {
    return { ok: false, reason: "STORE_UNAVAILABLE" };
  }
}

export async function loadDeviceCredentials(kv: CredentialKv): Promise<LoadResult> {
  let raw: string | null;
  try {
    raw = await kv.get(DEVICE_CREDENTIALS_KEY);
  } catch {
    return { ok: false, reason: "STORE_UNAVAILABLE" };
  }
  if (raw === null || raw === "") return { ok: true, credentials: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "CORRUPTED" };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as { v?: unknown }).v !== RECORD_VERSION
  ) {
    return { ok: false, reason: "CORRUPTED" };
  }
  const credentials = parseEnrollmentResponse(parsed);
  return credentials === null ? { ok: false, reason: "CORRUPTED" } : { ok: true, credentials };
}

/** Forget the stored credentials (re-enrolment or a revoked device). */
export async function clearDeviceCredentials(kv: CredentialKv): Promise<SaveResult> {
  try {
    if (kv.delete !== undefined) await kv.delete(DEVICE_CREDENTIALS_KEY);
    else await kv.set(DEVICE_CREDENTIALS_KEY, "");
    return (await kv.get(DEVICE_CREDENTIALS_KEY)) === null ||
      (await kv.get(DEVICE_CREDENTIALS_KEY)) === ""
      ? { ok: true }
      : { ok: false, reason: "STORE_UNAVAILABLE" };
  } catch {
    return { ok: false, reason: "STORE_UNAVAILABLE" };
  }
}
