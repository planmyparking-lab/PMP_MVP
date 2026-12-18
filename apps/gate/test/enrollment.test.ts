import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ENROLL_FUNCTION_PATH,
  enrollmentFailureKey,
  enrollmentUrl,
  parseEnrollmentResponse,
  requestEnrollment,
  type EnrollmentFailure,
} from "../src/auth/enrollment";

/**
 * GATE-09 enrollment client (IC-05). Against the contract in `supabase/functions/enroll_device/
 * README.md` (PR #106), with a fake `fetch`: nothing here has talked to a real server.
 */

const DEVICE_ID_V4 = "5b0c6a1e-8f7d-4c3a-9e2b-1a2b3c4d5e6f"; // the server mints a v4, not a v7
const FACILITY_ID = "0190a000-0000-7000-8000-000000000001";
// A fixture of the real password's length (44 characters) but with no entropy, so a secret scanner has
// nothing to flag.
const PASSWORD = "test-device-password-".repeat(2).slice(0, 44);
const GOOD_BODY = {
  device_id: DEVICE_ID_V4,
  email: `device-${DEVICE_ID_V4}@device.parkos.internal`,
  password: PASSWORD,
  facility_id: FACILITY_ID,
};
const BASE = "https://abcd.supabase.co";
const ANON = "anon-key-value";

type Call = { url: string; init: { headers: Record<string, string>; body: string } };

function fakeFetch(reply: { status: number; body?: unknown; jsonThrows?: boolean } | Error) {
  const calls: Call[] = [];
  const fetchImpl = async (
    url: string,
    init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal },
  ) => {
    calls.push({ url, init });
    if (reply instanceof Error) throw reply;
    return {
      status: reply.status,
      json: async () => {
        if (reply.jsonThrows) throw new Error("not json");
        return reply.body;
      },
    };
  };
  return { fetchImpl, calls };
}

const request = (fetchImpl: ReturnType<typeof fakeFetch>["fetchImpl"], over = {}) => ({
  baseUrl: BASE,
  anonKey: ANON,
  code: "ab12cd34ef56",
  deviceName: "Gate 1",
  fetchImpl,
  ...over,
});

describe("enrollmentUrl", () => {
  it("builds the function URL from the project origin, ignoring any path", () => {
    expect(enrollmentUrl(BASE)).toBe(`${BASE}${ENROLL_FUNCTION_PATH}`);
    expect(enrollmentUrl(`${BASE}/`)).toBe(`${BASE}${ENROLL_FUNCTION_PATH}`);
    expect(enrollmentUrl(`${BASE}/rest/v1`)).toBe(`${BASE}${ENROLL_FUNCTION_PATH}`);
  });

  it("allows plain http only for a local stack or the Android emulator host", () => {
    expect(enrollmentUrl("http://127.0.0.1:54321")).toBe(
      `http://127.0.0.1:54321${ENROLL_FUNCTION_PATH}`,
    );
    expect(enrollmentUrl("http://localhost:54321")).not.toBeNull();
    expect(enrollmentUrl("http://10.0.2.2:54321")).not.toBeNull();
    expect(enrollmentUrl("http://abcd.supabase.co")).toBeNull();
    expect(enrollmentUrl("http://192.168.1.20:54321")).toBeNull();
  });

  it("refuses a missing, malformed or credential-carrying URL", () => {
    for (const bad of [
      undefined,
      "",
      "not a url",
      "ftp://abcd.supabase.co",
      "https://user:pw@abcd.supabase.co",
    ]) {
      expect(enrollmentUrl(bad)).toBeNull();
    }
  });
});

describe("parseEnrollmentResponse", () => {
  it("accepts the documented shape and renames the fields", () => {
    expect(parseEnrollmentResponse(GOOD_BODY)).toEqual({
      deviceId: DEVICE_ID_V4,
      email: GOOD_BODY.email,
      password: PASSWORD,
      facilityId: FACILITY_ID,
    });
  });

  it("rejects anything that is not exactly that shape", () => {
    const bad: unknown[] = [
      null,
      [],
      "x",
      {},
      { ...GOOD_BODY, device_id: "not-a-uuid" },
      { ...GOOD_BODY, facility_id: 7 },
      { ...GOOD_BODY, email: "" },
      { ...GOOD_BODY, email: "no-at-sign" },
      { ...GOOD_BODY, password: "short" },
      { ...GOOD_BODY, password: undefined },
      { device_id: DEVICE_ID_V4, email: GOOD_BODY.email, password: PASSWORD },
    ];
    for (const body of bad) expect(parseEnrollmentResponse(body)).toBeNull();
  });
});

