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
 *
 * Rows are validated by `@pmp/sync-rules` before they get here; this store only checks that a row
 * is an object with a string `id`, and refuses a stored body that no longer parses (fail closed,
 * never a half-read config).
 *
 * Note for review: the `staff` mirror holds each guard's `pin_hash` and `pin_salt` (IC-06, OQ-74),
 * so the app can verify a PIN offline. They are salted PBKDF2 hashes, never a PIN, but they sit in
 * the app's SQLite file, which is not encrypted by this store.
 */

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
    const prepared = rows.map((row) => ({ id: rowId(row), body: JSON.stringify(row) }));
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

  /** `ConfigReader`: the mirrored rows of `table`, ordered by id, or `undefined` when the table has
   * never been synced (an empty array is the distinct "synced, nothing there"). */
  async rows(table: ConfigTable): Promise<unknown[] | undefined> {
    if (!(await this.isSynced(table))) return undefined;
    const found = await this.db.getAllAsync<{ body: string }>(
      "SELECT body FROM gate_config_rows WHERE tbl = ? ORDER BY id",
      [table],
    );
    return found.map((row) => parseBody(row.body));
  }

  /** The full open-sessions set, or `undefined` when it has never been pulled. */
  async openSessions(): Promise<OpenSessionConfigRow[] | undefined> {
    if (!(await this.isSynced(OPEN_SESSIONS_STATE_KEY))) return undefined;
    const found = await this.db.getAllAsync<{ body: string }>(
      "SELECT body FROM gate_open_sessions ORDER BY session_id",
      [],
    );
    return found.map((row) => parseBody(row.body) as OpenSessionConfigRow);
  }
}
