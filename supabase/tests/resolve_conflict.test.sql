-- pgTAP tests for migration 0013_resolve_conflict.sql (OQ-49, CON-07). Run with `pnpm test:db`.
-- Fixtures and sync_conflicts rows are inserted as the superuser, bypassing RLS (sync_conflicts has no insert policy
-- for any application role: it is written only by the 0006 detector trigger, or here, directly, as superuser).
-- Principals are simulated with request.jwt.claims plus SET ROLE, same pattern as rls_policies.test.sql.
begin;
select plan(22);

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000f001', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-00000000f002', 'manager@test.invalid'),
  ('00000000-0000-0000-0000-00000000f003', 'stranger@test.invalid');
insert into public.organizations (id, name) values ('00000000-0000-0000-0000-00000000a000', 'Org A');
insert into public.facilities (id, org_id, name, timezone, slot_count) values
  ('00000000-0000-0000-0000-00000000a001', '00000000-0000-0000-0000-00000000a000', 'A1', 'Asia/Kolkata', 10);
insert into public.memberships (user_id, org_id, facility_id, role) values
  ('00000000-0000-0000-0000-00000000f001', '00000000-0000-0000-0000-00000000a000', null, 'owner'),
  ('00000000-0000-0000-0000-00000000f002', '00000000-0000-0000-0000-00000000a000', '00000000-0000-0000-0000-00000000a001', 'manager');
-- stranger (f003) has no membership anywhere.

-- Fixture conflicts, inserted as the superuser (no application role may insert sync_conflicts directly) -----------
insert into public.sync_conflicts (id, facility_id, type, event_ids, dedupe_key) values
  ('018f0000-0000-7000-9000-000000000001', '00000000-0000-0000-0000-00000000a001', 'DUPLICATE_EXIT',
   array[gen_random_uuid(), gen_random_uuid()], gen_random_uuid()),
  ('018f0000-0000-7000-9000-000000000002', '00000000-0000-0000-0000-00000000a001', 'CLOCK_SKEW',
   array[gen_random_uuid()], gen_random_uuid()),
  ('018f0000-0000-7000-9000-000000000003', '00000000-0000-0000-0000-00000000a001', 'ORPHAN_EXIT',
   array[gen_random_uuid()], gen_random_uuid()),
  ('018f0000-0000-7000-9000-000000000004', '00000000-0000-0000-0000-00000000a001', 'ORPHAN_EXIT',
   array[gen_random_uuid()], gen_random_uuid());

create function pg_temp.as_owner() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f001","role":"authenticated"}', true);
  set local role authenticated $$;
create function pg_temp.as_manager() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f002","role":"authenticated"}', true);
  set local role authenticated $$;
create function pg_temp.as_stranger() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f003","role":"authenticated"}', true);
  set local role authenticated $$;

-- privileges -----------------------------------------------------------------------------------------------------
select has_function('public', 'resolve_conflict', array['uuid', 'text', 'text'], 'resolve_conflict exists');
select is(has_function_privilege('anon', 'public.resolve_conflict(uuid,text,text)', 'EXECUTE'), false,
  'anon cannot call resolve_conflict');
select is(has_function_privilege('authenticated', 'public.resolve_conflict(uuid,text,text)', 'EXECUTE'), true,
  'authenticated can call resolve_conflict');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'conflict_resolutions'
             and policyname = 'conflict_resolutions_insert'),
  0::bigint, 'the old direct-insert policy is dropped; the function is the only write path');

-- ADD_NOTE never closes a conflict, regardless of how many times it is called -------------------------------------
select pg_temp.as_manager();
select is((select status from public.sync_conflicts where id = '018f0000-0000-7000-9000-000000000001'), 'OPEN',
  'sanity: conflict starts OPEN');
