-- pgTAP tests for migration 0020_enroll_device.sql (CLD-03, IC-05). Run with `pnpm test:db`.
-- Principals are simulated with request.jwt.claims plus SET ROLE, same convention as set_staff_pin.test.sql.
-- The Edge Function itself (service_role) is simulated here by calling claim_enrollment_code() as the superuser,
-- since service_role bypasses RLS the same way; this file only exercises the SQL side (0020), not enrollDevice.mjs
-- (covered separately by supabase/functions/enroll_device/enrollDevice.test.mjs).
begin;
select plan(33);

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000f001', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-00000000f002', 'manager@test.invalid'),
  ('00000000-0000-0000-0000-00000000f003', 'stranger@test.invalid');
insert into public.organizations (id, name) values
  ('00000000-0000-0000-0000-00000000a000', 'Org A');
insert into public.facilities (id, org_id, name, timezone, slot_count) values
  ('00000000-0000-0000-0000-00000000a001', '00000000-0000-0000-0000-00000000a000', 'A1', 'Asia/Kolkata', 10);
insert into public.memberships (user_id, org_id, facility_id, role) values
  ('00000000-0000-0000-0000-00000000f001', '00000000-0000-0000-0000-00000000a000', null, 'owner'),
  ('00000000-0000-0000-0000-00000000f002', '00000000-0000-0000-0000-00000000a000', '00000000-0000-0000-0000-00000000a001', 'manager');

create function pg_temp.as_manager() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f002","role":"authenticated"}', true);
  set local role authenticated $$;
create function pg_temp.as_stranger() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f003","role":"authenticated"}', true);
  set local role authenticated $$;

-- create_enrollment_code: permission and shape ---------------------------------------------------------------
select pg_temp.as_stranger();
select throws_ok($$select * from public.create_enrollment_code('00000000-0000-0000-0000-00000000a001')$$, '42501',
  null, 'a user with no membership on the facility cannot generate a code for it');
reset role;

select pg_temp.as_manager();
select results_eq(
  $$select (code ~ '^[a-f0-9]{12}$') and (expires_at > now()) from public.create_enrollment_code('00000000-0000-0000-0000-00000000a001')$$,
  $$values (true)$$,
  'create_enrollment_code returns a 12-char lowercase-hex code (within the Gate app''s ENROLL_CODE charset) expiring in the future');
reset role;

select is((select count(*) from public.enrollment_codes where facility_id = '00000000-0000-0000-0000-00000000a001'),
  1::bigint, 'exactly one enrollment_codes row was inserted');
select is((select used_at is null and reserved_at is null and attempt_count = 0
           from public.enrollment_codes where facility_id = '00000000-0000-0000-0000-00000000a001'),
  true, 'a freshly created code starts unused, unreserved, with no attempts');

-- claim_enrollment_code: the happy path -----------------------------------------------------------------------
select pg_temp.as_manager();
select v.code into temporary table pg_temp.fresh_code from public.create_enrollment_code('00000000-0000-0000-0000-00000000a001') v;
reset role;

-- Not `claimed is not null` on the whole composite: a composite's own IS NOT NULL is true only when EVERY field
-- is non-null, and used_at is legitimately null on any code that has not been burned yet -- a successful claim
-- would still (wrongly) read as "null" by that test. Comparing the facility_id field directly works either way:
-- a failed claim returns a true NULL, and extracting a field from a NULL composite also yields NULL, which is()
-- correctly distinguishes from a real uuid.
select is((select (claimed).facility_id
           from (select public.claim_enrollment_code(encode(extensions.digest(code, 'sha256'), 'hex')) as claimed
                 from pg_temp.fresh_code) s),
  '00000000-0000-0000-0000-00000000a001'::uuid,
  'claiming a fresh, valid code succeeds and returns its facility_id');

select is((select reserved_at is not null and used_at is null
           from public.enrollment_codes ec join pg_temp.fresh_code fc
             on ec.code_hash = encode(extensions.digest(fc.code, 'sha256'), 'hex')),
  true, 'a successful claim sets reserved_at but does not burn the code yet');

-- claiming again immediately (simulating a concurrent or retried call) must fail: it is already reserved -------
select is((select public.claim_enrollment_code(encode(extensions.digest(code, 'sha256'), 'hex')) from pg_temp.fresh_code),
  null, 'a second claim within the 30-second reservation window is refused (race-safety)');

-- releasing it (what the Edge Function does on a failed Auth/devices step) makes it claimable again ------------
update public.enrollment_codes set reserved_at = null
  where code_hash = (select encode(extensions.digest(code, 'sha256'), 'hex') from pg_temp.fresh_code);
-- Same reasoning as above: check a single guaranteed field (id), not the whole composite's IS NOT NULL.
select isnt(
  (select (claimed).id
   from (select public.claim_enrollment_code(encode(extensions.digest(code, 'sha256'), 'hex')) as claimed
         from pg_temp.fresh_code) s),
  null,
  'releasing a reservation makes the same code claimable again');

-- burning it (what the Edge Function does on full success) makes it permanently unclaimable ---------------------
update public.enrollment_codes set used_at = now(), reserved_at = null
  where code_hash = (select encode(extensions.digest(code, 'sha256'), 'hex') from pg_temp.fresh_code);
