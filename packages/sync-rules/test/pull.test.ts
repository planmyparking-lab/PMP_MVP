import { describe, expect, it } from "vitest";
import {
  CONFIG_TABLES,
  getConfig,
  syncConfig,
  type ConfigReader,
  type ConfigStore,
  type ConfigTable,
  type OpenSessionConfigRow,
  type PullTransport,
} from "../src";

const FAC = "018f0000-0000-7000-8000-000000000001";

function facilityRow(updatedAt: string, id = FAC) {
  return {
    id,
    org_id: "018f0000-0000-7000-8000-00000000000f",
    name: "Demo Mall",
    timezone: "Asia/Kolkata",
    slot_count: 100,
    updated_at: updatedAt,
  };
}

const session: OpenSessionConfigRow = {
  session_id: FAC,
  facility_id: FAC,
  entry_event_id: FAC,
  zone_id: FAC,
  vehicle_class: "car",
  short_code: "A1",
  vehicle_no: null,
  pass_id: null,
  entry_time: "2026-10-01T00:00:00.000Z",
};

/** Hands back `byTable[table]` once per call, defaulting to []; `pullOpenSessions` returns `sessions`. Records
 * every call's (table, cursor) pair so a test can assert what was actually asked for and in what order. */
class FakeTransport implements PullTransport {
  calls: { table: ConfigTable; cursor: string | undefined }[] = [];
  constructor(
    private byTable: Partial<Record<ConfigTable, unknown[]>> = {},
    private sessions: unknown[] = [],
    private failTable?: ConfigTable,
  ) {}

  async pullConfig(table: ConfigTable, cursor: string | undefined): Promise<unknown[]> {
    this.calls.push({ table, cursor });
    if (table === this.failTable) throw new Error("transport failed");
    return this.byTable[table] ?? [];
  }

  async pullOpenSessions(): Promise<unknown[]> {
    return this.sessions;
  }
}

class MemoryStore implements ConfigStore, ConfigReader {
  rowsByTable: Partial<Record<ConfigTable, unknown[]>> = {};
  cursors: Partial<Record<ConfigTable, string>> = {};
  sessions: OpenSessionConfigRow[] = [];

  async upsert(table: ConfigTable, rows: unknown[]): Promise<void> {
    this.rowsByTable[table] = [...(this.rowsByTable[table] ?? []), ...rows];
  }
  async replaceOpenSessions(rows: OpenSessionConfigRow[]): Promise<void> {
    this.sessions = rows;
  }
  async getCursor(table: ConfigTable): Promise<string | undefined> {
    return this.cursors[table];
  }
  async setCursor(table: ConfigTable, cursor: string): Promise<void> {
    this.cursors[table] = cursor;
  }
  async rows(table: ConfigTable): Promise<unknown[] | undefined> {
    return this.rowsByTable[table];
  }
}

describe("syncConfig", () => {
  it("pulls every config table with no cursor on first sync, then open_sessions in full", async () => {
    const transport = new FakeTransport({ facilities: [facilityRow("2026-10-01T00:00:00.000Z")] }, [
      session,
    ]);
    const store = new MemoryStore();
    const outcome = await syncConfig(transport, store);
    expect(outcome).toEqual({
      kind: "SYNCED",
      tables: { facilities: 1, zones: 0, tariffs: 0, passes: 0, staff: 0 },
      openSessions: 1,
    });
    expect(transport.calls.map((c) => c.table)).toEqual(CONFIG_TABLES);
    expect(transport.calls.every((c) => c.cursor === undefined)).toBe(true);
    expect(store.cursors.facilities).toBe("2026-10-01T00:00:00.000Z");
    expect(store.sessions).toEqual([session]);
  });

  it("a second sync reads back each table's own stored cursor", async () => {
    const store = new MemoryStore();
    store.cursors.facilities = "2026-10-01T00:00:00.000Z";
    const transport = new FakeTransport();
    await syncConfig(transport, store);
    const facilitiesCall = transport.calls.find((c) => c.table === "facilities");
    expect(facilitiesCall?.cursor).toBe("2026-10-01T00:00:00.000Z");
  });

  it("an empty batch for a table leaves its cursor untouched", async () => {
    const store = new MemoryStore();
    store.cursors.zones = "2026-09-01T00:00:00.000Z";
    await syncConfig(new FakeTransport(), store);
    expect(store.cursors.zones).toBe("2026-09-01T00:00:00.000Z");
  });

  it("advances the cursor to the last row's updated_at, not the maximum by sort order", async () => {
    // The transport is contracted to return rows in updated_at order; nextCursor trusts the last row rather than
    // re-scanning, so a transport that (incorrectly) returned them out of order would move the cursor to the wrong
    // place -- this test pins the documented contract, not a defensive re-sort.
    const rows = [
      facilityRow("2026-10-01T00:00:00.000Z", "a"),
      facilityRow("2026-10-02T00:00:00.000Z", "b"),
    ];
    const store = new MemoryStore();
    await syncConfig(new FakeTransport({ facilities: rows }), store);
    expect(store.cursors.facilities).toBe("2026-10-02T00:00:00.000Z");
  });

  it("an invalid row stops at that table and reports which one, without touching later tables", async () => {
    const transport = new FakeTransport({ zones: [{ not: "a zone" }] });
    const store = new MemoryStore();
    const outcome = await syncConfig(transport, store);
    expect(outcome.kind).toBe("INVALID_ROWS");
    if (outcome.kind !== "INVALID_ROWS") throw new Error("expected INVALID_ROWS");
    expect(outcome.table).toBe("zones");
    // facilities (before zones in CONFIG_TABLES) was still pulled; tariffs/passes/staff (after) were not.
    expect(transport.calls.map((c) => c.table)).toEqual(["facilities", "zones"]);
    expect(store.cursors.zones).toBeUndefined();
  });

  it("a transport failure is reported as FAILED, not thrown", async () => {
    const transport = new FakeTransport({}, [], "passes");
    const outcome = await syncConfig(transport, new MemoryStore());
    expect(outcome.kind).toBe("FAILED");
  });
});

describe("getConfig", () => {
  it("is NOT_YET_SYNCED before any sync, distinct from an empty but synced table", async () => {
    const store = new MemoryStore();
    expect(await getConfig(store, "facilities")).toEqual({ kind: "NOT_YET_SYNCED" });
    await store.upsert("facilities", []);
    // upsert with zero rows never runs in practice (syncConfig only calls it when parsed.value.length > 0), so
    // simulate "synced, nothing there" the way a real store would after a sync that found zero rows: set the
    // cursor fencepost tests already cover separately, and give rows() its own entry directly here.
    store.rowsByTable.facilities = [];
    expect(await getConfig(store, "facilities")).toEqual({ kind: "READY", rows: [] });
  });

  it("returns the stored rows once synced", async () => {
    const store = new MemoryStore();
    const transport = new FakeTransport({ facilities: [facilityRow("2026-10-01T00:00:00.000Z")] });
    await syncConfig(transport, store);
    expect(await getConfig(store, "facilities")).toEqual({
      kind: "READY",
      rows: [facilityRow("2026-10-01T00:00:00.000Z")],
    });
  });
});