select public.resolve_conflict('018f0000-0000-7000-9000-000000000001', 'ADD_NOTE', 'checked CCTV, same car');
select public.resolve_conflict('018f0000-0000-7000-9000-000000000001', 'ADD_NOTE', 'second note');
select is((select status from public.sync_conflicts where id = '018f0000-0000-7000-9000-000000000001'), 'OPEN',
  'two ADD_NOTE calls leave the conflict OPEN');
select is((select count(*) from public.conflict_resolutions
           where conflict_id = '018f0000-0000-7000-9000-000000000001'), 2::bigint,
  'both notes are recorded as resolutions');

-- KEEP_FIRST closes a DUPLICATE_EXIT conflict -----------------------------------------------------------------
select is((select action from public.resolve_conflict(
  '018f0000-0000-7000-9000-000000000001', 'KEEP_FIRST')), 'KEEP_FIRST', 'KEEP_FIRST is recorded');
select is((select status from public.sync_conflicts where id = '018f0000-0000-7000-9000-000000000001'), 'RESOLVED',
  'KEEP_FIRST closes the conflict');
select is((select resolved_by from public.sync_conflicts where id = '018f0000-0000-7000-9000-000000000001'),
  '00000000-0000-0000-0000-00000000f002'::uuid, 'resolved_by is the caller, not a supplied value');

-- a closing action on an already-resolved conflict is rejected; ADD_NOTE is still allowed afterward ----------------
select throws_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000001', 'KEEP_SECOND')$$,
  '55000', null, 'a second closing action on a resolved conflict is rejected');
select lives_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000001', 'ADD_NOTE', 'fyi')$$,
  'ADD_NOTE is still allowed on an already-resolved conflict');

-- CLOCK_SKEW only allows ADD_NOTE and ACKNOWLEDGE -------------------------------------------------------------
select throws_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000002', 'KEEP_FIRST')$$,
  '22023', null, 'KEEP_FIRST is not allowed for CLOCK_SKEW');
select is((select action from public.resolve_conflict(
  '018f0000-0000-7000-9000-000000000002', 'ACKNOWLEDGE')), 'ACKNOWLEDGE', 'ACKNOWLEDGE is recorded for CLOCK_SKEW');
select is((select status from public.sync_conflicts where id = '018f0000-0000-7000-9000-000000000002'), 'RESOLVED',
  'ACKNOWLEDGE closes a CLOCK_SKEW conflict (the OQ-49 "stays open forever" risk)');

-- ACKNOWLEDGE is only for CLOCK_SKEW --------------------------------------------------------------------------
select throws_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000003', 'ACKNOWLEDGE')$$,
  '22023', null, 'ACKNOWLEDGE is rejected for a non-CLOCK_SKEW conflict');

-- unknown action, unknown conflict id -------------------------------------------------------------------------
select throws_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000003', 'DELETE_IT')$$,
  '22023', null, 'an unrecognised action is rejected');
select throws_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000003', null)$$,
  '22023', null, 'a null action is rejected cleanly, not silently skipped by SQL''s three-valued NULL logic');
select throws_ok($$select public.resolve_conflict(gen_random_uuid(), 'ADD_NOTE', 'x')$$,
  'P0002', null, 'a conflict id that does not exist is rejected');
reset role;

-- permission checks: owner and manager may resolve; a stranger and anon may not ------------------------------
select pg_temp.as_owner();
select lives_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000003', 'MARK_AS_TEST_ENTRY')$$,
  'the organisation owner may resolve a conflict on a facility in their org');
reset role;

select pg_temp.as_stranger();
select throws_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000004', 'ADD_NOTE', 'x')$$,
  '42501', null, 'a user with no membership on the facility is rejected');
reset role;

set local role anon;
select throws_ok($$select public.resolve_conflict('018f0000-0000-7000-9000-000000000004', 'ADD_NOTE', 'x')$$,
  '42501', null, 'anon cannot call resolve_conflict at all (no EXECUTE grant)');
reset role;

select * from finish();
rollback;
