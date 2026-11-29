// CLD-02: packages/db-types/index.ts is generated and has no consumers yet, so nothing else notices when a
// migration adds or renames a table, view or function without it being regenerated (packages/db-types/README.md
// documents the regeneration steps but nothing runs them). This checks the live public schema of a database that
// already has every migration applied against the committed file, excluding objects owned by an extension (pgtap's
// own functions/views) the same way rls_policies.test.sql already does, and excluding trigger functions (`supabase
// gen types` leaves these out too -- they are not RPC-callable, confirmed against a real `gen types` run), so a
// stale file fails CI instead of drifting silently.
import { readFileSync } from "node:fs";

const QUERY = `
with ext_owned as (select objid from pg_depend where deptype = 'e')
select 'table', c.relname from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and c.oid not in (select objid from ext_owned)
union all
select 'view', c.relname from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'v' and c.oid not in (select objid from ext_owned)
union all
select 'function', p.proname from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f' and p.oid not in (select objid from ext_owned)
    and p.prorettype <> 'trigger'::regtype
order by 1, 2;
`;

const SECTION = { table: "Tables", view: "Views", function: "Functions" };

/**
 * `runQuery(sql)` must return psql's `-At -F'|'` output (one `kind|name` row per line) for the given database.
 * Throws naming every table/view/function packages/db-types/index.ts has no entry for.
 */
export async function checkDbTypes(runQuery, dbTypesPath = "packages/db-types/index.ts") {
  const rows = (await runQuery(QUERY))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split("|"));
  const source = readFileSync(dbTypesPath, "utf8");
  const missing = rows
    .filter(([, name]) => !new RegExp(`\\b${name}:\\s*\\{`).test(source))
    .map(([kind, name]) => `${SECTION[kind]}.${name}`);
  if (missing.length > 0) {
    throw new Error(
      `${dbTypesPath} is stale: no entry for ${missing.join(", ")}. ` +
        `Regenerate it (see packages/db-types/README.md) before merging this migration.`,
    );
  }
}
