// CLD-03 Edge Function: device enrollment (IC-05), as plain JavaScript with every outside effect passed in, so
// Node tests it and Deno (the Edge runtime) runs the same file. No Deno API is used directly in here.
//
// Request {code, device_name} -> response {device_id, email, password, facility_id}, once. Every failure that is
// not a bad request answers the same generic INVALID_CODE or RATE_LIMITED -- never "expired" vs "already used" vs
// "not found", which would let an attacker distinguish a near-miss from a wrong guess (design review with
// Akanksha, Dec 2026; see supabase/migrations/0021_enroll_device.sql).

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
 *   - db.insertDevice({id, facilityId, name, authUserId}) / db.deleteDevice(id): the devices row (service-role;
 *     see 0010_rls.sql). deleteDevice compensates a device this call created but could not safely hand out
 *     credentials for (the code's burn failed or lost its race -- see below).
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
  // Checks more than truthiness (Akanksha's and Nikhil's PR #106 reviews): a SQL function returning a row type
  // can come back as a composite with every field null rather than a true SQL NULL, depending on how the client
  // library surfaces it -- that object is truthy, so a bare `!claimed` would treat a wrong guess as a successful
  // claim and go on to mint a device with facility_id: null.
  if (
    !claimed ||
    typeof claimed.id !== "string" ||
    typeof claimed.facility_id !== "string" ||
    typeof claimed.reserved_at !== "string"
  ) {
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

  // Deletes whatever of {devices row, Auth user} this call actually created, best-effort, logging loudly if a
  // delete itself fails (an orphan at that point is inert -- no devices row means no claims can authenticate as
  // it -- but worth flagging since nothing else cleans it up). Shared by both failure paths below: the devices
  // insert failing outright, and burning the code failing or losing its compare-and-swap after a full success.
  const compensate = async ({ eventPrefix, deviceInserted }) => {
    if (deviceInserted) {
      try {
        await deps.db.deleteDevice(deviceId);
      } catch (cleanupError) {
        deps.log({
          event: `${eventPrefix}_device_row_cleanup_failed`,
          deviceId,
          message: cleanupError instanceof Error ? cleanupError.message : "error",
        });
      }
    }
    try {
      await deps.authAdmin.deleteUser(authUser.id);
    } catch (cleanupError) {
      deps.log({
        event: `${eventPrefix}_orphaned_auth_user`,
        authUserId: authUser.id,
        message: cleanupError instanceof Error ? cleanupError.message : "error",
      });
    }
  };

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
    await compensate({ eventPrefix: "enroll_device_insert_failed", deviceInserted: false });
    await releaseOwnClaim();
    return json(500, { error: "enroll_failed" });
  }

  // The device (auth user + devices row) now exists, but a one-time code is only meant to produce exactly one
  // device: if burning it does not clearly succeed, this call cannot tell whether a concurrent call already
  // reclaimed and is completing (or has completed) enrollment with the same code (Akanksha's and Nikhil's PR
  // #106 reviews: the earlier version of this function returned 200 here regardless, which let one code enroll
  // two devices in that race). So both outcomes below delete what THIS call created and fail the request --
  // the losing side of a race must not also hand out working credentials. On a thrown error the burn's actual
  // outcome is unknown, so it is treated the same as a lost race, not as a possible success.
  let burnMatched;
  try {
    burnMatched = await deps.db.burnCode(claimed.id, claimed.reserved_at);
  } catch (e) {
    deps.log({
      event: "enroll_device_burn_failed",
      codeId: claimed.id,
      deviceId,
      message: e instanceof Error ? e.message : "error",
    });
    await compensate({ eventPrefix: "enroll_device_burn_failed", deviceInserted: true });
    return json(500, { error: "enroll_failed" });
  }
  if (!burnMatched) {
    deps.log({ event: "enroll_device_burn_lost_race", codeId: claimed.id, deviceId });
    await compensate({ eventPrefix: "enroll_device_burn_lost_race", deviceInserted: true });
    return json(500, { error: "enroll_failed" });
  }

  deps.log({ event: "enroll_device_succeeded", deviceId, facilityId: claimed.facility_id });
  return json(200, { device_id: deviceId, email, password, facility_id: claimed.facility_id });
}
