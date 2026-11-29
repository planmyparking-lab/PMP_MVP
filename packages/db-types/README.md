# @pmp/db-types

TypeScript types for the `public` schema (CLD-02, `supabase gen types typescript`). `index.ts` is generated: do not edit
it by hand. This package has no consumers yet; the Console still uses `apps/console/src/lib/data/types.ts`.

**Covers:** migrations `0001` to `0015` on `main` (15 tables, the views `staff_for_device`, `v_daily_kpis` and `v_hourly`,
and the public functions, excluding trigger functions -- `supabase gen types` leaves those out too since they are not
RPC-callable). `scripts/check-db-types.mjs` runs in CI (`db-tests`) and fails the build if a migration adds or renames
a table, view or function that this file has no entry for, so staleness is caught rather than silently drifting --
though it only checks that every live object has _an_ entry, not that each entry's shape (columns, arg types) is
still correct; regenerating is still the only way to pick up a changed column or argument type.

## How this file was produced (27 Nov 2026; regenerated for 0012-0015 on 29 Nov 2026)

1. Create a throwaway database on the local Supabase Postgres container (never the working local database).
2. Apply `scripts/ci-supabase-stub.sql`, then every file in `supabase/migrations/` in order, with `ON_ERROR_STOP`.
3. `npx supabase@2.122.0 gen types typescript --db-url "postgresql://postgres:postgres@127.0.0.1:<db port>/<scratch db>?sslmode=disable" --schema public`
   (the `--db-url` form needs Docker for the CLI's `postgres-meta` image; `sslmode=disable` is for the local container only).
4. `npx prettier --write packages/db-types`, add the two header lines, drop the scratch database.

Limit: the scratch database uses the CI stub for `auth` instead of a full Supabase stack. The `public` schema is the same,
but a hosted project was **not** used (no access), so the types are not checked against the staging database.
`supabase gen types --linked` against staging is the check to run before trusting them.
