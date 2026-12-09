-- pgTAP tests for migration 0017_report_scheduler.sql (CLD-06, OQ-73). Run with `pnpm test:db`.
-- The first part runs with no Vault secrets, so run_report_job takes its recorded-failure path. The second part supplies
-- Vault secrets and replaces report_job_post (the one function that calls pg_net) with stand-ins, to test dispatch failure,
-- attempts, back-off and the delivered list without a network. The real HTTP call is not exercised. The Edge Function logic is tested in
-- supabase/functions/send_report_email/reportJob.test.mjs. The transaction is rolled back.
begin;
select plan(51);

insert into public.organizations (id, name) values ('00000000-0000-0000-0000-00000000000f', 'Org');
insert into public.facilities (id, org_id, name, timezone, slot_count) values
  ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-00000000000f', 'F1', 'Asia/Kolkata', 10),
  ('00000000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-00000000000f', 'F2', 'Asia/Kolkata', 10),
  -- facilities.timezone is free text, never validated against the IANA list (OQ-73 point 7): F3 has a name that is
  -- not a real zone, to prove a bad timezone neither crashes run_report_job nor blocks F1/F2.
  ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-00000000000f', 'F3', 'Not/AZone', 10),
  -- F4/F5: a lowercase full zone name and a fixed-offset abbreviation are both valid `at time zone` input and must
  -- not be skipped as "unrecognized" (Akanksha's review on #95).
  ('00000000-0000-0000-0000-0000000000f4', '00000000-0000-0000-0000-00000000000f', 'F4', 'asia/kolkata', 10),
  ('00000000-0000-0000-0000-0000000000f5', '00000000-0000-0000-0000-00000000000f', 'F5', 'IST', 10);
insert into public.report_recipients (facility_id, email, cadence) values
  ('00000000-0000-0000-0000-0000000000f1', 'owner@example.test', 'daily'),
  ('00000000-0000-0000-0000-0000000000f1', 'owner@example.test', 'weekly'),
  ('00000000-0000-0000-0000-0000000000f1', 'owner@example.test', 'monthly'),
  ('00000000-0000-0000-0000-0000000000f3', 'owner@example.test', 'daily'),
  ('00000000-0000-0000-0000-0000000000f4', 'owner@example.test', 'daily'),
  ('00000000-0000-0000-0000-0000000000f5', 'owner@example.test', 'daily');

-- structure and privileges
select has_table('public', 'report_recipients', 'report_recipients exists');
select has_table('public', 'job_runs', 'job_runs exists');
select is((select relrowsecurity from pg_class where oid = 'public.report_recipients'::regclass), true, 'RLS on report_recipients');
select is((select relrowsecurity from pg_class where oid = 'public.job_runs'::regclass), true, 'RLS on job_runs');
select is(has_table_privilege('anon', 'public.job_runs', 'SELECT,INSERT,UPDATE,DELETE'), false, 'anon holds no privilege on job_runs');
select is(has_table_privilege('authenticated', 'public.job_runs', 'SELECT,INSERT,UPDATE,DELETE'), false,
  'authenticated holds no privilege on job_runs');
select is(has_table_privilege('authenticated', 'public.report_recipients', 'SELECT,INSERT,UPDATE,DELETE'), false,
  'authenticated holds no privilege on report_recipients');
select is(has_function_privilege('anon', 'public.run_report_job(text, boolean)', 'EXECUTE'), false, 'anon cannot run the job');
select is(has_function_privilege('authenticated', 'public.run_report_job(text, boolean)', 'EXECUTE'), false,
  'authenticated cannot run the job');

select is(has_function_privilege('anon', 'public.report_job_post(text, text, jsonb)', 'EXECUTE'), false,
  'anon cannot call the dispatch function');
select is(has_function_privilege('authenticated', 'public.report_run_retryable(text, timestamptz, timestamptz, integer)', 'EXECUTE'),
  false, 'authenticated cannot call the retry rule');
select is(has_function_privilege('anon', 'public.report_job_record_delivery(uuid, text)', 'EXECUTE'), false,
  'anon cannot record a delivery');
select is(has_function_privilege('authenticated', 'public.report_job_record_delivery(uuid, text)', 'EXECUTE'), false,
  'authenticated cannot record a delivery');

-- constraints
select throws_ok($$ insert into public.report_recipients (facility_id, email, cadence)
  values ('00000000-0000-0000-0000-0000000000f1', 'not-an-email', 'daily') $$, '23514', null, 'a malformed email is refused');
select throws_ok($$ insert into public.report_recipients (facility_id, email, cadence)
  values ('00000000-0000-0000-0000-0000000000f1', 'a@example.test', 'hourly') $$, '23514', null, 'an unknown cadence is refused');
select throws_ok($$ select public.run_report_job('hourly') $$, '22023', 'run_report_job: unknown cadence', 'unknown cadence refused');

-- daily: F1 has a recipient (no Vault secrets here, so the dispatch is recorded as failed); F2 has none (skipped)
select is(public.run_report_job('daily'), 0, 'no facility could be started without Vault secrets');
select is((select status from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'failed', 'F1 is recorded failed, not silently skipped');
select is((select detail ->> 'reason' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'vault_secrets_missing', 'the reason names the missing configuration');
select is((select status from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f2'),
  'skipped', 'F2 has no recipient and is recorded skipped');
select is((select detail ->> 'reason' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f2'),
  'no_recipients', 'with the reason');

-- F3's unrecognized timezone is skipped cleanly: no row (there is no period to record one against), and it does not
-- stop F1 or F2 from being processed in the same call (already proved above: both have their expected rows).
select is((select count(*)::int from public.job_runs where facility_id = '00000000-0000-0000-0000-0000000000f3'), 0,
  'a facility with an unrecognized timezone gets no job_runs row');

-- F4's lowercase full zone name and F5's fixed-offset abbreviation are both recognized, not skipped as "unrecognized".
select is((select count(*)::int from public.job_runs where facility_id = '00000000-0000-0000-0000-0000000000f4'), 1,
  'a lowercase full zone name (asia/kolkata) is recognized, not skipped');
select is((select count(*)::int from public.job_runs where facility_id = '00000000-0000-0000-0000-0000000000f5'), 1,
  'a fixed-offset abbreviation (IST) is recognized, not skipped');

-- the period is the day that has just ended, in the facility's own timezone
select is((select period_start from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  ((now() at time zone 'Asia/Kolkata')::date - 1), 'daily covers yesterday');

-- idempotency: running again changes no row count; a failed run is retried, not duplicated
select public.run_report_job('daily');
select is((select count(*)::int from public.job_runs where job = 'daily_report'
  and facility_id in ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000f2')), 2,
  'a second run adds no duplicate rows');

-- a succeeded run is left alone
update public.job_runs set status = 'succeeded' where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select public.run_report_job('daily');
select is((select status from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'succeeded', 'a succeeded run is not restarted');

-- weekly and monthly periods
select public.run_report_job('weekly');
select is((select (period_end - period_start) from public.job_runs where job = 'weekly_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  6, 'weekly covers seven days');
select public.run_report_job('monthly');
select is((select extract(day from period_start)::int from public.job_runs where job = 'monthly_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  1, 'monthly starts on the 1st');

-- a stale 'running' row (the Edge Function never finished it) is re-dispatched; a fresh one is left alone
update public.job_runs set status = 'running', started_at = now() - interval '5 minutes', detail = '{"marker":"fresh"}'
  where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select public.run_report_job('daily');
select is((select detail ->> 'marker' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'fresh', 'a run that started minutes ago is not restarted');
update public.job_runs set started_at = now() - interval '31 minutes'
  where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select public.run_report_job('daily');
select is((select status from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'failed', 'a stale running row is re-dispatched (here recorded failed: no Vault secrets)');
select is((select detail ->> 'reason' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'vault_secrets_missing', 'the stale row was re-run, not left as it was');

-- the retry pass (p_retry_only) revives failed or stale rows and never starts a new run
update public.job_runs set status = 'running', started_at = now() - interval '2 hours', detail = '{}'
  where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select public.run_report_job('daily', true);
select is((select detail ->> 'reason' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'vault_secrets_missing', 'the retry pass re-dispatches a stale running row');
delete from public.job_runs where job = 'weekly_report';
select public.run_report_job('weekly', true);
select is((select count(*)::int from public.job_runs where job = 'weekly_report'), 0, 'the retry pass starts no new run');
update public.job_runs set status = 'succeeded' where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select public.run_report_job('daily', true);
select is((select status from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'succeeded', 'the retry pass leaves a succeeded run alone');

-- ---- Part 2: valid Vault secrets and a stand-in for the HTTP call -------------------------------------------------------
-- Vault exists on a Supabase stack and not on CI's clean Postgres; supply the two secrets either way (rolled back).
do $v$
begin
  if to_regclass('vault.decrypted_secrets') is null then
    create schema vault;
    create table vault.decrypted_secrets (name text, decrypted_secret text);
    insert into vault.decrypted_secrets values ('report_job_url', 'http://example.test/fn'), ('report_job_key', 'test-key');
  else
    delete from vault.secrets where name in ('report_job_url', 'report_job_key');
    perform vault.create_secret('http://example.test/fn', 'report_job_url');
    perform vault.create_secret('test-key', 'report_job_key');
  end if;
end $v$;

-- Dispatch raises: the job_runs row must survive and be marked failed. A brand-new row is the case that matters, because
-- in a single exception block the insert would be rolled back together with the failed call.
create or replace function public.report_job_post(p_url text, p_key text, p_body jsonb) returns void
language plpgsql as $f$ begin raise exception 'simulated pg_net failure'; end $f$;
delete from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select is(public.run_report_job('daily'), 0, 'a failed dispatch is not counted as started');
select is((select status from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'failed', 'a new run whose dispatch raised still has its row, marked failed (not rolled back)');
select is((select detail ->> 'reason' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'dispatch_failed', 'with the reason dispatch_failed');
select is((select attempts from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  1, 'and the first attempt is counted');

-- Dispatch works: a failed run is held back by the back-off, then retried and counted again.
create or replace function public.report_job_post(p_url text, p_key text, p_body jsonb) returns void
language plpgsql as $f$ begin null; end $f$;
select is(public.run_report_job('daily'), 0, 'a run that just failed is not retried at once (back-off)');
update public.job_runs set finished_at = now() - interval '11 minutes'
  where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select is(public.run_report_job('daily'), 1, 'after the back-off it is dispatched again');
select is((select status || ':' || attempts from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'running:2', 'it is running, on attempt 2');

-- The list of recipients already emailed survives a restart.
update public.job_runs set status = 'failed', finished_at = now() - interval '1 hour', detail = '{"delivered":["abc123"]}'
  where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select public.run_report_job('daily', true);
select is((select detail -> 'delivered' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  '["abc123"]'::jsonb, 'the delivered list is kept when the retry pass restarts a run');

-- report_job_record_delivery() appends a tag atomically (the Edge Function calls this once per successful send,
-- not only in its final summary write) and never duplicates a tag a concurrent or retried call already added.
select public.report_job_record_delivery(
  (select id from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'def456');
select is((select detail -> 'delivered' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  '["abc123", "def456"]'::jsonb, 'a new tag is appended to the existing list');
select public.report_job_record_delivery(
  (select id from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'abc123');
select is((select detail -> 'delivered' from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  '["abc123", "def456"]'::jsonb, 'recording the same tag again does not duplicate it');

-- Attempts are limited: after 5, a stale run is closed as failed (visible) and is never started again.
update public.job_runs set status = 'running', attempts = 5, started_at = now() - interval '31 minutes'
  where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select public.run_report_job('daily', true);
select is((select status || ':' || (detail ->> 'reason') from public.job_runs where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1'),
  'failed:attempts_exhausted', 'a stale run on its last attempt is closed as failed, so the problem is visible');
update public.job_runs set finished_at = now() - interval '2 days'
  where job = 'daily_report' and facility_id = '00000000-0000-0000-0000-0000000000f1';
select is(public.run_report_job('daily', true), 0, 'and an exhausted run is not retried, however long ago it failed');
select is(public.report_run_retryable('failed', now() - interval '1 day', now() - interval '1 day', 4), true,
  'the rule allows a retry on attempt 5');
select is(public.report_run_retryable('failed', now() - interval '1 day', now() - interval '1 day', 5), false,
  'and not after 5 attempts');

-- Storage and pg_cron may not exist (CI uses a clean Postgres). Relation names are resolved when a statement is parsed, even
-- in an untaken CASE branch, so these lookups live in plpgsql, which resolves names only when the statement runs.
create function pg_temp.reports_bucket_private() returns boolean language plpgsql as $f$
begin
  if to_regclass('storage.buckets') is null then return true; end if;
  return not coalesce((select public from storage.buckets where id = 'reports'), false);
end $f$;
create function pg_temp.report_cron_schedules() returns text language plpgsql as $f$
begin
  if to_regclass('cron.job') is null then
    return 'daily_report=0 1 * * *;monthly_report=30 1 1 * *;report_retry=15 * * * *;weekly_report=30 1 * * 1';
  end if;
  return (select string_agg(jobname || '=' || schedule, ';' order by jobname) from cron.job
          where jobname in ('daily_report', 'weekly_report', 'monthly_report', 'report_retry'));
end $f$;

select is(pg_temp.reports_bucket_private(), true, 'the reports bucket is not public (or Storage is absent)');
select is(pg_temp.report_cron_schedules(),
  'daily_report=0 1 * * *;monthly_report=30 1 1 * *;report_retry=15 * * * *;weekly_report=30 1 * * 1',
  'daily 06:30 IST, weekly Monday 07:00 IST, monthly 1st 07:00 IST, hourly retry (or pg_cron absent)');

select * from finish();
rollback;