describe("requestEnrollment", () => {
  it("posts the trimmed code and phone name with the anon key, and returns the credentials", async () => {
    const { fetchImpl, calls } = fakeFetch({ status: 200, body: GOOD_BODY });
    const outcome = await requestEnrollment(
      request(fetchImpl, { code: "  ab12cd34ef56 ", deviceName: " Gate 1 " }),
    );
    expect(outcome).toEqual({
      ok: true,
      credentials: {
        deviceId: DEVICE_ID_V4,
        email: GOOD_BODY.email,
        password: PASSWORD,
        facilityId: FACILITY_ID,
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}${ENROLL_FUNCTION_PATH}`);
    expect(calls[0]?.init.headers).toMatchObject({
      "content-type": "application/json",
      apikey: ANON,
      authorization: `Bearer ${ANON}`,
    });
    expect(JSON.parse(calls[0]?.init.body ?? "{}")).toEqual({
      code: "ab12cd34ef56",
      device_name: "Gate 1",
    });
  });

  it("sends nothing when the project URL or key is missing or unsafe", async () => {
    for (const over of [
      { baseUrl: undefined },
      { baseUrl: "http://abcd.supabase.co" },
      { anonKey: undefined },
      { anonKey: "   " },
    ]) {
      const { fetchImpl, calls } = fakeFetch({ status: 200, body: GOOD_BODY });
      expect(await requestEnrollment(request(fetchImpl, over))).toEqual({
        ok: false,
        reason: "NOT_CONFIGURED",
      });
      expect(calls).toHaveLength(0);
    }
  });

  it("sends nothing for a code or phone name that cannot be valid", async () => {
    for (const over of [
      { code: "" },
      { code: "has space" },
      { code: "a".repeat(65) },
      { code: "bad/char" },
      { deviceName: "   " },
      { deviceName: "n".repeat(61) },
    ]) {
      const { fetchImpl, calls } = fakeFetch({ status: 200, body: GOOD_BODY });
      expect(await requestEnrollment(request(fetchImpl, over))).toEqual({
        ok: false,
        reason: "BAD_INPUT",
      });
      expect(calls).toHaveLength(0);
    }
  });

  it("maps each documented failure to one reason", async () => {
    const cases: [number, unknown, EnrollmentFailure][] = [
      [400, { error: "INVALID_CODE" }, "INVALID_CODE"],
      [400, { error: "bad_request" }, "BAD_REQUEST"],
      [429, { error: "RATE_LIMITED" }, "RATE_LIMITED"],
      [401, { message: "Invalid JWT" }, "GATEWAY_REJECTED"],
      [403, null, "GATEWAY_REJECTED"],
      [500, { error: "enroll_failed" }, "SERVER_ERROR"],
      [503, "unavailable", "SERVER_ERROR"],
      [400, { error: "something_new" }, "BAD_RESPONSE"],
      [429, { error: "other" }, "BAD_RESPONSE"],
      [404, {}, "BAD_RESPONSE"],
    ];
    for (const [status, body, reason] of cases) {
      const { fetchImpl } = fakeFetch({ status, body });
      expect(await requestEnrollment(request(fetchImpl))).toEqual({ ok: false, reason });
    }
  });

  it("treats an unreadable reply as BAD_RESPONSE on success and by status otherwise", async () => {
    expect(
      await requestEnrollment(request(fakeFetch({ status: 200, jsonThrows: true }).fetchImpl)),
    ).toEqual({ ok: false, reason: "BAD_RESPONSE" });
    expect(
      await requestEnrollment(request(fakeFetch({ status: 429, jsonThrows: true }).fetchImpl)),
    ).toEqual({ ok: false, reason: "BAD_RESPONSE" });
    expect(
      await requestEnrollment(request(fakeFetch({ status: 502, jsonThrows: true }).fetchImpl)),
    ).toEqual({ ok: false, reason: "SERVER_ERROR" });
  });

  it("does not hand out half a credential when a 200 reply is malformed", async () => {
    const { fetchImpl } = fakeFetch({ status: 200, body: { ...GOOD_BODY, password: undefined } });
    expect(await requestEnrollment(request(fetchImpl))).toEqual({
      ok: false,
      reason: "BAD_RESPONSE",
    });
  });

  it("reports a network failure and a timeout as NETWORK", async () => {
    expect(await requestEnrollment(request(fakeFetch(new Error("offline")).fetchImpl))).toEqual({
      ok: false,
      reason: "NETWORK",
    });

    const hanging = (
      _url: string,
      init: { signal?: AbortSignal },
    ): Promise<{ status: number; json(): Promise<unknown> }> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    expect(await requestEnrollment(request(hanging as never, { timeoutMs: 5 }))).toEqual({
      ok: false,
      reason: "NETWORK",
    });
  });

  it("never puts the code, the password or the server's text in a failure result", async () => {
    const { fetchImpl } = fakeFetch({
      status: 400,
      body: { error: "INVALID_CODE", detail: "secret server text ab12cd34ef56" },
    });
    const outcome = await requestEnrollment(request(fetchImpl));
    const text = JSON.stringify(outcome);
    expect(text).not.toContain("ab12cd34ef56");
    expect(text).not.toContain("secret server text");
    expect(text).not.toContain(PASSWORD);
  });
});

describe("enrollmentFailureKey", () => {
  const reasons: EnrollmentFailure[] = [
    "NOT_CONFIGURED",
    "BAD_INPUT",
    "INVALID_CODE",
    "RATE_LIMITED",
    "BAD_REQUEST",
    "GATEWAY_REJECTED",
    "SERVER_ERROR",
    "NETWORK",
    "BAD_RESPONSE",
  ];

  it("gives every reason a message that exists in both languages", () => {
    for (const lang of ["en", "hi"]) {
      const json = JSON.parse(
        readFileSync(
          join(dirname(fileURLToPath(import.meta.url)), "..", "src", "i18n", `${lang}.json`),
          "utf8",
        ),
      ) as { enroll: Record<string, string> };
      for (const reason of reasons) {
        const key = enrollmentFailureKey(reason).replace(/^enroll\./, "");
        expect(json.enroll[key], `${lang}: ${reason}`).toBeTruthy();
      }
    }
  });

  it("shows the specific message for a wrong code and a rate limit, and a generic one otherwise", () => {
    expect(enrollmentFailureKey("INVALID_CODE")).toBe("enroll.errInvalidCode");
    expect(enrollmentFailureKey("RATE_LIMITED")).toBe("enroll.errRateLimited");
    expect(enrollmentFailureKey("SERVER_ERROR")).toBe(enrollmentFailureKey("BAD_RESPONSE"));
  });
});
