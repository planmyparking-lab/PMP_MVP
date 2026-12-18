import { describe, expect, it } from "vitest";

import {
  DEVICE_CREDENTIALS_KEY,
  clearDeviceCredentials,
  loadDeviceCredentials,
  saveDeviceCredentials,
} from "../src/auth/deviceCredentials";
import type { DeviceCredentials } from "../src/auth/enrollment";

const CREDENTIALS: DeviceCredentials = {
  deviceId: "5b0c6a1e-8f7d-4c3a-9e2b-1a2b3c4d5e6f",
  email: "device-5b0c6a1e@device.parkos.internal",
  password: "test-device-password-".repeat(2).slice(0, 44), // no entropy: nothing for a secret scanner to flag
  facilityId: "0190a000-0000-7000-8000-000000000001",
};

function memoryKv(
  over: { dropWrites?: boolean; failGet?: boolean; failSet?: boolean; withDelete?: boolean } = {},
) {
  const data = new Map<string, string>();
  const kv = {
    async get(key: string) {
      if (over.failGet) throw new Error("keystore locked");
      return data.get(key) ?? null;
    },
    async set(key: string, value: string) {
      if (over.failSet) throw new Error("disk full");
      if (!over.dropWrites) data.set(key, value);
    },
    ...(over.withDelete
      ? {
          async delete(key: string) {
            data.delete(key);
          },
        }
      : {}),
  };
  return { kv, data };
}

describe("saveDeviceCredentials and loadDeviceCredentials", () => {
  it("round-trips the credentials exactly, including a v4 device id", async () => {
    const { kv } = memoryKv();
    expect(await loadDeviceCredentials(kv)).toEqual({ ok: true, credentials: null });
    expect(await saveDeviceCredentials(kv, CREDENTIALS)).toEqual({ ok: true });
    expect(await loadDeviceCredentials(kv)).toEqual({ ok: true, credentials: CREDENTIALS });
  });

  it("does not count a write that did not persist as saved", async () => {
    const { kv } = memoryKv({ dropWrites: true });
    expect(await saveDeviceCredentials(kv, CREDENTIALS)).toEqual({
      ok: false,
      reason: "STORE_UNAVAILABLE",
    });
  });

  it("reports a store that throws, on write and on read", async () => {
    expect(await saveDeviceCredentials(memoryKv({ failSet: true }).kv, CREDENTIALS)).toEqual({
      ok: false,
      reason: "STORE_UNAVAILABLE",
    });
    expect(await loadDeviceCredentials(memoryKv({ failGet: true }).kv)).toEqual({
      ok: false,
      reason: "STORE_UNAVAILABLE",
    });
  });

  it("fails closed on a stored record that is damaged, instead of saying 'not enrolled'", async () => {
    const records = [
      "{not json",
      JSON.stringify({ v: 2, device_id: CREDENTIALS.deviceId }),
      JSON.stringify({ device_id: CREDENTIALS.deviceId, email: CREDENTIALS.email }),
      JSON.stringify({
        v: 1,
        device_id: "nope",
        email: CREDENTIALS.email,
        password: CREDENTIALS.password,
        facility_id: CREDENTIALS.facilityId,
      }),
      JSON.stringify({
        v: 1,
        device_id: CREDENTIALS.deviceId,
        email: CREDENTIALS.email,
        password: "short",
        facility_id: CREDENTIALS.facilityId,
      }),
      "42",
      "null",
    ];
    for (const record of records) {
      const { kv, data } = memoryKv();
      data.set(DEVICE_CREDENTIALS_KEY, record);
      expect(await loadDeviceCredentials(kv), record).toEqual({ ok: false, reason: "CORRUPTED" });
    }
  });

  it("keeps the password out of a failure result", async () => {
    const { kv, data } = memoryKv();
    data.set(DEVICE_CREDENTIALS_KEY, JSON.stringify({ v: 1, password: CREDENTIALS.password }));
    expect(JSON.stringify(await loadDeviceCredentials(kv))).not.toContain(CREDENTIALS.password);
  });
});

describe("clearDeviceCredentials", () => {
  it("removes the record with delete() when the store has one", async () => {
    const { kv, data } = memoryKv({ withDelete: true });
    await saveDeviceCredentials(kv, CREDENTIALS);
    expect(await clearDeviceCredentials(kv)).toEqual({ ok: true });
    expect(data.has(DEVICE_CREDENTIALS_KEY)).toBe(false);
    expect(await loadDeviceCredentials(kv)).toEqual({ ok: true, credentials: null });
  });

  it("blanks the record when the store has no delete()", async () => {
    const { kv } = memoryKv();
    await saveDeviceCredentials(kv, CREDENTIALS);
    expect(await clearDeviceCredentials(kv)).toEqual({ ok: true });
    expect(await loadDeviceCredentials(kv)).toEqual({ ok: true, credentials: null });
  });

  it("reports a clear that did not take effect", async () => {
    const { kv, data } = memoryKv({ dropWrites: true });
    data.set(DEVICE_CREDENTIALS_KEY, "still here");
    expect(await clearDeviceCredentials(kv)).toEqual({ ok: false, reason: "STORE_UNAVAILABLE" });
  });
});
