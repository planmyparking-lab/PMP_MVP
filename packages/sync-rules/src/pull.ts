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

/** A cursor position: the last row's own (updated_at, id), compared as a tuple -- never updated_at alone. Two rows
 * can share an identical updated_at (0018_sync_config_cursors.sql's trigger uses clock_timestamp(), but one bulk
 * UPDATE touching several rows of the same table, an ordinary tariff rewrite touching five zones at once for
 * example, can still produce the same clock reading for more than one row depending on OS clock resolution versus
 * how fast Postgres runs the per-row trigger). A plain `updated_at > cursor` comparison can then cut a page off
 * mid-tie and permanently skip whichever of the tied rows sorted after the cut -- id breaks that tie with a value
 * that is never shared, so the pair orders total and nothing in a tie is ever skipped (Akanksha's review on #96). */
export interface ConfigCursor {
  updatedAt: string;
  id: string;
}

/** Rows of `table` for the device's own facility (RLS -- 0010_rls.sql -- is what actually enforces that; nothing
 * here passes a facility id) whose (updated_at, id) tuple sorts strictly after `cursor`'s (or every row when cursor
 * is undefined: the first sync) -- `updated_at > cursor.updatedAt OR (updated_at = cursor.updatedAt AND id >
 * cursor.id)`, never `updated_at > cursor.updatedAt` alone. Ordered by (updated_at, id) ascending. Returning more
 * rows than `cursor` strictly requires (an overlapping re-fetch of rows already seen) is expected and harmless --
 * see syncConfig's own comment on why the cursor this module stores deliberately lags behind the newest row it
 * has actually applied -- and never needs deduplicating here: ConfigStore.upsert() is idempotent by id. */
export interface PullTransport {
  pullConfig(table: ConfigTable, cursor: ConfigCursor | undefined): Promise<unknown[]>;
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
  getCursor(table: ConfigTable): Promise<ConfigCursor | undefined>;
  setCursor(table: ConfigTable, cursor: ConfigCursor): Promise<void>;
}

export type SyncOutcome =
  | { kind: "SYNCED"; tables: Partial<Record<ConfigTable, number>>; openSessions: number }
  | { kind: "INVALID_ROWS"; table: ConfigTable | "open_sessions"; issues: unknown }
  | { kind: "FAILED"; error: unknown };

/** How long a config-table transaction is assumed to stay open at most, before its row is guaranteed visible to a
 * later reader. A clock_timestamp() value is stamped when the row's own UPDATE statement runs, not when its
 * transaction commits, so a slow transaction (started, and so timestamped, before a faster concurrent one) can
 * still commit AFTER a pull has already advanced its cursor past that faster transaction's own, later, timestamp
 * -- the slow one's row would then sort before a cursor that has already moved past it, and `updated_at > cursor`
 * would skip it forever (Akanksha's review on #96: "a transaction that commits after the cursor has advanced can
 * create a similar problem"). The mitigation below never claims to eliminate this -- only a commit-order-based
 * cursor (a sequence bumped at commit, not at statement execution; out of scope here, a schema change to
 * 0018_sync_config_cursors.sql's trigger) truly would -- it bounds it to transactions ordinary config writes are
 * never expected to approach. */
export const CURSOR_SAFETY_MARGIN_MS = 5000;

/**
 * The cursor to STORE after a batch is not simply the last row's own (updated_at, id): a row more recent than
 * `nowMs - CURSOR_SAFETY_MARGIN_MS` is not yet "stable" (a slightly-earlier-timestamped sibling transaction might
 * still be open and commit after this pull already ran), so the stored cursor only advances up to the last row
 * that IS old enough to trust. Every row this sync pulled is still applied locally regardless (see syncConfig) --
 * only the boundary used to decide what to ask for NEXT time stays conservative, and a row left behind the
 * boundary is simply re-fetched (and re-applied, harmlessly: upsert is idempotent by id) on a later sync once it
 * has aged past the margin. Rows must be ordered ascending by (updated_at, id) and already validated (parsed)
 * before this is called -- an attacker- or bug-supplied batch out of order would otherwise accept a stale boundary.
 */
export function stableCursor(
  rows: { updated_at: string; id: string }[],
  nowMs: number,
  marginMs: number = CURSOR_SAFETY_MARGIN_MS,
): ConfigCursor | undefined {
  const floorMs = nowMs - marginMs;
  let result: ConfigCursor | undefined;
  for (const row of rows) {
    if (Date.parse(row.updated_at) > floorMs) break; // ascending order: nothing after this is stable either
    result = { updatedAt: row.updated_at, id: row.id };
  }
  return result;
}

export interface SyncConfigOptions {
  /** Injected so a test can control which rows count as "stable" without a real clock; a real sync just takes the
   * default. */
  now?: () => number;
  marginMs?: number;
}

/** Pulls every config table (in CONFIG_TABLES order) since each one's own stored cursor, then open_sessions in
 * full. Stops at the first invalid batch or thrown error without advancing that table's cursor or touching tables
 * after it in the order -- a partial sync (some tables moved on, one left exactly where it was) is always safe to
 * resume from, since each table's cursor is independent and a resumed sync just continues where it stopped. */
export async function syncConfig(
  transport: PullTransport,
  store: ConfigStore,
  options: SyncConfigOptions = {},
): Promise<SyncOutcome> {
  const now = options.now ?? Date.now;
  const tables: Partial<Record<ConfigTable, number>> = {};
  try {
    for (const table of CONFIG_TABLES) {
      const cursor = await store.getCursor(table);
      const raw = await transport.pullConfig(table, cursor);
      const parsed = CONFIG_PARSERS[table](raw);
      if (!parsed.ok) return { kind: "INVALID_ROWS", table, issues: parsed.issues };
      // upsert() always runs, even for zero rows: that is what tells the store this table has been synced at
      // least once (see upsert()'s own doc). Every pulled row is applied locally regardless of how far the
      // STORED cursor is allowed to advance (stableCursor() below is deliberately conservative about that, not
      // about what reaches the device).
      await store.upsert(table, parsed.value);
      const stable = stableCursor(parsed.value as { updated_at: string; id: string }[], now());
      if (stable) await store.setCursor(table, stable);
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
