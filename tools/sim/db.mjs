// Talks to the LOCAL Supabase Postgres container only (never a hosted project -- there is no staging project to
// point this at, see README.md's Status table): `docker exec` into the container and pipe SQL to `psql` over stdin
// (args passed as an array, never shell-interpolated). This module runs as a superuser and its cleanup deletes
// rows (by a test facility id -- SYNC-07's own rule, never a real facility, but still a real DELETE), so
// checkLocalEnvironment() below is NOT optional preamble: it is what stands between this tool and accidentally
// running against something that is not the local dev stack, and reuses scripts/test-db.mjs's own guards (the
// same ones `pnpm test:db` is built on) rather than a second, divergent implementation of "is this local."
import { existsSync, readFileSync } from "node:fs";
import {
  assertLocalEnvironment,
  containerIdentityProblem,
  dockerRun,
  localDockerProblem,
  parseProjectId,
} from "../../scripts/test-db.mjs";

export const CONTAINER = "supabase_db_pmp-mvp";

/**
 * Refuses to proceed unless: DOCKER_HOST/DOCKER_CONTEXT are unset (a remote Docker host, including one reached
 * through a forwarded local-looking socket, is exactly the case member-01-afzal.md's "never runs against
 * production" rule exists for); the active Docker context is a local socket or named pipe, not tcp:// or ssh://;
 * the container is running, is this project's own `supabase_db_<project_id>` name, is a genuine
 * `supabase/postgres` image, and carries the Supabase CLI's own project label. Throws with a clear reason instead
 * of silently returning false: a caller that catches this and continues anyway would defeat the point.
 */
export function checkLocalEnvironment(container = CONTAINER, env = process.env) {
  assertLocalEnvironment(env);
  if (!existsSync("supabase/config.toml")) {
    throw new Error("run this from the repository root (supabase/config.toml not found)");
  }
  const projectId = parseProjectId(readFileSync("supabase/config.toml", "utf8"));
  if (!projectId) throw new Error("project_id not found in supabase/config.toml");
  const version = dockerRun(["--version"]);
  if (version.error || version.code !== 0)
    throw new Error("Docker is not installed or not on PATH");
  const contextProblem = localDockerProblem(dockerRun);
  if (contextProblem) throw new Error(contextProblem);
  const state = dockerRun(["inspect", "-f", "{{.State.Running}}", container]);
  if (state.code !== 0 || state.out.trim() !== "true") {
    throw new Error(
      `database container ${container} is not running. Start it: npx supabase@2.122.0 start`,
    );
  }
  const identityProblem = containerIdentityProblem(dockerRun, container, projectId);
  if (identityProblem) throw new Error(identityProblem);
}

function psql(container, args, sql) {
  const r = dockerRun(
    ["exec", "-i", container, "psql", "-U", "postgres", "-X", "-q", "-At", ...args],
    sql,
  );
  if (r.error) throw r.error;
  return r;
}

/** Runs `sql` as the superuser, autocommit, stopping on the first error. Returns raw stdout. */
export function runSql(sql, container = CONTAINER) {
  const r = psql(container, ["-v", "ON_ERROR_STOP=1"], sql);
  if (r.code !== 0) throw new Error(`psql failed (${r.code}): ${r.out}`);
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
