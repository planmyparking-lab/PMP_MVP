import type {
  ConfigCursor,
  ConfigReader,
  ConfigStore,
  ConfigTable,
  OpenSessionConfigRow,
} from "@pmp/sync-rules";

import type { GateSqliteDb } from "./gateSqliteDb";

/**
 * Gate-owned SQLite store for the download-sync config mirror (SYNC-03, `docs/decisions/0001-
 * sync-stack.md`): the `ConfigStore` that `syncConfig()` writes into and the `ConfigReader` that
 * `getConfig()` reads from, both defined by `@pmp/sync-rules` (Afzal's package, not changed here).
 * It is the Gate half that package leaves open ("the gate app's real ConfigStore (local SQLite)").
 *
 * READY MEANS A FINISHED FIRST SYNC (OQ-78). Pages are applied one at a time, so after an
 * interrupted first sync some tables hold rows and some do not. `syncConfig()` makes each table
 * independently resumable on purpose, so per-table state must never be read as "the device is
 * ready". This store therefore keeps ONE persisted flag, written by `markInitialSyncComplete()`
 * only after a `syncConfig()` call returned `SYNCED` (see `syncGateConfig`), and `rows()` and
 * `openSessions()` answer `undefined` ("not yet synced") until it is set. The flag is never
 * revoked by a later failed sync: the config already on the phone stays valid and usable.
 *
 * What it keeps, in plain portable SQLite so the same SQL runs on `expo-sqlite` and on the
 * `node:sqlite` helper the tests use:
 * - `gate_config_rows`: one row per (table, id) holding the validated row as JSON. A pull never
 *   deletes a row (SYNC-03: deactivation flags, not hard deletes), so the only write is an upsert
 *   by id.
 * - `gate_config_state`: one row per mirrored table, created by the FIRST `upsert()` or
 *   `setCursor()` even when the pull returned zero rows. That row is what separates "never synced"
 *   (`rows()` answers `undefined`) from "synced, and the table is empty" (`rows()` answers `[]`).
 *   It also holds the (updated_at, id) cursor.
 * - `gate_open_sessions`: the full open-sessions set, replaced as a whole (it has no cursor).
 * - `gate_config_meta`: the first-sync flag and the facility this mirror belongs to.
 *
 * Rows are validated by `@pmp/sync-rules` before they get here; this store only checks that a row
 * is an object with a string `id`, and refuses a stored body that no longer parses (fail closed,
 * never a half-read config).
 *
 * PIN data (OQ-80): the `staff` mirror holds each ACTIVE guard's `pin_hash` and `pin_salt` (IC-06,
 * OQ-74), so the app can verify a PIN offline. They are salted PBKDF2 hashes, never a PIN, but they
 * sit in the app's SQLite file, which this store does not encrypt. A deactivated guard needs
 * neither, so the hash and salt of an inactive row are blanked before it is written; the
 * `active: false` flag is kept, and `verifyPin` refuses an inactive guard before it reads them.
 *
 * Re-enrolment: a phone enrolled for another facility must not keep the previous one's config or
 * guards. `bindToFacility()` clears the whole mirror when the facility changes.
 */

const META_INITIAL_SYNC = "initial_sync_complete_at";
const META_FACILITY = "facility_id";

const OPEN_SESSIONS_STATE_KEY = "open_sessions";

