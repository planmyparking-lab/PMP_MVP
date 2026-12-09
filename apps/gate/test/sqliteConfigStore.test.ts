import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getConfig,
  type ConfigPage,
  type OpenSessionConfigRow,
  type PullTransport,
  type StaffRow,
} from "@pmp/sync-rules";

import { syncGateConfig } from "../src/data/configSync";
import { ConfigStoreError, SqliteConfigStore } from "../src/data/sqliteConfigStore";
import { createNodeSqliteDb, withOneRunFailure } from "./helpers/nodeSqliteDb";

/**
 * The Gate's SQLite `ConfigStore`/`ConfigReader` (SYNC-03). Runs the real SQL on `node:sqlite`,
 * the same engine split `sqliteOutboxStore.test.ts` uses, and drives the real `syncConfig()` and
 * `getConfig()` from `@pmp/sync-rules` against it, so the contract that package documents is
 * what is checked, not a re-statement of it.
 */

const STAFF_A = "0190a000-0000-7000-8000-0000000000a1";
const STAFF_B = "0190a000-0000-7000-8000-0000000000a2";
const T1 = "2026-12-01T05:00:00.000000+00:00";
const T2 = "2026-12-01T06:00:00.000000+00:00";

function staff(id: string, name: string, overrides: Partial<StaffRow> = {}): StaffRow {
  return {
    id,
    name,
    pin_hash: "ab".repeat(32),
    pin_salt: "cd".repeat(16),
    active: true,
    updated_at: T1,
    ...overrides,
  };
}

