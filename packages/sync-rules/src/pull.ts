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
 * can share an identical updated_at (0019_sync_config_cursors.sql's trigger uses clock_timestamp(), but one bulk
 * UPDATE touching several rows of the same table, an ordinary tariff rewrite touching five zones at once for
 * example, can still produce the same clock reading for more than one row depending on OS clock resolution versus
 * how fast Postgres runs the per-row trigger). A plain `updated_at > cursor` comparison can then cut a page off
 * mid-tie and permanently skip whichever of the tied rows sorted after the cut -- id breaks that tie with a value
 * that is never shared, so the pair orders total and nothing in a tie is ever skipped (Akanksha's review on #96). */
export interface ConfigCursor {
  updatedAt: string;
  id: string;
}

/** One page of `pullConfig`: the transport is free to cap how many rows it returns in a single call (a real
 * PostgREST-backed implementation would, by default; nothing in this module assumes or hardcodes that limit --
 * syncConfig keeps calling pullConfig, advancing `cursor`, until a call returns zero rows, which is the only
 * signal that unambiguously means "no more rows past this cursor" regardless of what the page size was). */
export interface ConfigPage {
  rows: unknown[];
  /** The SERVER's own clock reading (ms since epoch) as of this call -- mirroring ingest_events()'s own
   * `server_time` field in its response, the established pattern in this codebase for exactly this problem. Never
   * the caller's own clock: a phone's clock can run ahead of the server's, and stableCursor()'s margin is only
   * meaningful measured against the same clock that stamped updated_at in the first place (Akanksha's review on
   * #96). */
  serverNowMs: number;
}

/** Rows of `table` for the device's own facility (RLS -- 0010_rls.sql -- is what actually enforces that; nothing
 * here passes a facility id) whose (updated_at, id) tuple sorts strictly after `cursor`'s (or every row when cursor
 * is undefined: the first sync) -- `updated_at > cursor.updatedAt OR (updated_at = cursor.updatedAt AND id >
 * cursor.id)`, never `updated_at > cursor.updatedAt` alone. Ordered by (updated_at, id) ascending. Returning more
 * rows than `cursor` strictly requires (an overlapping re-fetch of rows already seen) is expected and harmless --
 * see syncConfig's own comment on why the cursor this module stores deliberately lags behind the newest row it
 * has actually applied -- and never needs deduplicating here: ConfigStore.upsert() is idempotent by id. */
export interface PullTransport {
  pullConfig(table: ConfigTable, cursor: ConfigCursor | undefined): Promise<ConfigPage>;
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
   * getConfig()'s NOT_YET_SYNCED/READY-empty distinction forever, since its cursor would never be set either).
   * Called once per PAGE (not once per whole table), so a table spanning several pages still has its earlier
   * pages' rows durably stored even if a later page turns out invalid. */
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

/** Whether a single `syncConfig()` call ran to full completion: every `CONFIG_TABLES` entry synced at least one
 * page (even an empty one) AND `open_sessions` was replaced. `syncConfig()` already only returns `kind: "SYNCED"`
 * once every one of those has happened -- it returns `INVALID_ROWS` or `FAILED` immediately otherwise, before
 * reaching that line -- so this is a thin, explicit name for `outcome.kind === "SYNCED"`, not new logic.
 *
 * It exists because a caller deciding "has this device finished its first sync" must use THIS, never "does
 * `getConfig()` report READY for table X" (or for a few of them): each table's own NOT_YET_SYNCED/READY state is
 * independently resumable by design (syncConfig's own comment on why a partial sync is always safe to resume --
 * that independence is the point), so checking only one or a few tables can read "ready" while the device has
 * never actually completed a first sync at all. A partially completed first sync must never be treated as fully
 * READY (Akanksha's review on #96; the gate-side wiring that decides when a device may start working offline is
 * PR #103, stacked on this one -- flagged there as OQ-78 so that PR's own "is the device ready" check is built on
 * this, not inferred per-table). */
export function isInitialSyncComplete(
  outcome: SyncOutcome,
): outcome is Extract<SyncOutcome, { kind: "SYNCED" }> {
  return outcome.kind === "SYNCED";
}

/** How long a config-table transaction is assumed to stay open at most, before its row is guaranteed visible to a
 * later reader. A clock_timestamp() value is stamped when the row's own INSERT or UPDATE statement runs, not when
 * its transaction commits, so a slow transaction (started, and so timestamped, before a faster concurrent one) can
 * still commit AFTER a pull has already advanced its cursor past that faster transaction's own, later, timestamp
 * -- the slow one's row would then sort before a cursor that has already moved past it, and `updated_at > cursor`
 * would skip it forever (Akanksha's review on #96: "a transaction that commits after the cursor has advanced can
 * create a similar problem"). The mitigation below never claims to eliminate this -- only a commit-order-based
 * cursor (a sequence bumped at commit, not at statement execution; out of scope here, a schema change to
 * 0019_sync_config_cursors.sql's trigger) truly would -- it bounds it to transactions ordinary config writes are
 * never expected to approach. */
export const CURSOR_SAFETY_MARGIN_MS = 5000;

/** More pages than any config table should ever need in one sync (at even 100 rows/page, 10,000 pages is a
 * million rows). A transport bug that never returns an empty page (an off-by-one in its own cursor comparison,
 * say) would otherwise spin this loop forever instead of failing loudly. */
export const MAX_PAGES_PER_TABLE = 10_000;

/**
 * The cursor to STORE after a sync is not simply the last row's own (updated_at, id): a row more recent than
 * `serverNowMs - CURSOR_SAFETY_MARGIN_MS` is not yet "stable" (a slightly-earlier-timestamped sibling transaction
 * might still be open and commit after this pull already ran), so the stored cursor only advances up to the last
 * row that IS old enough to trust. Every row this sync pulled is still applied locally regardless (see syncConfig)
 * -- only the boundary used to decide what to ask for NEXT time stays conservative, and a row left behind the
 * boundary is simply re-fetched (and re-applied, harmlessly: upsert is idempotent by id) on a later sync once it
 * has aged past the margin. Rows must be ordered ascending by (updated_at, id) and already validated (parsed)
 * before this is called -- an attacker- or bug-supplied batch out of order would otherwise accept a stale boundary.
 * `serverNowMs` must come from the transport's own ConfigPage.serverNowMs, never the caller's local clock.
 */
export function stableCursor(
  rows: { updated_at: string; id: string }[],
  serverNowMs: number,
  marginMs: number = CURSOR_SAFETY_MARGIN_MS,
): ConfigCursor | undefined {
  const floorMs = serverNowMs - marginMs;
  let result: ConfigCursor | undefined;
  for (const row of rows) {
    const rowMs = Date.parse(row.updated_at);
    // NaN (an unparseable updated_at) compares false against anything, including `> floorMs` -- never falling into
    // the branch below is how an invalid value would otherwise be silently treated as "old enough" and stored as
    // the next cursor (Akanksha's review on #96). schema.ts's Timestamp refinement already rejects this at parse
    // time, before a row ever reaches here; this is a second, explicit check so a bug or a future caller that
    // skips that schema can never produce the same silent failure.
    if (Number.isNaN(rowMs)) {
      throw new Error(
        `stableCursor: row ${row.id} has an unparseable updated_at: ${JSON.stringify(row.updated_at)}`,
      );
    }
    if (rowMs > floorMs) break; // ascending order: nothing after this is stable either
    result = { updatedAt: row.updated_at, id: row.id };
  }
  return result;
}

export interface SyncConfigOptions {
  marginMs?: number;
}

/** Pulls every config table (in CONFIG_TABLES order) since each one's own stored cursor, paging until a call
 * returns zero rows, then open_sessions in full. Stops at the first invalid page or thrown error without
 * advancing that table's cursor past what earlier pages of the same table already applied, and without touching
 * tables after it in the order -- a partial sync (some tables moved on, one left exactly where it was, possibly
 * mid-way through its own pages) is always safe to resume from, since each table's cursor is independent and a
 * resumed sync just continues where it stopped. */
export async function syncConfig(
  transport: PullTransport,
  store: ConfigStore,
  options: SyncConfigOptions = {},
): Promise<SyncOutcome> {
  const tables: Partial<Record<ConfigTable, number>> = {};
  try {
    for (const table of CONFIG_TABLES) {
      let cursor = await store.getCursor(table);
      const allRows: { updated_at: string; id: string }[] = [];
      let serverNowMs = 0;
      let sawAnyPage = false;
      for (let page = 0; ; page++) {
        if (page >= MAX_PAGES_PER_TABLE) {
          return {
            kind: "FAILED",
            error: new Error(
              `pullConfig(${table}) did not terminate after ${MAX_PAGES_PER_TABLE} pages`,
            ),
          };
        }
        const result = await transport.pullConfig(table, cursor);
        serverNowMs = result.serverNowMs;
        sawAnyPage = true;
        if (result.rows.length === 0) break; // the only unambiguous "no more rows" signal, whatever the page size was
        const parsed = CONFIG_PARSERS[table](result.rows);
        if (!parsed.ok) return { kind: "INVALID_ROWS", table, issues: parsed.issues };
        // upsert() runs per page, not once for the whole table: an earlier page's rows stay durably stored even
        // if a later page of the same table turns out invalid.
        await store.upsert(table, parsed.value);
        const typedRows = parsed.value as { updated_at: string; id: string }[];
        allRows.push(...typedRows);
        const last = typedRows[typedRows.length - 1];
        if (last) cursor = { updatedAt: last.updated_at, id: last.id };
      }
      // upsert() must run at least once even when every page was empty: that is what tells the store this table
      // has been synced at least once (see upsert()'s own doc) -- the per-page calls above never fire at all when
      // the very first page is already empty.
      if (allRows.length === 0 && sawAnyPage) await store.upsert(table, []);
      const stable = stableCursor(allRows, serverNowMs, options.marginMs);
      if (stable) await store.setCursor(table, stable);
      tables[table] = allRows.length;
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
