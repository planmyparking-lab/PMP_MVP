import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CODE_PATTERN,
  DEVICE_EMAIL_DOMAIN,
  handleEnrollRequest,
  parseEnrollRequest,
} from "./enrollDevice.mjs";

const FACILITY = "0190a000-0000-7000-8000-000000000001";
const CLAIMED = {
  id: "0190a000-0000-7000-8000-0000000000c1",
  facility_id: FACILITY,
  reserved_at: "2026-12-11T00:00:00.000Z",
};

function setup({
  claimed = CLAIMED,
  insertFails = false,
  authCreateFails = false,
  authDeleteFails = false,
  deviceDeleteFails = false,
  ipAllowed = true,
  burnMatches = true,
  burnFails = false,
  releaseMatches = true,
} = {}) {
  const calls = {
    released: [],
    burned: [],
    deletedAuthUsers: [],
    deletedDevices: [],
    inserted: [],
    logs: [],
    ipAttempts: [],
  };
  const deps = {
    hash: (text) => `hash(${text})`,
    randomBytes: (n) => new Uint8Array(n).fill(7),
    randomUuid: () => "0190a000-0000-7000-8000-0000000000d1",
    now: () => new Date("2026-12-11T00:00:00.000Z"),
    log: (line) => calls.logs.push(line),
    ip: {
      async recordAttempt(ipHash) {
        calls.ipAttempts.push(ipHash);
        return ipAllowed;
      },
    },
    db: {
      async claimCode() {
        return claimed;
      },
      async burnCode(id, reservedAt) {
        calls.burned.push({ id, reservedAt });
        if (burnFails) throw new Error("burn failed");
        return burnMatches;
      },
      async releaseCode(id, reservedAt) {
        calls.released.push({ id, reservedAt });
        return releaseMatches;
      },
      async insertDevice(device) {
        if (insertFails) throw new Error("insert failed");
        calls.inserted.push(device);
      },
      async deleteDevice(id) {
        if (deviceDeleteFails) throw new Error("device delete failed");
        calls.deletedDevices.push(id);
      },
    },
    authAdmin: {
      async createUser(args) {
        if (authCreateFails) throw new Error("create failed");
        return { id: "auth-user-1", ...args };
      },
      async deleteUser(id) {
        if (authDeleteFails) throw new Error("delete failed");
        calls.deletedAuthUsers.push(id);
      },
    },
  };
  return { deps, calls };
}

test("parseEnrollRequest accepts a well-formed body", () => {
  assert.deepEqual(parseEnrollRequest({ code: "ab12cd34ef56", device_name: "Gate 1" }), {
    code: "ab12cd34ef56",
    deviceName: "Gate 1",
  });
});

test("parseEnrollRequest trims the device name", () => {
  assert.equal(
    parseEnrollRequest({ code: "ab12cd34ef56", device_name: "  Gate 1  " }).deviceName,
    "Gate 1",
  );
});

test("parseEnrollRequest rejects a code outside the Gate app's charset", () => {
  assert.equal(parseEnrollRequest({ code: "has space", device_name: "Gate 1" }), null);
});

test("parseEnrollRequest rejects an empty or over-long device name", () => {
  assert.equal(parseEnrollRequest({ code: "ab12cd34ef56", device_name: "" }), null);
  assert.equal(parseEnrollRequest({ code: "ab12cd34ef56", device_name: "x".repeat(61) }), null);
});

test("parseEnrollRequest rejects a non-object body", () => {
  assert.equal(parseEnrollRequest(null), null);
  assert.equal(parseEnrollRequest("ab12cd34ef56"), null);
  assert.equal(parseEnrollRequest([]), null);
});

test("CODE_PATTERN matches the Gate app's ENROLL_CODE regex exactly", () => {
  assert.equal(CODE_PATTERN.source, /^[A-Za-z0-9._:-]+$/.source);
});

test("handleEnrollRequest rejects a malformed body before touching the IP limiter or the code", async () => {
  const { deps, calls } = setup();
  const result = await handleEnrollRequest({ code: "" }, "1.2.3.4", deps);
  assert.deepEqual(result, { status: 400, body: { error: "bad_request" } });
  assert.deepEqual(calls.ipAttempts, []);
});

test("handleEnrollRequest answers RATE_LIMITED without ever looking at the code once the IP is over the limit", async () => {
  // The limiter itself is now a single atomic DB call (record_enrollment_attempt(), 0021); this only checks that
  // handleEnrollRequest reacts correctly to its boolean answer, not the sliding-window arithmetic, which is
  // pgTAP-tested at the SQL level (enroll_device.test.sql) where the race it closes actually lives.
  const { deps, calls } = setup({ ipAllowed: false });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.deepEqual(result, { status: 429, body: { error: "RATE_LIMITED" } });
  assert.deepEqual(calls.burned, []);
});

test("handleEnrollRequest answers the generic INVALID_CODE when the code cannot be claimed", async () => {
  const { deps } = setup({ claimed: null });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.deepEqual(result, { status: 400, body: { error: "INVALID_CODE" } });
});

