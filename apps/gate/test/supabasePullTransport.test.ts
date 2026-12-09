import { describe, expect, it } from "vitest";

import {
  PULL_PAGE_SIZE,
  PullTransportError,
  SupabasePullTransport,
  createServerClock,
  type PostgrestSelectBuilder,
  type PostgrestSelectClient,
  type ServerClock,
} from "../src/data/supabasePullTransport";

/**
 * The PostgREST `PullTransport`. No network: a fake client records the query it is asked to run,
 * so the tests check the exact relation, filter, ordering and page size the server would see.
 * Whether a real PostgREST accepts that filter is NOT covered here (no database exists to ask).
 */

type Result = {
  data: unknown[] | null;
  error: { code?: string; message?: string } | null;
  status?: number;
};

class FakeBuilder implements PostgrestSelectBuilder {
  readonly calls: string[] = [];
  constructor(
    private readonly result: Result,
    readonly relation: string,
  ) {}
  or(filters: string) {
    this.calls.push(`or:${filters}`);
    return this;
  }
  order(column: string, options: { ascending: boolean }) {
    this.calls.push(`order:${column}:${options.ascending ? "asc" : "desc"}`);
    return this;
  }
  limit(count: number) {
    this.calls.push(`limit:${count}`);
    return this;
  }
  range(from: number, to: number) {
    this.calls.push(`range:${from}-${to}`);
    return this;
  }
  then<A, B>(
    onfulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return Promise.resolve(this.result).then(onfulfilled, onrejected);
  }
}

function fakeClient(results: Result[]) {
  const builders: FakeBuilder[] = [];
  let next = 0;
  const client: PostgrestSelectClient = {
    from(relation) {
      return {
        select(columns) {
          expect(columns).toBe("*");
          const builder = new FakeBuilder(
            results[Math.min(next, results.length - 1)] ?? { data: [], error: null },
            relation,
          );
          next += 1;
          builders.push(builder);
          return builder;
        },
      };
    },
  };
  return { client, builders };
}

const clock = (ms: number | null): ServerClock => ({ lastServerNowMs: () => ms });
const SERVER_NOW = Date.parse("2026-12-01T12:00:00Z");
const CURSOR = {
  updatedAt: "2026-12-01T05:00:00.123456+00:00",
  id: "0190a000-0000-7000-8000-0000000000a1",
};

describe("pullConfig", () => {
  it("reads a config table ordered by (updated_at, id) with a fixed page size, no filter on the first pull", async () => {
    const { client, builders } = fakeClient([{ data: [{ id: "z1" }], error: null }]);
    const page = await new SupabasePullTransport(client, clock(SERVER_NOW)).pullConfig(
      "zones",
      undefined,
    );
    expect(page).toEqual({ rows: [{ id: "z1" }], serverNowMs: SERVER_NOW });
    expect(builders[0]?.relation).toBe("zones");
    expect(builders[0]?.calls).toEqual([
      "order:updated_at:asc",
      "order:id:asc",
      `limit:${PULL_PAGE_SIZE}`,
    ]);
  });

  it("reads the staff mirror from the device view, never the base staff table", async () => {
    const { client, builders } = fakeClient([{ data: [], error: null }]);
    await new SupabasePullTransport(client, clock(SERVER_NOW)).pullConfig("staff", undefined);
    expect(builders[0]?.relation).toBe("staff_for_device");
  });

  it("asks for rows strictly after the cursor tuple, so rows that tie on updated_at are not skipped", async () => {
    const { client, builders } = fakeClient([{ data: [], error: null }]);
    await new SupabasePullTransport(client, clock(SERVER_NOW)).pullConfig("tariffs", CURSOR);
    expect(builders[0]?.calls[0]).toBe(
      `or:updated_at.gt.${CURSOR.updatedAt},and(updated_at.eq.${CURSOR.updatedAt},id.gt.${CURSOR.id})`,
    );
  });

  it("refuses a cursor that is not a plain timestamp and id, before any request is made", async () => {
    const { client, builders } = fakeClient([{ data: [], error: null }]);
    const transport = new SupabasePullTransport(client, clock(SERVER_NOW));
    for (const bad of [
      { ...CURSOR, updatedAt: "2026-12-01),id.gt.0" },
      { ...CURSOR, id: "not-a-uuid" },
      { updatedAt: "", id: "" },
    ]) {
      await expect(transport.pullConfig("zones", bad)).rejects.toMatchObject({
        reason: "BAD_CURSOR",
      });
    }
    expect(builders).toHaveLength(0);
  });

  it("fails rather than use the phone's clock when no server time was seen", async () => {
    const { client } = fakeClient([{ data: [], error: null }]);
    await expect(
      new SupabasePullTransport(client, clock(null)).pullConfig("zones", undefined),
    ).rejects.toMatchObject({ reason: "NO_SERVER_CLOCK" });
  });

  it("reports a server error by code only, never its message, and flags an auth refusal", async () => {
    for (const [result, auth] of [
      [{ data: null, error: { code: "42501", message: "secret filter text" } }, true],
      [{ data: null, error: { message: "boom with user 123" }, status: 401 }, true],
      [{ data: null, error: { code: "PGRST301", message: "JWT expired" } }, true],
      [{ data: null, error: { code: "57014", message: "timeout" } }, false],
    ] as const) {
      const { client } = fakeClient([result]);
      const error = await new SupabasePullTransport(client, clock(SERVER_NOW))
        .pullConfig("zones", undefined)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PullTransportError);
      expect((error as PullTransportError).auth).toBe(auth);
      expect((error as Error).message).not.toMatch(/secret|boom|expired|timeout/);
    }
  });

  it("treats a null data field with no error as an empty page", async () => {
    const { client } = fakeClient([{ data: null, error: null }]);
    const page = await new SupabasePullTransport(client, clock(SERVER_NOW)).pullConfig(
      "passes",
      undefined,
    );
    expect(page.rows).toEqual([]);
  });
});