select is((select public.claim_enrollment_code(encode(extensions.digest(code, 'sha256'), 'hex')) from pg_temp.fresh_code),
  null, 'a burned (used_at set) code can never be claimed again');

-- expiry ----------------------------------------------------------------------------------------------------
-- created_at must be set explicitly, earlier than expires_at: the table's own check (0002,
-- `check (expires_at > created_at)`) would otherwise reject this row, since created_at defaults to now() and
-- expires_at here is deliberately in the past.
insert into public.enrollment_codes (code_hash, facility_id, created_at, expires_at)
  values ('expired-code-hash', '00000000-0000-0000-0000-00000000a001', now() - interval '20 minutes', now() - interval '1 second');
select is(public.claim_enrollment_code('expired-code-hash'), null, 'an expired code cannot be claimed');

-- the 5-attempt cap (T-CLD-03-N5): even a code that is otherwise still valid stops being claimable ---------------
insert into public.enrollment_codes (code_hash, facility_id, expires_at, attempt_count)
  values ('hammered-code-hash', '00000000-0000-0000-0000-00000000a001', now() + interval '10 minutes', 5);
select is(public.claim_enrollment_code('hammered-code-hash'), null,
  'a code already at 5 attempts cannot be claimed even while otherwise valid');
select is((select attempt_count from public.enrollment_codes where code_hash = 'hammered-code-hash'), 6,
  'attempt_count still increments on a doomed claim (it counts attempts against this code, not successes)');

-- a code that was never issued (wrong guess) is simply not found, with no row to attribute an attempt to -------
select is(public.claim_enrollment_code('never-issued-hash'), null, 'a nonexistent code hash claims nothing');
select is((select count(*) from public.enrollment_codes where code_hash = 'never-issued-hash'), 0::bigint,
  'no row is created or mutated for a code hash that never existed (a wrong guess leaves nothing to brute-force against)');

-- privileges --------------------------------------------------------------------------------------------------
select is(has_function_privilege('authenticated', 'public.claim_enrollment_code(text)', 'EXECUTE'), false,
  'authenticated cannot call claim_enrollment_code -- only the service role (the Edge Function) may');
select is(has_function_privilege('anon', 'public.claim_enrollment_code(text)', 'EXECUTE'), false,
  'anon cannot call claim_enrollment_code');
select is(has_function_privilege('anon', 'public.create_enrollment_code(uuid)', 'EXECUTE'), false,
  'anon cannot call create_enrollment_code');
select is(has_function_privilege('authenticated', 'public.create_enrollment_code(uuid)', 'EXECUTE'), true,
  'authenticated can call create_enrollment_code (it checks membership itself)');
select is((select count(*) from information_schema.table_privileges
           where table_name = 'enrollment_ip_attempts' and grantee in ('anon', 'authenticated')),
  0::bigint, 'no application role can read or write enrollment_ip_attempts directly (service role only)');

-- record_enrollment_attempt: the atomic per-IP limiter (Akanksha's PR #106 review: "concurrent rate-limit
-- requests" -- the previous Edge-Function-side get-then-upsert raced; this closes it with one UPSERT) ----------
select is(public.record_enrollment_attempt('ip-a', 600000, 5), true,
  'a fresh IP''s first attempt is allowed');
select is((select attempt_count from public.enrollment_ip_attempts where ip_hash = 'ip-a'), 1,
  'the first attempt starts the window at count 1');

select is(public.record_enrollment_attempt('ip-a', 600000, 5), true, '2nd attempt, still allowed');
select is(public.record_enrollment_attempt('ip-a', 600000, 5), true, '3rd attempt, still allowed');
select is(public.record_enrollment_attempt('ip-a', 600000, 5), true, '4th attempt, still allowed');
select is(public.record_enrollment_attempt('ip-a', 600000, 5), true, '5th attempt, still at the limit, allowed');
select is(public.record_enrollment_attempt('ip-a', 600000, 5), false,
  '6th attempt within the window is rate-limited');
select is((select attempt_count from public.enrollment_ip_attempts where ip_hash = 'ip-a'), 6,
  'attempt_count keeps counting past the limit (so a sustained attacker stays blocked, not reset)');

-- a window reset: force window_start into the past, past the 10-minute default, and confirm it starts over ------
update public.enrollment_ip_attempts set window_start = now() - interval '11 minutes' where ip_hash = 'ip-a';
select is(public.record_enrollment_attempt('ip-a', 600000, 5), true,
  'once the window has elapsed, the same IP is allowed again, not permanently blocked');
select is((select attempt_count from public.enrollment_ip_attempts where ip_hash = 'ip-a'), 1,
  'a reset window starts the count over at 1, not topped up from the old one');

-- a different IP has its own independent window ------------------------------------------------------------
select is(public.record_enrollment_attempt('ip-b', 600000, 5), true, 'a different IP starts its own fresh window');
select is((select attempt_count from public.enrollment_ip_attempts where ip_hash = 'ip-b'), 1,
  'ip-b''s count is independent of ip-a''s');

select is(has_function_privilege('authenticated', 'public.record_enrollment_attempt(text, bigint, int)', 'EXECUTE'),
  false, 'authenticated cannot call record_enrollment_attempt -- only the service role (the Edge Function) may');
select is(has_function_privilege('anon', 'public.record_enrollment_attempt(text, bigint, int)', 'EXECUTE'),
  false, 'anon cannot call record_enrollment_attempt');

select * from finish();
rollback;