test("handleEnrollRequest succeeds end to end: creates the auth user, the device row, then burns the code", async () => {
  const { deps, calls } = setup();
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.facility_id, FACILITY);
  assert.equal(
    result.body.email,
    `device-0190a000-0000-7000-8000-0000000000d1@${DEVICE_EMAIL_DOMAIN}`,
  );
  assert.equal(typeof result.body.password, "string");
  assert.deepEqual(calls.burned, [{ id: CLAIMED.id, reservedAt: CLAIMED.reserved_at }]);
  assert.deepEqual(calls.released, []);
  assert.equal(calls.inserted[0].authUserId, "auth-user-1");
  assert.deepEqual(calls.inserted[0], {
    id: result.body.device_id,
    facilityId: FACILITY,
    name: "Gate 1",
    authUserId: "auth-user-1",
  });
});

test("handleEnrollRequest releases the code and never burns it if the auth user cannot be created", async () => {
  const { deps, calls } = setup({ authCreateFails: true });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 500);
  assert.deepEqual(calls.released, [{ id: CLAIMED.id, reservedAt: CLAIMED.reserved_at }]);
  assert.deepEqual(calls.burned, []);
});

test("handleEnrollRequest compensates by deleting the auth user if the devices insert fails, and releases the code", async () => {
  const { deps, calls } = setup({ insertFails: true });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 500);
  assert.deepEqual(calls.deletedAuthUsers, ["auth-user-1"]);
  assert.deepEqual(calls.released, [{ id: CLAIMED.id, reservedAt: CLAIMED.reserved_at }]);
  assert.deepEqual(calls.burned, []);
});

test("handleEnrollRequest still releases the code and logs loudly if the compensating delete itself fails", async () => {
  const { deps, calls } = setup({ insertFails: true, authDeleteFails: true });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 500);
  assert.deepEqual(calls.released, [{ id: CLAIMED.id, reservedAt: CLAIMED.reserved_at }]);
  assert.ok(
    calls.logs.some((line) => line.event === "enroll_device_insert_failed_orphaned_auth_user"),
  );
});

test("handleEnrollRequest logs but does not fail the request if releaseCode's reservation already moved on", async () => {
  // The CAS lost: this call's own 30-second reservation had already lapsed and a different, newer claim holds
  // the row now. There is nothing more this call can safely do about its own (already-failed) attempt.
  const { deps, calls } = setup({ authCreateFails: true, releaseMatches: false });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 500);
  assert.ok(calls.logs.some((line) => line.event === "enroll_device_reservation_already_moved_on"));
});

test("handleEnrollRequest fails and cleans up if burnCode loses the compare-and-swap race after a successful enroll", async () => {
  // The device (auth user + devices row) was already fully created by this point, but a one-time code must mint
  // exactly one device: a lost race means a different, concurrent call may hold (or will complete with) the same
  // code, so THIS call's own device and auth user must not be left standing as a second, equally-working set of
  // credentials for it (Akanksha's and Nikhil's PR #106 reviews -- the prior 200-regardless behavior let one code
  // enroll two devices in exactly this race).
  const { deps, calls } = setup({ burnMatches: false });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 500);
  assert.deepEqual(result.body, { error: "enroll_failed" });
  assert.ok(calls.logs.some((line) => line.event === "enroll_device_burn_lost_race"));
  assert.deepEqual(calls.deletedDevices, ["0190a000-0000-7000-8000-0000000000d1"]);
  assert.deepEqual(calls.deletedAuthUsers, ["auth-user-1"]);
});

test("handleEnrollRequest fails and cleans up if burnCode itself throws after a successful enroll", async () => {
  // The burn's actual outcome is unknown on a thrown error (it may have applied before the error surfaced), so
  // this is treated the same as a lost race rather than as a possible success.
  const { deps, calls } = setup({ burnFails: true });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 500);
  assert.deepEqual(result.body, { error: "enroll_failed" });
  assert.ok(calls.logs.some((line) => line.event === "enroll_device_burn_failed"));
  assert.deepEqual(calls.deletedDevices, ["0190a000-0000-7000-8000-0000000000d1"]);
  assert.deepEqual(calls.deletedAuthUsers, ["auth-user-1"]);
});

test("handleEnrollRequest logs loudly but still fails the request if the burn-failure cleanup itself fails", async () => {
  const { deps, calls } = setup({
    burnMatches: false,
    deviceDeleteFails: true,
    authDeleteFails: true,
  });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.equal(result.status, 500);
  assert.ok(
    calls.logs.some(
      (line) => line.event === "enroll_device_burn_lost_race_device_row_cleanup_failed",
    ),
  );
  assert.ok(
    calls.logs.some((line) => line.event === "enroll_device_burn_lost_race_orphaned_auth_user"),
  );
});

test("handleEnrollRequest answers INVALID_CODE if claimCode returns an all-null composite rather than a true null", async () => {
  // A SQL function returning a row type can surface as a composite with every field null instead of SQL NULL,
  // depending on the client library -- that object is truthy, so a bare `!claimed` would treat it as a valid
  // claim and go on to mint a device with facility_id: null (Akanksha's and Nikhil's PR #106 reviews).
  const { deps, calls } = setup({ claimed: { id: null, facility_id: null, reserved_at: null } });
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  assert.deepEqual(result, { status: 400, body: { error: "INVALID_CODE" } });
  assert.deepEqual(calls.inserted, []);
});

test("handleEnrollRequest never logs the plaintext code or the generated password", async () => {
  const { deps, calls } = setup();
  const result = await handleEnrollRequest(
    { code: "ab12cd34ef56", device_name: "Gate 1" },
    "1.2.3.4",
    deps,
  );
  const serializedLogs = JSON.stringify(calls.logs);
  assert.ok(!serializedLogs.includes("ab12cd34ef56"));
  assert.ok(!serializedLogs.includes(result.body.password));
});
