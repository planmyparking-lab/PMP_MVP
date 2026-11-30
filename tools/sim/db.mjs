// Talks to the LOCAL Supabase Postgres container only (never a hosted project -- there is no staging project to
// point this at, see README.md's Status table), the same way scripts/test-db.mjs does: `docker exec` into the
// container and pipe SQL to `psql` over stdin (args passed as an array, never shell-interpolated, even though this
// only ever runs against a local dev container).
import { spawnSync } from "node:child_process";

export const CONTAINER = "supabase_db_pmp-mvp";

function psql(container, args, sql) {
  const r = spawnSync(
    "docker",
    ["exec", "-i", container, "psql", "-U", "postgres", "-X", "-q", "-At", ...args],
    {
      input: sql,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (r.error) throw r.error;
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

/** Runs `sql` as the superuser, autocommit, stopping on the first error. Returns raw stdout. */
export function runSql(sql, container = CONTAINER) {
  const r = psql(container, ["-v", "ON_ERROR_STOP=1"], sql);
  if (r.code !== 0) throw new Error(`psql failed (${r.code}): ${r.err || r.out}`);
  return r.out;
}

/**
 * Calls ingest_events(events) as the device whose auth.users id is `authUserId`, the same way
 * supabase/tests/ingest_events.test.sql simulates a device's JWT (set_config('request.jwt.claim.sub', ...) then
 * SET LOCAL ROLE authenticated): a real call through RLS and the conflict-detector/open_sessions triggers, not a
 * mock. Committed -- not rolled back like a pgTAP run -- so the caller is responsible for cleanup (run.mjs does,
 * by facility id, at the end of a run).
 */
export function ingestAsDevice(authUserId, events, container = CONTAINER) {
  const sql = `
begin;
select set_config('request.jwt.claim.sub', '${authUserId}', true);
set local role authenticated;
select public.ingest_events('${JSON.stringify(events).replace(/'/g, "''")}'::jsonb);
commit;
`;
  const out = runSql(sql, container);
  const lastLine = out.trim().split("\n").pop();
  return JSON.parse(lastLine ?? "null");
}

/** One row per (value) for a single-column query, e.g. ['a', 'b'] for `select id from ...`. Empty on no rows. */
export function queryColumn(sql, container = CONTAINER) {
  const out = runSql(sql, container);
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}
