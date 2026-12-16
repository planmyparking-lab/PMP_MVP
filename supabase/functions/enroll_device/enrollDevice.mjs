// CLD-03 Edge Function: device enrollment (IC-05), as plain JavaScript with every outside effect passed in, so
// Node tests it and Deno (the Edge runtime) runs the same file. No Deno API is used directly in here.
//
// Request {code, device_name} -> response {device_id, email, password, facility_id}, once. Every failure that is
// not a bad request answers the same generic INVALID_CODE or RATE_LIMITED -- never "expired" vs "already used" vs
// "not found", which would let an attacker distinguish a near-miss from a wrong guess (design review with
// Akanksha, Dec 2026; see supabase/migrations/0020_enroll_device.sql).

export const CODE_PATTERN = /^[A-Za-z0-9._:-]+$/; // matches apps/gate/app/(auth)/enroll.tsx's ENROLL_CODE exactly
export const DEVICE_EMAIL_DOMAIN = "device.parkos.internal"; // never resolves, never receives real mail
export const IP_RATE_LIMIT = 5; // T-CLD-03-N5: after 5 attempts from one IP, that IP is rate-limited
export const IP_WINDOW_MS = 10 * 60 * 1000; // same 10 minutes as a code's own expiry window

/** Returns {code, deviceName}, or null if the body is not a well-formed enrollment request. */
export function parseEnrollRequest(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const { code, device_name } = body;
  if (typeof code !== "string" || code.length === 0 || code.length > 64 || !CODE_PATTERN.test(code))
    return null;
  if (typeof device_name !== "string") return null;
  const deviceName = device_name.trim();
  if (deviceName.length < 1 || deviceName.length > 60) return null; // mirrors devices.name's own check (0002)
  return { code, deviceName };
}

/**
 * Pure sliding-window decision for the per-IP limiter: given the existing {windowStart, attemptCount} row (or
 * null) and the current time, returns the state to persist and whether this attempt is allowed. A window resets
 * once it is older than IP_WINDOW_MS rather than being topped up forever, so one brief burst does not permanently
 * brand an IP.
 */
export function nextIpWindow(existing, nowMs) {
  if (!existing || nowMs - existing.windowStart.getTime() >= IP_WINDOW_MS) {
    return { windowStart: new Date(nowMs), attemptCount: 1, allowed: true };
  }
  const attemptCount = existing.attemptCount + 1;
  return {
    windowStart: existing.windowStart,
    attemptCount,
    allowed: attemptCount <= IP_RATE_LIMIT,
  };
}

function json(status, body) {
  return { status, body };
}

// globalThis.btoa (not node:Buffer, which Deno only has via an extra import) so this runs unchanged on both.
function toBase64(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return globalThis.btoa(binary);
}

/**
 * Handles one enrollment request end to end. `deps` isolates every effect this needs:
 *   - hash(text): sha256 hex digest (used for both the IP hash and the code hash)
 *   - randomBytes(n): n cryptographically random bytes
 *   - randomUuid(): a fresh device id
 *   - now(): the current time
 *   - log(line): structured logging, never a credential or the plaintext code
 *   - ip.get(ipHash) / ip.upsert(ipHash, state): the per-IP attempt window (enrollment_ip_attempts)
 *   - db.claimCode(codeHash): calls claim_enrollment_code(); returns the claimed row or null
 *   - db.burnCode(id) / db.releaseCode(id): the two terminal states after a claim
 *   - db.insertDevice({id, facilityId, name, authUserId}): the devices row (service-role insert; see 0010_rls.sql)
 *   - authAdmin.createUser({email, password, appMetadata}) / authAdmin.deleteUser(id): the Supabase Auth admin API
 */
export async function handleEnrollRequest(body, clientIp, deps) {
  const parsed = parseEnrollRequest(body);
  if (!parsed) return json(400, { error: "bad_request" });

  const ipHash = deps.hash(clientIp ?? "");
  const existingIp = await deps.ip.get(ipHash);
  const ipWindow = nextIpWindow(existingIp, deps.now().getTime());
  await deps.ip.upsert(ipHash, {
    windowStart: ipWindow.windowStart,
    attemptCount: ipWindow.attemptCount,
  });
  if (!ipWindow.allowed) {
    deps.log({ event: "enroll_device_rate_limited" });
    return json(429, { error: "RATE_LIMITED" });
  }

  const codeHash = deps.hash(parsed.code);
  const claimed = await deps.db.claimCode(codeHash);
  if (!claimed) {
    deps.log({ event: "enroll_device_invalid_code" });
    return json(400, { error: "INVALID_CODE" });
  }

  const deviceId = deps.randomUuid();
  const email = `device-${deviceId}@${DEVICE_EMAIL_DOMAIN}`;
  const password = toBase64(deps.randomBytes(32));
  const appMetadata = { role: "device", device_id: deviceId, facility_id: claimed.facility_id };

  let authUser;
  try {
    authUser = await deps.authAdmin.createUser({ email, password, appMetadata });
  } catch (e) {
    deps.log({
      event: "enroll_device_auth_create_failed",
      message: e instanceof Error ? e.message : "error",
    });
    await deps.db.releaseCode(claimed.id);
    return json(500, { error: "enroll_failed" });
  }

  try {
    await deps.db.insertDevice({
      id: deviceId,
      facilityId: claimed.facility_id,
      name: parsed.deviceName,
      authUserId: authUser.id,
    });
  } catch (e) {
    deps.log({
      event: "enroll_device_insert_failed",
      message: e instanceof Error ? e.message : "error",
    });
    try {
      await deps.authAdmin.deleteUser(authUser.id);
    } catch (cleanupError) {
      // The devices insert failed and the compensating delete also failed: authUser.id is now an orphaned
      // Auth user with no devices row and a password nothing outside this function's own memory ever saw --
      // inert, not exploitable, but worth a loud log line since nothing else will ever clean it up automatically.
      deps.log({
        event: "enroll_device_orphaned_auth_user",
        authUserId: authUser.id,
        message: cleanupError instanceof Error ? cleanupError.message : "error",
      });
    }
    await deps.db.releaseCode(claimed.id);
    return json(500, { error: "enroll_failed" });
  }

  await deps.db.burnCode(claimed.id);
  deps.log({ event: "enroll_device_succeeded", deviceId, facilityId: claimed.facility_id });
  return json(200, { device_id: deviceId, email, password, facility_id: claimed.facility_id });
}
