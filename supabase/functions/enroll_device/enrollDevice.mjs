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
 *   - ip.recordAttempt(ipHash): atomically records one attempt against the per-IP window
 *     (enrollment_ip_attempts, via record_enrollment_attempt()) and returns whether it is still allowed -- one
 *     DB round trip, no read-then-write race between concurrent requests from the same IP (Akanksha's PR #106
 *     review: the previous get-then-upsert could let two concurrent requests both read the same count and both
 *     write it incremented once, silently admitting more than the limit).
 *   - db.claimCode(codeHash): calls claim_enrollment_code(); returns the claimed row (including reserved_at,
 *     the reservation token used below) or null
 *   - db.burnCode(id, reservedAt) / db.releaseCode(id, reservedAt): the two terminal states after a claim.
 *     reservedAt is the token returned by claimCode: a compare-and-swap guard (Akanksha's PR #106 review:
 *     "reservation ownership") -- a call still mid-flight after its own 30-second reservation has lapsed, with
 *     a different caller having since reclaimed the same code, must not blindly release or burn that newer
 *     claim. Both report whether they actually matched a row.
 *   - db.insertDevice({id, facilityId, name, authUserId}): the devices row (service-role insert; see 0010_rls.sql)
 *   - authAdmin.createUser({email, password, appMetadata}) / authAdmin.deleteUser(id): the Supabase Auth admin API
 */
export async function handleEnrollRequest(body, clientIp, deps) {
  const parsed = parseEnrollRequest(body);
  if (!parsed) return json(400, { error: "bad_request" });

  const ipHash = deps.hash(clientIp ?? "");
  const ipAllowed = await deps.ip.recordAttempt(ipHash);
  if (!ipAllowed) {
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

  // releaseCode/burnCode below are CAS'd on claimed.reserved_at (see the deps doc comment above): if this call's
  // own reservation has since lapsed and been reclaimed by someone else, matched comes back false and this call
  // must not touch that newer claim's row at all -- there is nothing more to safely do about our own claim at
  // that point, so this only logs, it never retries or escalates to a 500 the caller hasn't already gotten.
  const releaseOwnClaim = async () => {
    const matched = await deps.db.releaseCode(claimed.id, claimed.reserved_at);
    if (!matched) {
      deps.log({ event: "enroll_device_reservation_already_moved_on", codeId: claimed.id });
    }
  };

  let authUser;
  try {
    authUser = await deps.authAdmin.createUser({ email, password, appMetadata });
  } catch (e) {
    deps.log({
      event: "enroll_device_auth_create_failed",
      message: e instanceof Error ? e.message : "error",
    });
    await releaseOwnClaim();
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
    await releaseOwnClaim();
    return json(500, { error: "enroll_failed" });
  }

  // The device (auth user + devices row) is now fully created -- that has already succeeded, so a failure to
  // burn the code must not turn into a 500: doing so would make a working device look failed to the caller,
  // inviting a retry that creates a second device. It is logged loudly instead: the code may become claimable
  // again when its 30-second reservation lapses, which is a real (if narrow) gap, but one for ops to catch via
  // this log line, not something this request can fix after the fact.
  try {
    const matched = await deps.db.burnCode(claimed.id, claimed.reserved_at);
    if (!matched) {
      deps.log({ event: "enroll_device_burn_lost_race", codeId: claimed.id, deviceId });
    }
  } catch (e) {
    deps.log({
      event: "enroll_device_burn_failed",
      codeId: claimed.id,
      deviceId,
      message: e instanceof Error ? e.message : "error",
    });
  }
  deps.log({ event: "enroll_device_succeeded", deviceId, facilityId: claimed.facility_id });
  return json(200, { device_id: deviceId, email, password, facility_id: claimed.facility_id });
}
