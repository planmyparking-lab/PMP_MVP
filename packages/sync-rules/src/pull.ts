// Download sync (SYNC-03), the hand-rolled outbox side chosen in docs/decisions/0001-sync-stack.md. Storage-agnostic
// like outbox.ts: this module holds the cursor and validation rules, a ConfigStore persists what comes back, and a
// PullTransport does the actual fetch (Supabase PostgREST in the gate app, a test double here).
import {
  CONFIG_PARSERS,
  CONFIG_TABLES,
  parseOpenSessions,
  type ConfigTable,
  type OpenSessionConfigRow,
} from "./schema";

/** Rows of `table` for the device's own facility (RLS -- 0010_rls.sql -- is what actually enforces that; nothing
 * here passes a facility id) with updated_at strictly after `cursor`, or every row when cursor is undefined (first
 * sync). Ordered by updated_at ascending. */
export interface PullTransport {
  pullConfig(table: ConfigTable, cursor: string | undefined): Promise<unknown[]>;
  /** The full, current open_sessions set for the device's own facility. No cursor: see schema.ts's OpenSessionConfigRow
   * comment for why this table cannot be cursored. */
  pullOpenSessions(): Promise<unknown[]>;
}

export interface ConfigStore {
  /** Insert-or-update every row by id; a pull never deletes a local row (SYNC-03's own rule: deactivation flags,
   * not hard deletes), so this is the only local write this module ever asks for on a config table. Called on
   * EVERY sync, including one that pulled zero rows for this table (an empty array does nothing to the rows
   * themselves) -- a store that never hears from upsert() at all for a table has no way to tell "never synced"
   * apart from "synced, happens to be empty" (an initially empty table would otherwise fail
   * getConfig()'s NOT_YET_SYNCED/READY-empty distinction forever, since its cursor would never be set either). */
  upsert(table: ConfigTable, rows: unknown[]): Promise<void>;
  /** Full replace, used only for open_sessions, which has no cursor and is always pulled whole. */
  replaceOpenSessions(rows: OpenSessionConfigRow[]): Promise<void>;
  getCursor(table: ConfigTable): Promise<string | undefined>;
  setCursor(table: ConfigTable, cursor: string): Promise<void>;
}

export type SyncOutcome =
  | { kind: "SYNCED"; tables: Partial<Record<ConfigTable, number>>; openSessions: number }
  | { kind: "INVALID_ROWS"; table: ConfigTable | "open_sessions"; issues: unknown }
  | { kind: "FAILED"; error: unknown };

/** The cursor to store after a batch: the last row's own updated_at, since the transport is contracted to return
 * rows in updated_at order -- the last row's value is already the maximum one, so there is no need to scan the
 * batch again to find it. Rows must still be validated (parse) before this is called: an attacker- or bug-supplied
 * batch out of order would otherwise move the cursor past rows this device never actually stored. */
function nextCursor(rows: { updated_at: string }[]): string | undefined {
  return rows.length > 0 ? rows[rows.length - 1]!.updated_at : undefined;
}

/** Pulls every config table (in CONFIG_TABLES order) since each one's own stored cursor, then open_sessions in
 * full. Stops at the first invalid batch or thrown error without advancing that table's cursor or touching tables
 * after it in the order -- a partial sync (some tables moved on, one left exactly where it was) is always safe to
 * resume from, since each table's cursor is independent and a resumed sync just continues where it stopped. */
export async function syncConfig(
  transport: PullTransport,
  store: ConfigStore,
): Promise<SyncOutcome> {
  const tables: Partial<Record<ConfigTable, number>> = {};
  try {
    for (const table of CONFIG_TABLES) {
      const cursor = await store.getCursor(table);
      const raw = await transport.pullConfig(table, cursor);
      const parsed = CONFIG_PARSERS[table](raw);
      if (!parsed.ok) return { kind: "INVALID_ROWS", table, issues: parsed.issues };
      // upsert() always runs, even for zero rows: that is what tells the store this table has been synced at
      // least once (see upsert()'s own doc). The cursor itself only advances when there is a new row to advance
      // it to -- there is no such thing as a "zero-row cursor", and re-setting it to the same value on every
      // empty sync would be pointless work, never a correctness issue either way.
      await store.upsert(table, parsed.value);
      if (parsed.value.length > 0) {
        await store.setCursor(table, nextCursor(parsed.value as { updated_at: string }[])!);
      }
      tables[table] = parsed.value.length;
    }

    const rawSessions = await transport.pullOpenSessions();
    const parsedSessions = parseOpenSessions(rawSessions);
    if (!parsedSessions.ok) {
      return { kind: "INVALID_ROWS", table: "open_sessions", issues: parsedSessions.issues };
    }
    await store.replaceOpenSessions(parsedSessions.value);

    return { kind: "SYNCED", tables, openSessions: parsedSessions.value.length };
  } catch (error) {
    return { kind: "FAILED", error };
  }
}

/** getConfig(facilityId)'s read side (the spec names it per-facility; a device only ever has one facility's worth
 * of config stored locally, which `reader` is already scoped to). A table syncConfig has never successfully synced
 * returns NOT_YET_SYNCED, never an empty READY list standing in for "nothing exists" -- SYNC-03 contract rule 7. */
export type ConfigResult<T> = { kind: "READY"; rows: T[] } | { kind: "NOT_YET_SYNCED" };

export interface ConfigReader {
  /** undefined only when this table has never been synced (store.setCursor was never called for it); an empty
   * array is a real, distinct answer ("synced, nothing there"). */
  rows(table: ConfigTable): Promise<unknown[] | undefined>;
}

export async function getConfig<T>(
  reader: ConfigReader,
  table: ConfigTable,
): Promise<ConfigResult<T>> {
  const rows = await reader.rows(table);
  if (rows === undefined) return { kind: "NOT_YET_SYNCED" };
  return { kind: "READY", rows: rows as T[] };
}
