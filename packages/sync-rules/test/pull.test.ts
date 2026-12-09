import { describe, expect, it } from "vitest";
import {
  CURSOR_SAFETY_MARGIN_MS,
  getConfig,
  isInitialSyncComplete,
  stableCursor,
  syncConfig,
  type ConfigCursor,
  type ConfigPage,
  type ConfigReader,
  type ConfigStore,
  type ConfigTable,
  type OpenSessionConfigRow,
  type PullTransport,
} from "../src";

const FAC = "018f0000-0000-7000-8000-000000000001";
// Fixtures use dates no later than 2026-10-02, deep enough in the past relative to this default server clock that
// they are always "stable" (older than CURSOR_SAFETY_MARGIN_MS) without any test needing to think about the margin
// -- tests that care about the margin itself pass their own serverNowMs (see the "stableCursor" and "late commit"
// blocks).
const DEFAULT_SERVER_NOW_MS = Date.parse("2026-10-05T00:00:00.000Z");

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

/** Serves each table's configured rows as ONE page on the first call, then an empty page on every call after --
 * syncConfig's own pagination loop (page until empty) requires that second, terminating call, so a fixed one-shot
 * answer (the pre-pagination behaviour) would make every table's pull loop forever. Records every call's (table,
 * cursor) pair so a test can assert what was actually asked for and in what order. `serverNowMs` defaults far
 * enough past the 2026-10 fixtures that they read as stable without a test having to think about the margin. */
class FakeTransport implements PullTransport {
  calls: { table: ConfigTable; cursor: ConfigCursor | undefined }[] = [];
  private served = new Set<ConfigTable>();
  constructor(
    private byTable: Partial<Record<ConfigTable, unknown[]>> = {},
    private sessions: unknown[] = [],
    private failTable?: ConfigTable,
    private serverNowMs: number = DEFAULT_SERVER_NOW_MS,
  ) {}

  async pullConfig(table: ConfigTable, cursor: ConfigCursor | undefined): Promise<ConfigPage> {
    this.calls.push({ table, cursor });
    if (table === this.failTable) throw new Error("transport failed");
    if (this.served.has(table)) return { rows: [], serverNowMs: this.serverNowMs };
    this.served.add(table);
    return { rows: this.byTable[table] ?? [], serverNowMs: this.serverNowMs };
  }

  async pullOpenSessions(): Promise<unknown[]> {
    return this.sessions;
  }
}

/** Serves a fixed sequence of pages for ONE table (every other table empty), one per call, then empty forever --
 * the shape a real page-limited transport has. Dedicated to the pagination tests so FakeTransport above can stay
 * simple for everything else. */
class PagingTransport implements PullTransport {
  calls: (ConfigCursor | undefined)[] = [];
  private index = 0;
  constructor(
    private table: ConfigTable,
    private pages: unknown[][],
    private serverNowMs: number = DEFAULT_SERVER_NOW_MS,
  ) {}

  async pullConfig(table: ConfigTable, cursor: ConfigCursor | undefined): Promise<ConfigPage> {
    if (table !== this.table) return { rows: [], serverNowMs: this.serverNowMs };
    this.calls.push(cursor);
    const rows = this.pages[this.index] ?? [];
    this.index += 1;
    return { rows, serverNowMs: this.serverNowMs };
  }

  async pullOpenSessions(): Promise<unknown[]> {
    return [];
  }
}

class MemoryStore implements ConfigStore, ConfigReader {
  rowsByTable: Partial<Record<ConfigTable, unknown[]>> = {};
  cursors: Partial<Record<ConfigTable, ConfigCursor>> = {};
  sessions: OpenSessionConfigRow[] = [];

  async upsert(table: ConfigTable, rows: unknown[]): Promise<void> {
    this.rowsByTable[table] = [...(this.rowsByTable[table] ?? []), ...rows];
  }
  async replaceOpenSessions(rows: OpenSessionConfigRow[]): Promise<void> {
    this.sessions = rows;
  }
  async getCursor(table: ConfigTable): Promise<ConfigCursor | undefined> {
    return this.cursors[table];
  }
  async setCursor(table: ConfigTable, cursor: ConfigCursor): Promise<void> {
    this.cursors[table] = cursor;
  }
  async rows(table: ConfigTable): Promise<unknown[] | undefined> {
    return this.rowsByTable[table];
  }
}