function session(id: string): OpenSessionConfigRow {
  return {
    session_id: id,
    facility_id: "fac",
    entry_event_id: "ev",
    zone_id: "zone",
    vehicle_class: "Car",
    short_code: "ABCDE",
    vehicle_no: null,
    pass_id: null,
    entry_time: T1,
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pmp-gate-config-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A store, by default already marked as having finished its first sync, so the tests that are
 * not about readiness can read what they wrote. Pass `ready = false` for the real starting state. */
async function freshStore(location = ":memory:", ready = true) {
  const db = createNodeSqliteDb(location);
  const store = new SqliteConfigStore(db);
  await store.init();
  if (ready) await store.markInitialSyncComplete(T1);
  return { db, store };
}

describe("never synced versus synced and empty", () => {
  it("answers undefined for a table that has never been synced", async () => {
    const { store } = await freshStore(":memory:", false);
    for (const table of ["facilities", "zones", "tariffs", "passes", "staff"] as const) {
      expect(await store.rows(table)).toBeUndefined();
      expect(await store.getCursor(table)).toBeUndefined();
    }
    expect(await store.openSessions()).toBeUndefined();
  });

  it("answers an empty list once an empty page was applied (synced, nothing there)", async () => {
    const { store } = await freshStore();
    await store.upsert("zones", []);
    expect(await store.rows("zones")).toEqual([]);
    expect(await store.rows("tariffs")).toBeUndefined();
  });

  it("init() is idempotent and keeps what is already stored", async () => {
    const { store } = await freshStore();
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    await store.init();
    expect(await store.rows("staff")).toHaveLength(1);
  });
});

describe("upsert", () => {
  it("stores rows by id, ordered by id, and keeps tables apart", async () => {
    const { store } = await freshStore();
    await store.upsert("staff", [staff(STAFF_B, "Bela"), staff(STAFF_A, "Asha")]);
    await store.upsert("zones", [{ id: "z1", name: "Zone 1" }]);
    const rows = (await store.rows("staff")) as StaffRow[];
    expect(rows.map((r) => r.id)).toEqual([STAFF_A, STAFF_B]);
    expect(rows[0]).toEqual(staff(STAFF_A, "Asha"));
    expect(await store.rows("zones")).toEqual([{ id: "z1", name: "Zone 1" }]);
  });

  it("updates a row with the same id instead of adding another (a deactivation is a flag)", async () => {
    const { store } = await freshStore();
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    await store.upsert("staff", [staff(STAFF_A, "Asha", { active: false, updated_at: T2 })]);
    const rows = (await store.rows("staff")) as StaffRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.active).toBe(false);
  });

  it("refuses a row without a string id, and writes nothing", async () => {
    const { store } = await freshStore();
    await expect(
      store.upsert("staff", [staff(STAFF_A, "Asha"), { name: "no id" }]),
    ).rejects.toBeInstanceOf(ConfigStoreError);
    await expect(store.upsert("staff", [42])).rejects.toBeInstanceOf(ConfigStoreError);
    expect(await store.rows("staff")).toBeUndefined();
  });

  it("is all or nothing: a failure part way leaves no rows and no synced marker", async () => {
    const real = createNodeSqliteDb();
    const flaky = withOneRunFailure(
      real,
      (sql) => sql.includes("INSERT INTO gate_config_rows"),
      new Error("disk full"),
    );
    const store = new SqliteConfigStore(flaky);
    await store.init();
    await store.markInitialSyncComplete(T1);
    await expect(store.upsert("staff", [staff(STAFF_A, "Asha")])).rejects.toThrow("disk full");
    expect(await store.rows("staff")).toBeUndefined();
    // The failure fires once; a retry then succeeds.
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    expect(await store.rows("staff")).toHaveLength(1);
  });
});

describe("cursor", () => {
  it("round-trips, replaces, and marks the table synced on its own", async () => {
    const { store } = await freshStore();
    await store.setCursor("tariffs", { updatedAt: T1, id: STAFF_A });
    expect(await store.getCursor("tariffs")).toEqual({ updatedAt: T1, id: STAFF_A });
    expect(await store.rows("tariffs")).toEqual([]);
    await store.setCursor("tariffs", { updatedAt: T2, id: STAFF_B });
    expect(await store.getCursor("tariffs")).toEqual({ updatedAt: T2, id: STAFF_B });
  });

  it("is undefined for a table that was applied but never given a cursor", async () => {
    const { store } = await freshStore();
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    expect(await store.getCursor("staff")).toBeUndefined();
  });

  it("setting a cursor does not wipe rows already stored", async () => {
    const { store } = await freshStore();
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    await store.setCursor("staff", { updatedAt: T1, id: STAFF_A });
    expect(await store.rows("staff")).toHaveLength(1);
  });
});

describe("open sessions", () => {
  it("replaces the whole set, and an empty set is a real answer", async () => {
    const { store } = await freshStore();
    await store.replaceOpenSessions([session("s1"), session("s2")]);
    expect((await store.openSessions())?.map((s) => s.session_id)).toEqual(["s1", "s2"]);
    await store.replaceOpenSessions([session("s3")]);
    expect((await store.openSessions())?.map((s) => s.session_id)).toEqual(["s3"]);
    await store.replaceOpenSessions([]);
    expect(await store.openSessions()).toEqual([]);
  });

  it("keeps the old set when the replacement fails part way", async () => {
    const real = createNodeSqliteDb();
    const store = new SqliteConfigStore(real);
    await store.init();
    await store.markInitialSyncComplete(T1);
    await store.replaceOpenSessions([session("old")]);
    const flaky = new SqliteConfigStore(
      withOneRunFailure(
        real,
        (sql) => sql.includes("INSERT INTO gate_open_sessions"),
        new Error("boom"),
      ),
    );
    await expect(flaky.replaceOpenSessions([session("new")])).rejects.toThrow("boom");
    expect((await store.openSessions())?.map((s) => s.session_id)).toEqual(["old"]);
  });
});

describe("restart and corruption", () => {
  it("reads back after the database is closed and reopened", async () => {
    const file = join(dir, "config.db");
    const first = await freshStore(file);
    await first.store.upsert("staff", [staff(STAFF_A, "Asha", { active: false })]);
    await first.store.setCursor("staff", { updatedAt: T1, id: STAFF_A });
    await first.store.replaceOpenSessions([session("s1")]);
    first.db.close();

    const second = await freshStore(file);
    expect(((await second.store.rows("staff")) as StaffRow[])[0]?.active).toBe(false);
    expect(await second.store.getCursor("staff")).toEqual({ updatedAt: T1, id: STAFF_A });
    expect((await second.store.openSessions())?.[0]?.session_id).toBe("s1");
    second.db.close();
  });

  it("fails closed when a stored row is no longer valid JSON", async () => {
    const { db, store } = await freshStore();
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    await db.runAsync("UPDATE gate_config_rows SET body = ? WHERE id = ?", ["{not json", STAFF_A]);
    await expect(store.rows("staff")).rejects.toBeInstanceOf(ConfigStoreError);
  });
});

describe("driven by the real syncConfig() and getConfig()", () => {
  type Handler = (table: string, cursor: unknown) => unknown[];

  function transport(handler: Handler, sessions: unknown[] = []) {
    const calls: { table: string; cursor: unknown }[] = [];
    const t: PullTransport = {
      async pullConfig(table, cursor): Promise<ConfigPage> {
        calls.push({ table, cursor });
        return { rows: handler(table, cursor), serverNowMs: Date.parse("2026-12-01T12:00:00Z") };
      },
      async pullOpenSessions() {
        return sessions;
      },
    };
    return { t, calls };
  }

  it("first sync: every table reaches READY (empty ones too), staff keeps the inactive guard", async () => {
    const { store } = await freshStore(":memory:", false);
    expect(await getConfig(store, "staff")).toEqual({ kind: "NOT_YET_SYNCED" });

    // A transport that serves each table's rows once, then nothing (the "no more rows" signal).
    const served = new Set<string>();
    const { t } = transport((table) => {
      if (table !== "staff" || served.has(table)) return [];
      served.add(table);
      return [staff(STAFF_A, "Asha"), staff(STAFF_B, "Bela", { active: false, updated_at: T2 })];
    });
    const outcome = await syncGateConfig(t, store, () => T2);
    expect(outcome.kind).toBe("SYNCED");

    const result = await getConfig<StaffRow>(store, "staff");
    expect(result.kind).toBe("READY");
    if (result.kind === "READY") {
      expect(result.rows.map((r) => [r.id, r.active])).toEqual([
        [STAFF_A, true],
        [STAFF_B, false],
      ]);
    }
    // Tables that came back empty are READY and empty, not "never synced".
    expect(await getConfig(store, "zones")).toEqual({ kind: "READY", rows: [] });
  });

  it("second sync asks only for what is newer than the stored cursor", async () => {
    const { store } = await freshStore(":memory:", false);
    const served = new Set<string>();
    const first = transport((table) => {
      if (table !== "staff" || served.has("first")) return [];
      served.add("first");
      return [staff(STAFF_A, "Asha")]; // updated_at T1, well before serverNowMs
    });
    await syncGateConfig(first.t, store, () => T2);
    expect(await store.getCursor("staff")).toEqual({ updatedAt: T1, id: STAFF_A });

    const second = transport(() => []);
    await syncGateConfig(second.t, store, () => T2);
    const staffCalls = second.calls.filter((c) => c.table === "staff");
    expect(staffCalls[0]?.cursor).toEqual({ updatedAt: T1, id: STAFF_A });
  });

  it("a later deactivation of the same guard replaces the stored row", async () => {
    const { store } = await freshStore(":memory:", false);
    let syncNo = 0;
    const servedThisSync = new Set<string>();
    const t = transport((table) => {
      if (table !== "staff" || servedThisSync.has(table)) return [];
      servedThisSync.add(table);
      return syncNo === 1
        ? [staff(STAFF_A, "Asha")]
        : [staff(STAFF_A, "Asha", { active: false, updated_at: T2 })];
    }).t;

    syncNo = 1;
    await syncGateConfig(t, store, () => T2);
    expect(((await store.rows("staff")) as StaffRow[])[0]?.active).toBe(true);

    syncNo = 2;
    servedThisSync.clear();
    await syncGateConfig(t, store, () => T2);
    const result = await getConfig<StaffRow>(store, "staff");
    expect(result.kind === "READY" && result.rows).toHaveLength(1);
    expect(result.kind === "READY" && result.rows[0]?.active).toBe(false);
  });

  it("replaces the open sessions on every pull", async () => {
    const { store } = await freshStore(":memory:", false);
    await syncGateConfig(transport(() => [], [session("s1")]).t, store, () => T2);
    expect((await store.openSessions())?.map((s) => s.session_id)).toEqual(["s1"]);
    await syncGateConfig(transport(() => [], [session("s2")]).t, store, () => T2);
    expect((await store.openSessions())?.map((s) => s.session_id)).toEqual(["s2"]);
  });
});

describe("a finished first sync is what makes the config READY (OQ-78)", () => {
  type Pull = (table: string, cursor: unknown) => unknown[];

  function transportOf(pull: Pull, sessions: unknown[] = []): PullTransport {
    return {
      async pullConfig(table, cursor): Promise<ConfigPage> {
        return { rows: pull(table, cursor), serverNowMs: Date.parse("2026-12-01T12:00:00Z") };
      },
      async pullOpenSessions() {
        return sessions;
      },
    };
  }

  async function rawStaffRows(db: { getAllAsync: <T>(sql: string, p: never[]) => Promise<T[]> }) {
    const found = await db.getAllAsync<{ n: number }>(
      "SELECT COUNT(*) AS n FROM gate_config_rows WHERE tbl = 'staff'",
      [],
    );
    return Number(found[0]?.n);
  }

  it("an interrupted first sync never reports READY, even though page one was applied", async () => {
    const { db, store } = await freshStore(":memory:", false);
    let staffCalls = 0;
    let failSecondStaffPage = true;
    const flaky = transportOf((table) => {
      if (table !== "staff") return [];
      staffCalls += 1;
      if (staffCalls === 1) return [staff(STAFF_A, "Asha")];
      if (failSecondStaffPage) throw new Error("network down");
      return [];
    });

    const outcome = await syncGateConfig(flaky, store, () => T2);
    expect(outcome.kind).toBe("FAILED");
    // Page one really is on the phone ...
    expect(await rawStaffRows(db)).toBe(1);
    // ... and the earlier, empty tables were applied too, yet nothing reads as ready.
    expect(await store.isInitialSyncComplete()).toBe(false);
    expect(await getConfig(store, "staff")).toEqual({ kind: "NOT_YET_SYNCED" });
    expect(await getConfig(store, "zones")).toEqual({ kind: "NOT_YET_SYNCED" });
    expect(await store.openSessions()).toBeUndefined();

    // Resuming from where it stopped finishes the sync and only then flips to READY.
    failSecondStaffPage = false;
    staffCalls = 1; // the resumed pull is served as "no more rows" past the stored cursor
    const resumed = await syncGateConfig(flaky, store, () => T2);
    expect(resumed.kind).toBe("SYNCED");
    expect(await store.isInitialSyncComplete()).toBe(true);
    const ready = await getConfig<StaffRow>(store, "staff");
    expect(ready.kind === "READY" && ready.rows.map((r) => r.id)).toEqual([STAFF_A]);
  });

  it("an invalid page leaves the device not ready", async () => {
    const { store } = await freshStore(":memory:", false);
    const bad = transportOf((table) =>
      table === "staff" ? [{ id: STAFF_A, name: "no active flag" }] : [],
    );
    const outcome = await syncGateConfig(bad, store, () => T2);
    expect(outcome.kind).toBe("INVALID_ROWS");
    expect(await store.isInitialSyncComplete()).toBe(false);
    expect(await getConfig(store, "staff")).toEqual({ kind: "NOT_YET_SYNCED" });
  });

  it("is set only by a SYNCED outcome, and survives a restart", async () => {
    const file = join(dir, "ready.db");
    const first = await freshStore(file, false);
    const done = new Set<string>();
    const ok = transportOf((table) => {
      if (table !== "staff" || done.has(table)) return [];
      done.add(table);
      return [staff(STAFF_A, "Asha")];
    });
    expect((await syncGateConfig(ok, first.store, () => T2)).kind).toBe("SYNCED");
    first.db.close();

    const second = await freshStore(file, false);
    expect(await second.store.isInitialSyncComplete()).toBe(true);
    expect((await getConfig(second.store, "staff")).kind).toBe("READY");
    second.db.close();
  });

  it("a later failed sync does not take readiness away or touch the config already on the phone", async () => {
    const { store } = await freshStore(":memory:", false);
    const done = new Set<string>();
    await syncGateConfig(
      transportOf((table) => {
        if (table !== "staff" || done.has(table)) return [];
        done.add(table);
        return [staff(STAFF_A, "Asha")];
      }),
      store,
      () => T2,
    );
    const broken = transportOf(() => {
      throw new Error("offline");
    });
    expect((await syncGateConfig(broken, store, () => T2)).kind).toBe("FAILED");
    expect(await store.isInitialSyncComplete()).toBe(true);
    const still = await getConfig<StaffRow>(store, "staff");
    expect(still.kind === "READY" && still.rows).toHaveLength(1);
  });

  it("markInitialSyncComplete is idempotent", async () => {
    const { store } = await freshStore(":memory:", false);
    await store.markInitialSyncComplete(T1);
    await store.markInitialSyncComplete(T2);
    expect(await store.isInitialSyncComplete()).toBe(true);
  });
});

describe("re-enrolment clears the previous facility", () => {
  it("binds on first use, does nothing for the same facility, and wipes everything for another", async () => {
    const { db, store } = await freshStore(":memory:", false);
    expect(await store.bindToFacility("fac-A")).toBe("BOUND");
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    await store.setCursor("staff", { updatedAt: T1, id: STAFF_A });
    await store.replaceOpenSessions([session("s1")]);
    await store.markInitialSyncComplete(T1);

    expect(await store.bindToFacility("fac-A")).toBe("SAME");
    expect(await store.rows("staff")).toHaveLength(1);

    expect(await store.bindToFacility("fac-B")).toBe("CLEARED");
    expect(await store.isInitialSyncComplete()).toBe(false);
    expect(await store.rows("staff")).toBeUndefined();
    expect(await store.getCursor("staff")).toBeUndefined();
    expect(await store.openSessions()).toBeUndefined();
    for (const tbl of ["gate_config_rows", "gate_config_state", "gate_open_sessions"]) {
      const left = await db.getAllAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM ${tbl}`, []);
      expect(Number(left[0]?.n)).toBe(0);
    }
    // The new facility is the bound one now: asking again for it changes nothing.
    expect(await store.bindToFacility("fac-B")).toBe("SAME");
  });

  it("refuses an empty facility id", async () => {
    const { store } = await freshStore(":memory:", false);
    await expect(store.bindToFacility("")).rejects.toBeInstanceOf(ConfigStoreError);
  });

  it("clear() wipes the mirror and the flag, and is all or nothing", async () => {
    const real = createNodeSqliteDb();
    const store = new SqliteConfigStore(real);
    await store.init();
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    await store.markInitialSyncComplete(T1);

    const flaky = new SqliteConfigStore(
      withOneRunFailure(
        real,
        (sql) => sql.includes("DELETE FROM gate_config_state"),
        new Error("boom"),
      ),
    );
    await expect(flaky.clear()).rejects.toThrow("boom");
    expect(await store.isInitialSyncComplete()).toBe(true);
    expect(await store.rows("staff")).toHaveLength(1);

    await store.clear();
    expect(await store.isInitialSyncComplete()).toBe(false);
    expect(await store.rows("staff")).toBeUndefined();
  });
});

describe("PIN data of deactivated guards is not kept (OQ-80)", () => {
  it("stores an inactive guard with the flag but without hash or salt", async () => {
    const { store } = await freshStore();
    await store.upsert("staff", [
      staff(STAFF_A, "Asha"),
      staff(STAFF_B, "Bela", { active: false }),
    ]);
    const rows = (await store.rows("staff")) as StaffRow[];
    const active = rows.find((r) => r.id === STAFF_A);
    const inactive = rows.find((r) => r.id === STAFF_B);
    expect(active?.pin_hash).toBe("ab".repeat(32));
    expect(active?.pin_salt).toBe("cd".repeat(16));
    expect(inactive?.active).toBe(false);
    expect(inactive?.pin_hash).toBe("");
    expect(inactive?.pin_salt).toBe("");
    expect(inactive?.name).toBe("Bela");
  });

  it("a guard deactivated later loses the stored hash, and gets it back when reactivated", async () => {
    const { store } = await freshStore();
    await store.upsert("staff", [staff(STAFF_A, "Asha")]);
    await store.upsert("staff", [staff(STAFF_A, "Asha", { active: false, updated_at: T2 })]);
    expect(((await store.rows("staff")) as StaffRow[])[0]?.pin_hash).toBe("");
    await store.upsert("staff", [
      staff(STAFF_A, "Asha", { updated_at: "2026-12-01T07:00:00.000000+00:00" }),
    ]);
    const back = ((await store.rows("staff")) as StaffRow[])[0];
    expect(back?.active).toBe(true);
    expect(back?.pin_hash).toBe("ab".repeat(32));
  });

  it("only touches the staff table", async () => {
    const { store } = await freshStore();
    await store.upsert("zones", [{ id: "z1", active: false, pin_hash: "keep" }]);
    expect(await store.rows("zones")).toEqual([{ id: "z1", active: false, pin_hash: "keep" }]);
  });
});
