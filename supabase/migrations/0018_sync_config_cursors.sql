-- 0018 (SYNC-03, OQ-73-style follow-up; docs/decisions/0001-sync-stack.md): a download cursor for config sync.
-- NUMBERING CONFLICT (OQ-79, flagged 8 Dec 2026, not yet resolved): PR #95 also takes 0018 off this same main tip,
-- for an unrelated report-scheduler fix, and neither PR has merged. Renumbering THIS file to 0019 now would make
-- this branch's own migrations non-contiguous (0018 missing, since this branch has no way to see #95's file) and
-- fail check-migrations -- so the number stays 0018 here until one of the two PRs actually merges; per OQ-64,
-- whichever merges second then renumbers to the next free number and rebases past the other's migration.
--
-- WHY. member-01-afzal.md's SYNC-03 spec says "Config rows carry updated_at; phone applies in order" so a pull can
-- fetch only what changed since the last sync instead of the whole table every time. None of facilities, zones,
-- tariffs, passes or staff had that column: this adds it, with a trigger that stamps it with clock_timestamp() on
-- every insert AND update. An earlier draft of this migration ran the trigger on update only, reasoning that an
-- insert "already gets now() from the column default" -- which is exactly the bug clock_timestamp() exists to
-- avoid (Akanksha's review on #96): now() is fixed for the whole transaction, so a long-running transaction that
-- does other work before finally inserting a config row would stamp it with the transaction's START time, not the
-- real moment of insertion, breaking the same ordering guarantee the update case was already fixed for.
--
-- WHAT THIS DOES NOT DO. It does not implement soft-deletes (SYNC-03's "deleted config rows arrive as deactivation
-- flags, not hard deletes" is a rule for how a row is CHANGED, not a new column; staff already has active, and a
-- deactivation of zones/tariffs/passes is for whichever feature first needs to retire one, not invented here, per
-- CLAUDE.md "do not invent requirements"). It does not touch open_sessions (0005): that table has no update path
-- (a session is inserted on ENTRY and deleted on its matching EXIT), so a cursor on it would never advance; the
-- download side reads it in full per facility, same as today.

create or replace function public.set_updated_at() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- clock_timestamp(), not now(): now() is fixed for the whole transaction, so two updates to the same row in one
  -- transaction (ordinary in a pgTAP test, and possible in application code too) would get the identical stamp,
  -- and SYNC-03's cursor is only useful if a later change is guaranteed a later updated_at than an earlier one.
  new.updated_at = clock_timestamp();
  return new;
end;
$$;
revoke all on function public.set_updated_at() from public, anon, authenticated;

do $$
declare
  t text;
begin
  foreach t in array array['facilities', 'zones', 'tariffs', 'passes', 'staff'] loop
    execute format('alter table public.%I add column updated_at timestamptz not null default now()', t);
    execute format(
      'create trigger %I before insert or update on public.%I for each row execute function public.set_updated_at()',
      t || '_set_updated_at', t);
  end loop;
end;
$$;

create index facilities_updated_at_idx on public.facilities (updated_at);
create index zones_updated_at_idx on public.zones (facility_id, updated_at);
create index tariffs_updated_at_idx on public.tariffs (facility_id, updated_at);
create index passes_updated_at_idx on public.passes (facility_id, updated_at);
create index staff_updated_at_idx on public.staff (facility_id, updated_at);

-- staff_for_device (0010_rls.sql, IC-06) needs updated_at too, so a device's staff pull can use the same cursor as
-- the other config tables, and needs to stop hiding a deactivated row (OQ-76, resolved by Akanksha's review on this
-- PR): the view used to filter `where s.active`, so a device never saw a staff row once it was deactivated --
-- it simply stopped appearing, instead of arriving with active = false, which is the one signal a cursor-based
-- pull has to ever learn a guard was deactivated (SYNC-03's own rule: "deleted config rows arrive as deactivation
-- flags, not hard deletes"). The gate app's own pinAuth already fails closed on `!record.active` (apps/gate/src/
-- auth/pinAuth.ts), so dropping the filter here is the only change needed; nothing on the reading side assumed
-- every row it got back was active.
create or replace view public.staff_for_device with (security_invoker = false) as
  select s.id, s.name, s.pin_hash, s.pin_salt, s.active, s.updated_at
  from public.staff s
  where s.facility_id = (select public.device_facility());
-- CREATE OR REPLACE VIEW keeps the view's existing grants (same name, same owner), so authenticated's existing
-- "grant select" from 0010_rls.sql still applies; revoked and re-granted explicitly anyway so this file is correct
-- to read on its own, without depending on that implicit carry-over being understood by a future reader.
revoke all on public.staff_for_device from public, anon, authenticated;
grant select on public.staff_for_device to authenticated;
