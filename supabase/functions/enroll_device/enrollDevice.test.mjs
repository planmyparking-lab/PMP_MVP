import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CODE_PATTERN,
  DEVICE_EMAIL_DOMAIN,
  IP_RATE_LIMIT,
  handleEnrollRequest,
  nextIpWindow,
  parseEnrollRequest,
} from "./enrollDevice.mjs";

const FACILITY = "0190a000-0000-7000-8000-000000000001";
const CLAIMED = { id: "0190a000-0000-7000-8000-0000000000c1", facility_id: FACILITY };

function setup({
  claimed = CLAIMED,
  insertFails = false,
  authCreateFails = false,
  authDeleteFails = false,
} = {}) {
  const calls = {
    released: [],
    burned: [],
    deletedAuthUsers: [],
    inserted: [],
    logs: [],
    ipUpserts: [],
  };
  const deps = {
    hash: (text) => `hash(${text})`,
    randomBytes: (n) => new Uint8Array(n).fill(7),
    randomUuid: () => "0190a000-0000-7000-8000-0000000000d1",
    now: () => new Date("2026-12-11T00:00:00.000Z"),
    log: (line) => calls.logs.push(line),
    ip: {
      async get() {
        return null; // fresh window by default; rate-limit test overrides this
      },
      async upsert(ipHash, state) {
        calls.ipUpserts.push({ ipHash, state });
      },
    },
    db: {
      async claimCode() {
        return claimed;
      },
      async burnCode(id) {
        calls.burned.push(id);
      },
      async releaseCode(id) {
        calls.released.push(id);
      },
      async insertDevice(device) {
        if (insertFails) throw new Error("insert failed");
        calls.inserted.push(device);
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

test("nextIpWindow starts a fresh window with one attempt when there is no prior state", () => {
  const next = nextIpWindow(null, Date.now());
  assert.deepEqual(next, { windowStart: next.windowStart, attemptCount: 1, allowed: true });
});

test("nextIpWindow resets once the window has elapsed", () => {
  const nowMs = Date.now();
  const existing = { windowStart: new Date(nowMs - 11 * 60 * 1000), attemptCount: 5 };
  const next = nextIpWindow(existing, nowMs);
  assert.equal(next.attemptCount, 1);
  assert.equal(next.allowed, true);
});

test("nextIpWindow blocks once the limit is exceeded within the window", () => {
  const nowMs = Date.now();
  const existing = { windowStart: new Date(nowMs), attemptCount: IP_RATE_LIMIT };
  const next = nextIpWindow(existing, nowMs);
  assert.equal(next.attemptCount, IP_RATE_LIMIT + 1);
  assert.equal(next.allowed, false);
});

test("handleEnrollRequest rejects a malformed body before touching the IP limiter or the code", async () => {
  const { deps, calls } = setup();
  const result = await handleEnrollRequest({ code: "" }, "1.2.3.4", deps);
  assert.deepEqual(result, { status: 400, body: { error: "bad_request" } });
  assert.deepEqual(calls.ipUpserts, []);
});

test("handleEnrollRequest answers RATE_LIMITED without ever looking at the code once the IP is over the limit", async () => {
  const { deps, calls } = setup();
  deps.ip.get = async () => ({ windowStart: deps.now(), attemptCount: IP_RATE_LIMIT });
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
  assert.deepEqual(calls.burned, [CLAIMED.id]);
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
  assert.deepEqual(calls.released, [CLAIMED.id]);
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
  assert.deepEqual(calls.released, [CLAIMED.id]);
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
  assert.deepEqual(calls.released, [CLAIMED.id]);
  assert.ok(calls.logs.some((line) => line.event === "enroll_device_orphaned_auth_user"));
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
