# @pmp/db-types

TypeScript types for the `public` schema (CLD-02, `supabase gen types typescript`). `index.ts` is generated: do not edit
it by hand. This package has no consumers yet; the Console still uses `apps/console/src/lib/data/types.ts`.

**Covers:** migrations `0001` to `0018` (18 tables, the views `staff_for_device`, `v_daily_kpis` and `v_hourly`,
and the public functions, excluding trigger functions -- `supabase gen types` leaves those out too since they are not
RPC-callable). `scripts/check-db-types.mjs` runs in CI (`db-tests`) and fails the build if a migration adds or renames
a table, view or function that this file has no entry for, so staleness is caught rather than silently drifting --
though it only checks that every live object has _an_ entry, not that each entry's shape (columns, arg types) is
still correct; regenerating is still the only way to pick up a changed column or argument type.

## How this file was produced (27 Nov 2026; regenerated for 0012-0015 on 29 Nov 2026; for 0016-0017 on 30 Nov 2026; for report_job_record_delivery in 0017 later the same day; for 0018's sync cursor columns on 30 Nov 2026)

1. Create a throwaway database on the local Supabase Postgres container (never the working local database).
2. Apply `scripts/ci-supabase-stub.sql`, then every file in `supabase/migrations/` in order, with `ON_ERROR_STOP`.
3. `npx supabase@2.122.0 gen types typescript --db-url "postgresql://postgres:postgres@127.0.0.1:<db port>/<scratch db>?sslmode=disable" --schema public`
   (the `--db-url` form needs Docker for the CLI's `postgres-meta` image; `sslmode=disable` is for the local container only).
4. `npx prettier --write packages/db-types`, add the two header lines, drop the scratch database.

Limit: the scratch database uses the CI stub for `auth` instead of a full Supabase stack. The `public` schema is the same,
but a hosted project was **not** used (no access), so the types are not checked against the staging database.
`supabase gen types --linked` against staging is the check to run before trusting them.

Two gotchas hit while regenerating for 0016-0017, worth knowing before doing this again:

- **A scratch database must be named `postgres` if `pg_cron` is available in the image** (0017 enables it when present).
  `pg_cron` can only be created in whatever database `cron.database_name` names (`postgres` by default) -- naming the
  scratch database anything else makes migration 0017 fail outright with `can only create extension in database
postgres`, not just produce a stale type file.
- **If regenerating against a long-lived local dev stack instead of a true throwaway database, drop `pgtap` first** (or
  use a database that never had it). A local stack used for `pnpm test:db` commonly has `pgtap` installed directly in
  `public` (not in Supabase's own `extensions` schema), and `supabase gen types` does not filter out an extension's own
  functions the way `scripts/check-db-types.mjs` does -- it will otherwise generate dozens of `pgtap` internals
  (`_cleanup`, `_contract_on`, ...) into this file.

For a small change (one new function added to an already-applied migration, no table/column changes), it is simpler to
reapply the migrations to the local stack's own `postgres` database with `supabase db reset`, drop `pgtap` there, run
`supabase gen types typescript --local --schema public`, format and add the header, then re-create `pgtap` so
`pnpm test:db` still works afterward. This reuses the stack's default database directly rather than a separate scratch
one -- safe here because `supabase db reset` already discards and rebuilds it from the migrations, so there is no local
state to protect, and it sidesteps the `pg_cron`/`cron.database_name` naming constraint above for free since that
database is already named `postgres`.
