import type { ConfigCursor, ConfigPage, ConfigTable, PullTransport } from "@pmp/sync-rules";

/**
 * Gate-owned `PullTransport` for download sync (SYNC-03): reads the config tables and the open
 * sessions of the device's own facility through Supabase PostgREST. `@pmp/sync-rules` defines the
 * port and the cursor rules (Afzal's package, not changed here); this is the Gate half it leaves
 * open ("the gate app's real PullTransport (Supabase PostgREST)").
 *
 * Which facility is never passed: row-level security (`0010_rls.sql`) scopes every read to the
 * enrolled device's facility. Like `supabaseIngestTransport.ts`, this takes an ALREADY
 * authenticated client and makes plain reads; it creates no session. A phone has no session until
 * `enroll_device` exists (CLD-03, `ops/known-limitations.md` L9), so none of this has run against
 * a real Supabase project.
 *
 * What it relies on, stated because none of it could be tested against a real server:
 * - the staff mirror is the view `staff_for_device`, never the base `staff` table (IC-06);
 * - the cursor filter `updated_at > c OR (updated_at = c AND id > id0)` with rows ordered by
 *   `(updated_at, id)` is exactly what `PullTransport.pullConfig` documents, and PostgREST's `or`
 *   with a nested `and` expresses it;
 * - the server clock `ConfigPage.serverNowMs` needs comes from the HTTP `Date` header of the reply
 *   (PostgREST has no server-time call), read by `createServerClock`. It has one-second
 *   resolution, which the 5-second safety margin of `stableCursor` absorbs. A reply without a
 *   usable `Date` makes the pull FAIL rather than fall back to the phone's own clock, which can be
 *   wrong (the reason that field exists).
 */

/** Rows per request. Under PostgREST's default 1000-row cap, so a page is never silently cut. */
export const PULL_PAGE_SIZE = 500;
const MAX_OPEN_SESSION_PAGES = 1000;

/** The narrow slice of `@supabase/postgrest-js` this transport calls. A real `SupabaseClient`
 * satisfies it (cast at the wiring site); tests pass a fake with no network. */
export interface PostgrestSelectBuilder extends PromiseLike<{
  data: unknown[] | null;
  error: { code?: string; message?: string } | null;
  status?: number;
}> {
  or(filters: string): PostgrestSelectBuilder;
  order(column: string, options: { ascending: boolean }): PostgrestSelectBuilder;
  limit(count: number): PostgrestSelectBuilder;
  range(from: number, to: number): PostgrestSelectBuilder;
}

export interface PostgrestSelectClient {
  from(relation: string): { select(columns: string): PostgrestSelectBuilder };
}

/** Where the last server clock reading came from (see `createServerClock`). */
export interface ServerClock {
  /** Milliseconds since the epoch of the server's clock at its latest reply, or `null` when no
   * reply has carried a usable `Date` header. */
  lastServerNowMs(): number | null;
}

/** Wraps a `fetch` so every reply's `Date` header is remembered. Hand `.fetch` to
 * `createClient(url, key, { global: { fetch } })` and pass the same object as the `ServerClock`. */
export function createServerClock(baseFetch: typeof fetch): ServerClock & { fetch: typeof fetch } {
  let last: number | null = null;
  const wrapped = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const response = await baseFetch(input, init);
    const header = response.headers.get("date");
    const parsed = header === null ? Number.NaN : Date.parse(header);
    if (!Number.isNaN(parsed)) last = parsed;
    return response;
  }) as typeof fetch;
  return { fetch: wrapped, lastServerNowMs: () => last };
}

/** A pull failed. Carries only the SQLSTATE or HTTP status, never a server message (it can quote
 * a filter or a value). `auth` is true for a refusal by the database's auth layer. */
export class PullTransportError extends Error {
  constructor(
    readonly reason: "SERVER" | "NO_SERVER_CLOCK" | "BAD_CURSOR" | "TOO_MANY_PAGES",
    readonly code: string | number | null,
    readonly auth: boolean,
  ) {
    super(`pull failed (${reason}${code === null ? "" : ` ${String(code)}`})`);
  }
}

/** The mirrored relation behind each config table: the staff mirror is the device view. */
function relationFor(table: ConfigTable): string {
  return table === "staff" ? "staff_for_device" : table;
}

const AUTH_CODES = new Set(["28000", "42501", "PGRST301", "PGRST302", "PGRST303"]);
const TIMESTAMP_SHAPE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function failure(error: { code?: string }, status: number | undefined): PullTransportError {
  const auth =
    status === 401 || status === 403 || (error.code !== undefined && AUTH_CODES.has(error.code));
  return new PullTransportError("SERVER", error.code ?? status ?? null, auth);
}

export class SupabasePullTransport implements PullTransport {
  constructor(
    private readonly client: PostgrestSelectClient,
    private readonly clock: ServerClock,
  ) {}

  async pullConfig(table: ConfigTable, cursor: ConfigCursor | undefined): Promise<ConfigPage> {
    // The cursor values come from this device's own store, but a filter is built from them, so
    // they are checked to be plain timestamps and ids (before any query exists) instead of trusted.
    if (
      cursor !== undefined &&
      (!TIMESTAMP_SHAPE.test(cursor.updatedAt) || !UUID_SHAPE.test(cursor.id))
    ) {
      throw new PullTransportError("BAD_CURSOR", null, false);
    }
    let query = this.client.from(relationFor(table)).select("*");
    if (cursor !== undefined) {
      query = query.or(
        `updated_at.gt.${cursor.updatedAt},and(updated_at.eq.${cursor.updatedAt},id.gt.${cursor.id})`,
      );
    }
    const { data, error, status } = await query
      .order("updated_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(PULL_PAGE_SIZE);
    if (error) throw failure(error, status);

    const serverNowMs = this.clock.lastServerNowMs();
    if (serverNowMs === null) throw new PullTransportError("NO_SERVER_CLOCK", null, false);
    return { rows: data ?? [], serverNowMs };
  }

  /** Every open session of the facility. There is no cursor for this table (a row is inserted on
   * ENTRY and deleted on EXIT), so it is read in id order, page by page, until a short page. Rows
   * that change between two pages can be missed or repeated; the caller replaces the whole local
   * set on every pull, so the next pull corrects it. */
  async pullOpenSessions(): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 0; page < MAX_OPEN_SESSION_PAGES; page += 1) {
      const from = page * PULL_PAGE_SIZE;
      const { data, error, status } = await this.client
        .from("open_sessions")
        .select("*")
        .order("session_id", { ascending: true })
        .range(from, from + PULL_PAGE_SIZE - 1);
      if (error) throw failure(error, status);
      const rows = data ?? [];
      all.push(...rows);
      if (rows.length < PULL_PAGE_SIZE) return all;
    }
    throw new PullTransportError("TOO_MANY_PAGES", null, false);
  }
}