const CREATE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS gate_config_rows (
     tbl TEXT NOT NULL,
     id TEXT NOT NULL,
     body TEXT NOT NULL,
     PRIMARY KEY (tbl, id)
   )`,
  `CREATE TABLE IF NOT EXISTS gate_config_state (
     tbl TEXT PRIMARY KEY,
     cursor_updated_at TEXT,
     cursor_id TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS gate_open_sessions (
     session_id TEXT PRIMARY KEY,
     body TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS gate_config_meta (
     k TEXT PRIMARY KEY,
     v TEXT NOT NULL
   )`,
] as const;

export class ConfigStoreError extends Error {
  constructor(readonly detail: string) {
    super(`config store: ${detail}`);
  }
}

function rowId(row: unknown): string {
  if (typeof row !== "object" || row === null) throw new ConfigStoreError("row is not an object");
  const id = (row as { id?: unknown }).id;
  if (typeof id !== "string" || id.length === 0) throw new ConfigStoreError("row has no string id");
  return id;
}

/** An inactive guard keeps its row (deactivation is a flag, never a delete) but not its hash. */
function scrubForStorage(table: ConfigTable, row: unknown): unknown {
  if (table !== "staff" || typeof row !== "object" || row === null) return row;
  const staff = row as { active?: unknown };
  if (staff.active !== false) return row;
  return { ...(row as Record<string, unknown>), pin_hash: "", pin_salt: "" };
}

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new ConfigStoreError("a stored row is not valid JSON");
  }
}

export class SqliteConfigStore implements ConfigStore, ConfigReader {
  constructor(private readonly db: GateSqliteDb) {}

  /** Idempotent; safe on every app start (CREATE TABLE IF NOT EXISTS never touches existing rows). */
  async init(): Promise<void> {
    for (const statement of CREATE_STATEMENTS) await this.db.execAsync(statement);
  }

  private async markSynced(table: string): Promise<void> {
    await this.db.runAsync(
      "INSERT INTO gate_config_state (tbl) VALUES (?) ON CONFLICT(tbl) DO NOTHING",
      [table],
    );
  }

  /** Insert-or-update every row by id, in one transaction, and mark the table synced even when
   * `rows` is empty. A failure part way leaves neither a partial page nor a synced marker. */
  async upsert(table: ConfigTable, rows: unknown[]): Promise<void> {
    const prepared = rows.map((row) => ({
      id: rowId(row),
      body: JSON.stringify(scrubForStorage(table, row)),
    }));
    await this.db.withTransactionAsync(async () => {
      for (const { id, body } of prepared) {
        await this.db.runAsync(
          `INSERT INTO gate_config_rows (tbl, id, body) VALUES (?, ?, ?)
           ON CONFLICT(tbl, id) DO UPDATE SET body = excluded.body`,
          [table, id, body],
        );
      }
      await this.markSynced(table);
    });
  }

  async replaceOpenSessions(rows: OpenSessionConfigRow[]): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync("DELETE FROM gate_open_sessions", []);
      for (const row of rows) {
        await this.db.runAsync("INSERT INTO gate_open_sessions (session_id, body) VALUES (?, ?)", [
          row.session_id,
          JSON.stringify(row),
        ]);
      }
      await this.markSynced(OPEN_SESSIONS_STATE_KEY);
    });
  }

  async getCursor(table: ConfigTable): Promise<ConfigCursor | undefined> {
    const found = await this.db.getAllAsync<{
      cursor_updated_at: string | null;
      cursor_id: string | null;
    }>("SELECT cursor_updated_at, cursor_id FROM gate_config_state WHERE tbl = ?", [table]);
    const row = found[0];
    if (row === undefined || row.cursor_updated_at === null || row.cursor_id === null) {
      return undefined;
    }
    return { updatedAt: row.cursor_updated_at, id: row.cursor_id };
  }

  async setCursor(table: ConfigTable, cursor: ConfigCursor): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO gate_config_state (tbl, cursor_updated_at, cursor_id) VALUES (?, ?, ?)
       ON CONFLICT(tbl) DO UPDATE SET
         cursor_updated_at = excluded.cursor_updated_at, cursor_id = excluded.cursor_id`,
      [table, cursor.updatedAt, cursor.id],
    );
  }

  private async isSynced(table: string): Promise<boolean> {
    const found = await this.db.getAllAsync<{ tbl: string }>(
      "SELECT tbl FROM gate_config_state WHERE tbl = ?",
      [table],
    );
    return found.length > 0;
  }

  /** `ConfigReader`: the mirrored rows of `table`, ordered by id. `undefined` means "not yet
   * synced": the first sync has not finished, or this table was never applied. An empty array is
   * the distinct "synced, nothing there". */
  async rows(table: ConfigTable): Promise<unknown[] | undefined> {
    if (!(await this.isInitialSyncComplete())) return undefined;
    if (!(await this.isSynced(table))) return undefined;
    const found = await this.db.getAllAsync<{ body: string }>(
      "SELECT body FROM gate_config_rows WHERE tbl = ? ORDER BY id",
      [table],
    );
    return found.map((row) => parseBody(row.body));
  }

  /** The full open-sessions set, or `undefined` until the first sync has finished. */
  async openSessions(): Promise<OpenSessionConfigRow[] | undefined> {
    if (!(await this.isInitialSyncComplete())) return undefined;
    if (!(await this.isSynced(OPEN_SESSIONS_STATE_KEY))) return undefined;
    const found = await this.db.getAllAsync<{ body: string }>(
      "SELECT body FROM gate_open_sessions ORDER BY session_id",
      [],
    );
    return found.map((row) => parseBody(row.body) as OpenSessionConfigRow);
  }

  private async getMeta(key: string): Promise<string | undefined> {
    const found = await this.db.getAllAsync<{ v: string }>(
      "SELECT v FROM gate_config_meta WHERE k = ?",
      [key],
    );
    return found[0]?.v;
  }

  private async setMeta(key: string, value: string): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO gate_config_meta (k, v) VALUES (?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      [key, value],
    );
  }

  /** Whether a full first sync has been recorded (OQ-78). */
  async isInitialSyncComplete(): Promise<boolean> {
    return (await this.getMeta(META_INITIAL_SYNC)) !== undefined;
  }

  /** Record that a `syncConfig()` call returned `SYNCED`. Call it from nowhere else: per-table
   * state is not a readiness signal (see the header). Keeps the first completion time. */
  async markInitialSyncComplete(atIso: string): Promise<void> {
    await this.db.runAsync(
      "INSERT INTO gate_config_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO NOTHING",
      [META_INITIAL_SYNC, atIso],
    );
  }

  /** Forget everything mirrored: rows, cursors, open sessions and the first-sync flag. One
   * transaction, so a failure leaves the old mirror intact rather than a half-cleared one. */
  async clear(): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync("DELETE FROM gate_config_rows", []);
      await this.db.runAsync("DELETE FROM gate_config_state", []);
      await this.db.runAsync("DELETE FROM gate_open_sessions", []);
      await this.db.runAsync("DELETE FROM gate_config_meta", []);
    });
  }

  /**
   * Tie this mirror to one facility. A first call just records it (`BOUND`); the same facility
   * changes nothing (`SAME`); a different one wipes the previous facility's config and guards
   * first (`CLEARED`), so a re-enrolled phone never keeps another site's data or PIN hashes.
   */
  async bindToFacility(facilityId: string): Promise<"BOUND" | "SAME" | "CLEARED"> {
    if (facilityId.length === 0) throw new ConfigStoreError("facility id is empty");
    const current = await this.getMeta(META_FACILITY);
    if (current === facilityId) return "SAME";
    if (current === undefined) {
      await this.setMeta(META_FACILITY, facilityId);
      return "BOUND";
    }
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync("DELETE FROM gate_config_rows", []);
      await this.db.runAsync("DELETE FROM gate_config_state", []);
      await this.db.runAsync("DELETE FROM gate_open_sessions", []);
      await this.db.runAsync("DELETE FROM gate_config_meta", []);
      await this.db.runAsync("INSERT INTO gate_config_meta (k, v) VALUES (?, ?)", [
        META_FACILITY,
        facilityId,
      ]);
    });
    return "CLEARED";
  }
}