describe("pullOpenSessions", () => {
  it("reads in id order, page by page, and stops at the first short page", async () => {
    const full = Array.from({ length: PULL_PAGE_SIZE }, (_, i) => ({ session_id: `s${i}` }));
    const { client, builders } = fakeClient([
      { data: full, error: null },
      { data: [{ session_id: "last" }], error: null },
    ]);
    const rows = await new SupabasePullTransport(client, clock(SERVER_NOW)).pullOpenSessions();
    expect(rows).toHaveLength(PULL_PAGE_SIZE + 1);
    expect(builders).toHaveLength(2);
    expect(builders[0]?.relation).toBe("open_sessions");
    expect(builders[0]?.calls).toEqual(["order:session_id:asc", `range:0-${PULL_PAGE_SIZE - 1}`]);
    expect(builders[1]?.calls[1]).toBe(`range:${PULL_PAGE_SIZE}-${2 * PULL_PAGE_SIZE - 1}`);
  });

  it("returns an empty list when the facility has no open sessions", async () => {
    const { client } = fakeClient([{ data: [], error: null }]);
    expect(await new SupabasePullTransport(client, clock(SERVER_NOW)).pullOpenSessions()).toEqual(
      [],
    );
  });

  it("fails loudly instead of looping forever when pages never get short", async () => {
    const full = Array.from({ length: PULL_PAGE_SIZE }, () => ({}));
    const { client } = fakeClient([{ data: full, error: null }]);
    await expect(
      new SupabasePullTransport(client, clock(SERVER_NOW)).pullOpenSessions(),
    ).rejects.toMatchObject({ reason: "TOO_MANY_PAGES" });
  });

  it("reports an error by code only", async () => {
    const { client } = fakeClient([{ data: null, error: { code: "42501", message: "row text" } }]);
    const error = await new SupabasePullTransport(client, clock(SERVER_NOW))
      .pullOpenSessions()
      .catch((e: unknown) => e);
    expect((error as PullTransportError).auth).toBe(true);
    expect((error as Error).message).not.toContain("row text");
  });
});

describe("createServerClock", () => {
  it("remembers the Date header of the latest reply and passes the reply through untouched", async () => {
    const base = (async () =>
      new Response("{}", { headers: { date: "Tue, 01 Dec 2026 12:00:00 GMT" } })) as typeof fetch;
    const server = createServerClock(base);
    expect(server.lastServerNowMs()).toBeNull();
    const response = await server.fetch("https://example.test/x");
    expect(await response.text()).toBe("{}");
    expect(server.lastServerNowMs()).toBe(Date.parse("2026-12-01T12:00:00Z"));
  });

  it("keeps the previous reading when a reply has no usable Date header", async () => {
    const dates = ["Tue, 01 Dec 2026 12:00:00 GMT", null, "garbage"];
    let i = 0;
    const base = (async () => {
      const date = dates[i++] ?? null;
      return new Response("{}", date === null ? {} : { headers: { date } });
    }) as typeof fetch;
    const server = createServerClock(base);
    await server.fetch("https://example.test/a");
    await server.fetch("https://example.test/b");
    await server.fetch("https://example.test/c");
    expect(server.lastServerNowMs()).toBe(Date.parse("2026-12-01T12:00:00Z"));
  });
});
