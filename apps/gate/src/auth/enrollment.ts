/**
 * Device enrollment, phone side (GATE-09 sequence 1-2, IC-05): redeem the one-time code a manager
 * shows in the Console for the device's own credentials.
 *
 * Contract, as written in `supabase/functions/enroll_device/README.md` (PR #106, not merged or
 * deployed when this was written; nothing here has talked to a real server):
 *   POST {SUPABASE_URL}/functions/v1/enroll_device   body { code, device_name }
 *   200 { device_id, email, password, facility_id }  (once; the password cannot be recovered)
 *   400 { error: "INVALID_CODE" }   one generic answer for wrong, expired or already used (OQ-81)
 *   400 { error: "bad_request" }    429 { error: "RATE_LIMITED" }    500 { error: "enroll_failed" }
 *
 * Rules kept here:
 * - credentials never travel over plain HTTP (only `https`, or a loopback / emulator host for a
 *   local Supabase stack);
 * - a reply is trusted only when it is exactly the documented shape: anything else is a
 *   `BAD_RESPONSE`, never a half-filled credential record;
 * - results carry a reason code only, never the server's text, the code or the password, so
 *   nothing sensitive can reach a log by accident (the screen must not log them either);
 * - the anon key is sent as `apikey` and as a bearer token: the gateway may check a JWT before
 *   the function runs (OQ-85, `verify_jwt` is not set explicitly yet), and a phone has no session.
 *
 * The device id the server returns is a UUID, not necessarily a v7: the server mints it with
 * `randomUUID()`. The IC-01 envelope accepts any UUID for `device_id`, and ingest compares it with
 * `devices.id` and the device's token, so it is stored and used exactly as given.
 */

export const ENROLL_FUNCTION_PATH = "/functions/v1/enroll_device";
export const ENROLL_TIMEOUT_MS = 15_000;

/** Same charset the enroll screen's scanner accepts, and the function's own limit of 64. */
const CODE_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_CODE_LENGTH = 64;
const MAX_DEVICE_NAME_LENGTH = 60;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "10.0.2.2"]);

export type DeviceCredentials = {
  deviceId: string;
  email: string;
  password: string;
  facilityId: string;
};

export type EnrollmentFailure =
  /** No usable Supabase URL or key, or the URL is not https (and not a local stack). */
  | "NOT_CONFIGURED"
  /** The typed or scanned code or the phone name cannot be valid; nothing was sent. */
  | "BAD_INPUT"
  /** The one generic answer for a wrong, expired or already used code. */
  | "INVALID_CODE"
  | "RATE_LIMITED"
  /** The server rejected the request as malformed (should not happen after `BAD_INPUT`). */
  | "BAD_REQUEST"
  /** The platform gateway refused the call before the function ran (401 or 403). */
  | "GATEWAY_REJECTED"
  | "SERVER_ERROR"
  | "NETWORK"
  /** A reply that is not exactly the documented shape. */
  | "BAD_RESPONSE";

export type EnrollmentOutcome =
  { ok: true; credentials: DeviceCredentials } | { ok: false; reason: EnrollmentFailure };

type FetchLike = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export type EnrollmentRequest = {
  /** `EXPO_PUBLIC_SUPABASE_URL`: the project URL, no trailing path. */
  baseUrl: string | undefined;
  /** `EXPO_PUBLIC_SUPABASE_ANON_KEY`. */
  anonKey: string | undefined;
  code: string;
  deviceName: string;
  fetchImpl: FetchLike;
  timeoutMs?: number;
};

/** The function URL for a project URL, or null when it is missing or unsafe to send credentials to. */
export function enrollmentUrl(baseUrl: string | undefined): string | null {
  if (typeof baseUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  const local = LOCAL_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return `${parsed.origin}${ENROLL_FUNCTION_PATH}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Exactly `{device_id, email, password, facility_id}` as non-empty strings, ids as UUIDs. */
export function parseEnrollmentResponse(body: unknown): DeviceCredentials | null {
  if (!isRecord(body)) return null;
  const { device_id, email, password, facility_id } = body;
  if (typeof device_id !== "string" || !UUID_PATTERN.test(device_id)) return null;
  if (typeof facility_id !== "string" || !UUID_PATTERN.test(facility_id)) return null;
  if (typeof email !== "string" || email.length === 0 || !email.includes("@")) return null;
  if (typeof password !== "string" || password.length < 20) return null;
  return { deviceId: device_id, email, password, facilityId: facility_id };
}

function failureFor(status: number, body: unknown): EnrollmentFailure {
  const error = isRecord(body) && typeof body.error === "string" ? body.error : null;
  if (status === 400 && error === "INVALID_CODE") return "INVALID_CODE";
  if (status === 400 && error === "bad_request") return "BAD_REQUEST";
  if (status === 429 && error === "RATE_LIMITED") return "RATE_LIMITED";
  if (status === 401 || status === 403) return "GATEWAY_REJECTED";
  if (status >= 500 && status <= 599) return "SERVER_ERROR";
  return "BAD_RESPONSE";
}

export async function requestEnrollment(request: EnrollmentRequest): Promise<EnrollmentOutcome> {
  const url = enrollmentUrl(request.baseUrl);
  const anonKey = request.anonKey?.trim() ?? "";
  if (url === null || anonKey === "") return { ok: false, reason: "NOT_CONFIGURED" };

  const code = request.code.trim();
  const deviceName = request.deviceName.trim();
  if (
    code.length === 0 ||
    code.length > MAX_CODE_LENGTH ||
    !CODE_PATTERN.test(code) ||
    deviceName.length === 0 ||
    deviceName.length > MAX_DEVICE_NAME_LENGTH
  ) {
    return { ok: false, reason: "BAD_INPUT" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? ENROLL_TIMEOUT_MS);
  let status: number;
  let body: unknown;
  try {
    const response = await request.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        apikey: anonKey,
        authorization: `Bearer ${anonKey}`,
      },
      body: JSON.stringify({ code, device_name: deviceName }),
      signal: controller.signal,
    });
    status = response.status;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
  } catch {
    return { ok: false, reason: "NETWORK" };
  } finally {
    clearTimeout(timer);
  }

  if (status === 200) {
    const credentials = parseEnrollmentResponse(body);
    return credentials === null ? { ok: false, reason: "BAD_RESPONSE" } : { ok: true, credentials };
  }
  return { ok: false, reason: failureFor(status, body) };
}

/** The i18n key (under `enroll.`) the screen shows for a failed enrollment. */
export function enrollmentFailureKey(reason: EnrollmentFailure): string {
  switch (reason) {
    case "INVALID_CODE":
      return "enroll.errInvalidCode";
    case "RATE_LIMITED":
      return "enroll.errRateLimited";
    case "NETWORK":
      return "enroll.errNetwork";
    case "BAD_INPUT":
      return "enroll.errBadInput";
    case "NOT_CONFIGURED":
      return "enroll.errNotConfigured";
    case "GATEWAY_REJECTED":
    case "BAD_REQUEST":
    case "SERVER_ERROR":
    case "BAD_RESPONSE":
      return "enroll.errServer";
  }
}