describe("stableCursor", () => {
  // Its own clock, exactly 60s past the row fixtures below (unrelated to DEFAULT_SERVER_NOW_MS, which only needs
  // to be generously past the OTHER fixtures used lower in this file, not exactly 60s past anything).
  const NOW = Date.parse("2026-10-01T00:01:00.000Z");

  it("returns undefined for an empty batch", () => {
    expect(stableCursor([], NOW)).toBeUndefined();
  });

  it("advances to the last row older than the margin, not simply the last row", () => {
    const rows = [
      { updated_at: "2026-10-01T00:00:00.000Z", id: "a" }, // 60s old: stable
      { updated_at: "2026-10-01T00:00:58.000Z", id: "b" }, // 2s old: inside the 5s margin, not yet stable
    ];
    expect(stableCursor(rows, NOW, 5000)).toEqual({
      updatedAt: "2026-10-01T00:00:00.000Z",
      id: "a",
    });
  });

  it("returns undefined when nothing in the batch is old enough yet", () => {
    const rows = [{ updated_at: "2026-10-01T00:00:59.000Z", id: "a" }]; // 1s old
    expect(stableCursor(rows, NOW, 5000)).toBeUndefined();
  });

  it("breaks a tied updated_at by id: the LAST tied row in the given order is the one that counts", () => {
    const rows = [
      { updated_at: "2026-10-01T00:00:00.000Z", id: "a" },
      { updated_at: "2026-10-01T00:00:00.000Z", id: "b" },
    ];
    expect(stableCursor(rows, NOW)).toEqual({ updatedAt: "2026-10-01T00:00:00.000Z", id: "b" });
  });

  it("throws rather than silently accepting an unparseable updated_at as stable (Akanksha's review on #96)", () => {
    // NaN (what Date.parse("garbage") returns) compares false against anything, including `> floorMs` -- a row
    // like this would otherwise fall through to "stable" and get stored as the next cursor.
    const rows = [{ updated_at: "garbage", id: "a" }];
    expect(() => stableCursor(rows, NOW)).toThrow(/unparseable updated_at/);
  });
});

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
    // facilities gets two calls (its one page of data, then the empty page that ends its own pagination loop);
    // every other table is already empty on its first call, so one call each ends theirs immediately.
    expect(transport.calls.map((c) => c.table)).toEqual([
      "facilities",
      "facilities",
      "zones",
      "tariffs",
      "passes",
      "staff",
    ]);
    expect(transport.calls[0]!.cursor).toBeUndefined();
    expect(store.cursors.facilities).toEqual({ updatedAt: "2026-10-01T00:00:00.000Z", id: FAC });
    expect(store.sessions).toEqual([session]);
  });

  it("a second sync reads back each table's own stored cursor", async () => {
    const store = new MemoryStore();
    const cursor: ConfigCursor = { updatedAt: "2026-10-01T00:00:00.000Z", id: "a" };
    store.cursors.facilities = cursor;
    const transport = new FakeTransport();
    await syncConfig(transport, store);
    const facilitiesCall = transport.calls.find((c) => c.table === "facilities");
    expect(facilitiesCall?.cursor).toEqual(cursor);
  });

  it("an empty batch for a table leaves its cursor untouched", async () => {
    const store = new MemoryStore();
    const cursor: ConfigCursor = { updatedAt: "2026-09-01T00:00:00.000Z", id: "a" };
    store.cursors.zones = cursor;
    await syncConfig(new FakeTransport(), store);
    expect(store.cursors.zones).toEqual(cursor);
  });

  it("advances the cursor to the last (updated_at, id), not the maximum by sort order", async () => {
    // The transport is contracted to return rows in (updated_at, id) order; stableCursor trusts that order rather
    // than re-scanning for a maximum, so a transport that (incorrectly) returned them out of order would move the
    // cursor to the wrong place -- this test pins the documented contract, not a defensive re-sort.
    const rows = [
      facilityRow("2026-10-01T00:00:00.000Z", "a"),
      facilityRow("2026-10-02T00:00:00.000Z", "b"),
    ];
    const store = new MemoryStore();
    await syncConfig(new FakeTransport({ facilities: rows }), store);
    expect(store.cursors.facilities).toEqual({ updatedAt: "2026-10-02T00:00:00.000Z", id: "b" });
  });

  it("two rows that tie on updated_at both reach the store, and the cursor lands on the second by id", async () => {
    // The exact case a plain updated_at cursor would mishandle at a page boundary (Akanksha's review on #96): one
    // bulk UPDATE can give several rows the identical clock_timestamp(). Both must be applied, and the cursor must
    // not drop either of them on a later sync -- it lands after both, ordered by id.
    const rows = [
      facilityRow("2026-10-01T00:00:00.000Z", "a"),
      facilityRow("2026-10-01T00:00:00.000Z", "b"),
    ];
    const store = new MemoryStore();
    await syncConfig(new FakeTransport({ facilities: rows }), store);
    expect(store.rowsByTable.facilities).toEqual(rows);
    expect(store.cursors.facilities).toEqual({ updatedAt: "2026-10-01T00:00:00.000Z", id: "b" });
  });

  it("a row still inside the safety margin is applied but does not advance the stored cursor yet (late commits)", async () => {
    // Simulates Akanksha's other case: "a transaction that commits after the cursor has advanced can create a
    // similar problem." A row younger than CURSOR_SAFETY_MARGIN_MS is not yet trusted as the newest one that
    // could ever commit with an EARLIER timestamp still pending -- so it is stored locally (the device still sees
    // it this sync) but the cursor stays behind it, and the next sync asks for it again rather than skipping past
    // it, in case an older, slower transaction is still about to commit.
    const serverNow = Date.parse("2026-10-01T00:01:00.000Z");
    const rows = [facilityRow("2026-10-01T00:00:58.000Z", "a")]; // 2s old, inside the 5s default margin
    const store = new MemoryStore();
    const outcome = await syncConfig(
      new FakeTransport({ facilities: rows }, [], undefined, serverNow),
      store,
    );
    expect(outcome).toMatchObject({ kind: "SYNCED", tables: { facilities: 1 } });
    expect(store.rowsByTable.facilities).toEqual(rows); // applied locally regardless
    expect(store.cursors.facilities).toBeUndefined(); // but not yet trusted as a cursor boundary
    // A later sync (past the margin, per the SERVER's clock) asks again from the same (absent) cursor and
    // re-applies the same row -- harmless, since upsert is idempotent by id.
    const laterTransport = new FakeTransport(
      { facilities: rows },
      [],
      undefined,
      serverNow + CURSOR_SAFETY_MARGIN_MS + 1,
    );
    await syncConfig(laterTransport, store);
    expect(laterTransport.calls[0]!.cursor).toBeUndefined();
    expect(store.cursors.facilities).toEqual({ updatedAt: rows[0]!.updated_at, id: "a" });
  });

  it("a phone clock running ahead of the server cannot advance the cursor prematurely", async () => {
    // Akanksha's review: stableCursor must be judged against the SERVER's clock, never the caller's own -- a
    // phone whose clock is minutes ahead must not be able to make a row look "old enough" when the server (whose
    // clock actually stamped updated_at) would not yet agree. syncConfig never reads Date.now() itself; the only
    // clock it ever sees is transport.pullConfig's own serverNowMs, so there is no local clock left to run ahead.
    const serverNow = Date.parse("2026-10-01T00:01:00.000Z");
    const rows = [facilityRow("2026-10-01T00:00:58.000Z", "a")]; // 2s old by the SERVER's own clock
    const store = new MemoryStore();
    // A real device's Date.now() might read 10 minutes ahead of this (a plausible clock drift on a cheap phone),
    // but syncConfig has no way to observe that: it only ever uses what the transport reports as serverNowMs
    // (here, the honest, unskewed server time), so the row is correctly judged not-yet-stable regardless of what
    // the phone's own clock says -- there is simply no local-clock parameter left for a skewed phone to poison.
    await syncConfig(new FakeTransport({ facilities: rows }, [], undefined, serverNow), store);
    expect(store.cursors.facilities).toBeUndefined();
  });

  it("pages a table until the transport returns an empty page, applying every page", async () => {
    // Akanksha's review: a table larger than one page must not be marked fully synced after only the first page.
    const page1 = [
      facilityRow("2026-10-01T00:00:00.000Z", "a"),
      facilityRow("2026-10-01T00:00:01.000Z", "b"),
    ];
    const page2 = [facilityRow("2026-10-01T00:00:02.000Z", "c")];
    const transport = new PagingTransport("facilities", [page1, page2, []]);
    const store = new MemoryStore();
    const outcome = await syncConfig(transport, store);
    expect(outcome).toMatchObject({ kind: "SYNCED", tables: { facilities: 3 } });
    expect(store.rowsByTable.facilities).toEqual([...page1, ...page2]);
    expect(store.cursors.facilities).toEqual({ updatedAt: "2026-10-01T00:00:02.000Z", id: "c" });
    // Three calls: page1, page2, then the empty page that signals "no more".
    expect(transport.calls).toEqual([
      undefined,
      { updatedAt: "2026-10-01T00:00:01.000Z", id: "b" },
      { updatedAt: "2026-10-01T00:00:02.000Z", id: "c" },
    ]);
  });

  it("an invalid second page still keeps the first page's rows, and reports the table without advancing past page 1", async () => {
    const page1 = [facilityRow("2026-10-01T00:00:00.000Z", "a")];
    const transport = new PagingTransport("facilities", [page1, [{ not: "a facility" }]]);
    const store = new MemoryStore();
    const outcome = await syncConfig(transport, store);
    expect(outcome).toMatchObject({ kind: "INVALID_ROWS", table: "facilities" });
    expect(store.rowsByTable.facilities).toEqual(page1); // page 1 was already applied before page 2 failed
    expect(store.cursors.facilities).toBeUndefined(); // cursor never advanced into the invalid page
  });

  it("a transport that never returns an empty page fails loudly instead of looping forever", async () => {
    const transport = new PagingTransport(
      "facilities",
      Array.from({ length: 10_001 }, (_, i) => [
        facilityRow(`2026-10-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`, `r${i}`),
      ]),
    );
    const outcome = await syncConfig(transport, new MemoryStore());
    expect(outcome.kind).toBe("FAILED");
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
  it("is NOT_YET_SYNCED before any sync", async () => {
    const store = new MemoryStore();
    expect(await getConfig(store, "facilities")).toEqual({ kind: "NOT_YET_SYNCED" });
  });

  it("an initially empty table is READY (not NOT_YET_SYNCED) after its first sync finds zero rows", async () => {
    // syncConfig must call store.upsert() even for a zero-row batch (that call is the only thing that tells a
    // store "this table has been synced"), or an initially empty table could never leave NOT_YET_SYNCED -- the
    // exact bug a review on this PR found and this test pins down going forward.
    const store = new MemoryStore();
    const outcome = await syncConfig(new FakeTransport({ facilities: [] }), store);
    expect(outcome).toMatchObject({ kind: "SYNCED", tables: { facilities: 0 } });
    expect(await getConfig(store, "facilities")).toEqual({ kind: "READY", rows: [] });
    // The cursor itself is a different thing and stays unset: there is no "zero-row cursor" to advance to.
    expect(await store.getCursor("facilities")).toBeUndefined();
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

describe("isInitialSyncComplete", () => {
  // The caller-facing name for "did this syncConfig() call finish every table and open_sessions" (Akanksha's
  // review on #96, connected to PR #103): a per-table READY check is not equivalent to this, by design (each
  // table is independently resumable), so a caller deciding whether a device may start working offline must use
  // this function, never a per-table getConfig() check.
  it("is true only for a SYNCED outcome", () => {
    expect(isInitialSyncComplete({ kind: "SYNCED", tables: {}, openSessions: 0 })).toBe(true);
  });

  it("is false for INVALID_ROWS and FAILED outcomes", () => {
    expect(isInitialSyncComplete({ kind: "INVALID_ROWS", table: "facilities", issues: [] })).toBe(
      false,
    );
    expect(isInitialSyncComplete({ kind: "FAILED", error: new Error("x") })).toBe(false);
  });

  it("agrees with the real outcome of a sync that fails partway through", async () => {
    const store = new MemoryStore();
    const transport = new FakeTransport(
      { facilities: [facilityRow("2026-10-01T00:00:00.000Z")], zones: [] },
      [],
      "zones",
    );
    const outcome = await syncConfig(transport, store);
    // facilities finished (its own table is READY), but the whole sync did not.
    expect(await getConfig(store, "facilities")).toMatchObject({ kind: "READY" });
    expect(isInitialSyncComplete(outcome)).toBe(false);
  });
});
