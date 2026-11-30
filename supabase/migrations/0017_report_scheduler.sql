-- 0017 (CLD-06, OQ-73): the database side of scheduled report email.
--
-- FLOW. pg_cron -> run_report_job(cadence) -> one HTTP POST per facility to the Edge Function `send_report_email`
-- (supabase/functions/send_report_email) -> that function asks the Console report route (IC-08, CON-08) for the PDF and the
-- Excel file, stores both in the private `reports` bucket, signs 7-day links, emails them with Resend, and finishes the
-- job_runs row. SQL cannot write Storage objects or call Resend itself, so the Edge Function does everything after the POST.
--
-- WHAT THIS FILE CREATES
--   report_recipients  who gets which cadence, per facility. RLS on, no policy and no grant for anon or authenticated:
--                      fail-closed until a Console screen and its policies are specified (the sheet defines none).
--                      An administrator manages rows with the service role.
--   job_runs           one row per (job, facility, period). The UNIQUE key is the idempotency key (sheet: "(job,
--                      facility_id, period_start)"), so a duplicate cron invocation cannot send a second email. RLS on,
--                      no policy: written by run_report_job and the Edge Function (service role), read by nobody else.
--   reports bucket     private, created only when the storage schema exists (a plain Postgres, such as CI's, has none).
--   run_report_job()   the cron entry point. Not callable by anon or authenticated.
--   report_job_post()  the one place that calls net.http_post (a seam, so the dispatch failure path can be tested).
--   report_run_retryable()  the single rule for when a failed or stale run may be started again.
--   four cron jobs     daily 06:30 IST, weekly Monday 07:00 IST, monthly 1st 07:00 IST (pg_cron runs in UTC), plus an
--                      hourly retry (report_retry), only when pg_cron is available.
--
-- CONFIGURATION IT NEEDS (credentials, so never in this file). Two Vault secrets, set once per environment:
--   report_job_url   the Edge Function URL (https://<project>.supabase.co/functions/v1/send_report_email)
--   report_job_key   the key the function expects in the Authorization header (a service-role JWT)
-- If either is missing the row is recorded 'failed' with reason vault_secrets_missing; if Vault itself cannot be read
-- (permissions, a broken extension) it is 'failed' with reason vault_read_failed and the SQLSTATE, so the two are told
-- apart. If pg_net is not installed or raises, the row is 'failed' with reason dispatch_failed. It never skips silently.
-- The Edge Function's own secrets are listed in its README.
--
-- PERIODS. Computed in each facility's own timezone, for the period that has just ended: daily = yesterday, weekly = the
-- previous Monday to Sunday, monthly = the previous calendar month. period_start is the idempotency date.
--
-- RECOVERY. net.http_post is fire-and-forget, so a failure after dispatch (Edge Function down, 401/5xx, a missing function
-- secret, a killed isolate) may never reach finish(). A run still 'running' after 30 minutes is therefore treated as stale
-- and is re-dispatched exactly like a 'failed' one. The hourly report_retry job calls run_report_job(cadence, true), which
-- touches ONLY existing failed or stale rows of the current period (it never starts a new run, so reports still go out at the
-- scheduled time), because tomorrow's daily cron computes a different period_start and would never retry today's failure.
--
-- LIMITS. job_runs.attempts counts dispatches. A failed run is retried after a back-off of 10 minutes times the attempts so
-- far, and never after 5 attempts; a run still 'running' after 30 minutes with 5 attempts is closed as 'failed' with reason
-- attempts_exhausted. A persistent problem (a wrong REPORT_JOB_KEY, a down function) therefore ends as a visible failed row
-- instead of retrying forever. To start an exhausted run again after fixing the cause: update job_runs set attempts = 0.
--
-- DELIVERY. The Edge Function records which recipients have been emailed in job_runs.detail->'delivered' (a per-run hash of
-- each address, never the address), and a retry skips them. run_report_job keeps that list when it restarts a run.
--
-- NOT BUILT HERE (see OQ-73): the Resend bounce/complaint webhook and the CLD-10 alert on a failed run. job_runs is where
-- both would read and write; a failed row is the signal until CLD-10 exists.

create table public.report_recipients (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references public.facilities (id),
  email text not null check (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(email) <= 254),
  cadence text not null check (cadence in ('daily', 'weekly', 'monthly')),
  created_at timestamptz not null default now(),
  unique (facility_id, email, cadence)
);
create index report_recipients_facility_idx on public.report_recipients (facility_id, cadence);
alter table public.report_recipients enable row level security;
revoke all on table public.report_recipients from public, anon, authenticated;
grant select, insert, update, delete on table public.report_recipients to service_role;

create table public.job_runs (
  id uuid primary key default gen_random_uuid(),
  job text not null check (job in ('daily_report', 'weekly_report', 'monthly_report')),
  facility_id uuid not null references public.facilities (id),
  period_start date not null,
  period_end date not null,
  status text not null check (status in ('running', 'succeeded', 'failed', 'skipped')),
  -- Reasons and counts only: never an email address, a signed link or a secret.
  detail jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  -- How many times this run has been dispatched (the first dispatch is 1). Bounds the retries.
  attempts integer not null default 0,
  check (period_end >= period_start),
  unique (job, facility_id, period_start)
);
alter table public.job_runs enable row level security;
revoke all on table public.job_runs from public, anon, authenticated;
grant select, insert, update on table public.job_runs to service_role;

-- A private bucket, only where Storage exists.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('reports', 'reports', false)
    on conflict (id) do update set public = false;
  end if;
end $$;

-- The retry limits live here once. 5 attempts; back-off of 10 minutes per attempt already made; a run is stale after 30
-- minutes in 'running'.
create function public.report_job_max_attempts() returns integer
language sql immutable
set search_path = pg_catalog
as 'select 5';

create function public.report_run_retryable(p_status text, p_started timestamptz, p_finished timestamptz, p_attempts integer)
returns boolean
language sql stable
set search_path = pg_catalog, public, pg_temp
as $$
  select p_attempts < public.report_job_max_attempts() and (
    (p_status = 'failed' and coalesce(p_finished, p_started) <= now() - interval '10 minutes' * p_attempts)
    or (p_status = 'running' and p_started < now() - interval '30 minutes')
  )
$$;
revoke all on function public.report_job_max_attempts() from public, anon, authenticated;
revoke all on function public.report_run_retryable(text, timestamptz, timestamptz, integer) from public, anon, authenticated;

-- The only caller of net.http_post. A separate function so a test can replace it with one that raises.
create function public.report_job_post(p_url text, p_key text, p_body jsonb) returns void
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform net.http_post(
    url := p_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || p_key),
    body := p_body,
    timeout_milliseconds := 5000
  );
end;
$$;
revoke all on function public.report_job_post(text, text, jsonb) from public, anon, authenticated;

-- Appends one delivered-recipient tag to job_runs.detail->'delivered' atomically: the append happens inside the
-- UPDATE's own expression, not as a read in the Edge Function followed by a separate write, so two calls for the
-- same run (a slow send racing a retry) cannot drop one another's tag between a read and a write.
create function public.report_job_record_delivery(p_job_run_id uuid, p_tag text) returns void
language sql
set search_path = pg_catalog, public, pg_temp
as $$
  update public.job_runs
  set detail = jsonb_set(
    coalesce(detail, '{}'::jsonb),
    '{delivered}',
    (select coalesce(jsonb_agg(distinct tag), '[]'::jsonb)
     from jsonb_array_elements_text(coalesce(detail -> 'delivered', '[]'::jsonb) || to_jsonb(p_tag)) as tag)
  )
  where id = p_job_run_id;
$$;
revoke all on function public.report_job_record_delivery(uuid, text) from public, anon, authenticated;

-- Starts one cadence's run for every facility. Returns how many facilities were dispatched. With p_retry_only it starts
-- nothing new: it only restarts failed or stale runs of the current period (the hourly report_retry job).
create function public.run_report_job(p_cadence text, p_retry_only boolean default false) returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  f record;
  v_job text;
  v_url text;
  v_key text;
  v_vault_sqlstate text;
  v_local_today date;
  v_start date;
  v_end date;
  v_run uuid;
  v_attempt integer;
  v_recipients integer;
  v_started integer := 0;
begin
  if p_cadence not in ('daily', 'weekly', 'monthly') then
    raise exception 'run_report_job: unknown cadence' using errcode = '22023';
  end if;
  v_job := p_cadence || '_report';

  -- A run that went stale on its last allowed attempt will never be retried: make that visible as a failure.
  update public.job_runs
    set status = 'failed', finished_at = now(), detail = detail || '{"reason":"attempts_exhausted"}'::jsonb
    where job = v_job and status = 'running' and attempts >= public.report_job_max_attempts()
      and started_at < now() - interval '30 minutes';

  begin
    if to_regclass('vault.decrypted_secrets') is not null then
      select decrypted_secret into v_url from vault.decrypted_secrets where name = 'report_job_url';
      select decrypted_secret into v_key from vault.decrypted_secrets where name = 'report_job_key';
    end if;
  exception when others then
    v_url := null;
    v_key := null;
    v_vault_sqlstate := sqlstate;
  end;

  for f in select id, timezone from public.facilities order by id loop
    v_run := null;
    -- A bad timezone (facilities.timezone is free text, never validated against the IANA list) makes `at time zone`
    -- raise, before any job_runs row for this facility/period exists -- the catch-all below would then have nothing
    -- to mark 'failed', so the failure would be completely invisible. Catching it here, by name, keeps that visible
    -- in the function's own log instead of vanishing silently.
    if not exists (select 1 from pg_timezone_names where name = f.timezone) then
      raise warning 'run_report_job: facility % has an unrecognized timezone, skipped', f.id;
      continue;
    end if;
    -- One facility's problem never blocks the others.
    begin
      v_local_today := (now() at time zone f.timezone)::date;
      if p_cadence = 'daily' then
        v_start := v_local_today - 1;
        v_end := v_start;
      elsif p_cadence = 'weekly' then
        v_start := date_trunc('week', v_local_today)::date - 7;
        v_end := v_start + 6;
      else
        v_start := (date_trunc('month', v_local_today) - interval '1 month')::date;
        v_end := (date_trunc('month', v_local_today) - interval '1 day')::date;
      end if;

      if p_retry_only then
        -- Retry pass: restart only a failed or stale run that already exists; start nothing new. The list of recipients
        -- already emailed is kept so the retry skips them.
        update public.job_runs
          set status = 'running', attempts = attempts + 1, started_at = now(), finished_at = null,
              detail = jsonb_build_object('delivered', coalesce(detail -> 'delivered', '[]'::jsonb))
          where job = v_job and facility_id = f.id and period_start = v_start
            and public.report_run_retryable(status, started_at, finished_at, attempts)
        returning id, attempts into v_run, v_attempt;
        if v_run is null then
          continue;
        end if;
      end if;

      select count(*) into v_recipients
      from public.report_recipients where facility_id = f.id and cadence = p_cadence;

      if v_recipients = 0 and v_run is null then
        insert into public.job_runs (job, facility_id, period_start, period_end, status, detail, finished_at)
        values (v_job, f.id, v_start, v_end, 'skipped', '{"reason":"no_recipients"}', now())
        on conflict (job, facility_id, period_start) do nothing;
        continue;
      end if;

      -- The idempotency key: a second invocation for the same period finds the row and does nothing, unless the earlier
      -- attempt failed or went stale and is due for another try (see report_run_retryable).
      if v_run is null then
        insert into public.job_runs (job, facility_id, period_start, period_end, status, attempts)
        values (v_job, f.id, v_start, v_end, 'running', 1)
        on conflict (job, facility_id, period_start) do update
          set status = 'running', attempts = public.job_runs.attempts + 1, started_at = now(), finished_at = null,
              detail = jsonb_build_object('delivered', coalesce(public.job_runs.detail -> 'delivered', '[]'::jsonb))
          where public.report_run_retryable(
            public.job_runs.status, public.job_runs.started_at, public.job_runs.finished_at, public.job_runs.attempts)
        returning id, attempts into v_run, v_attempt;
        if v_run is null then
          continue; -- running (recently), succeeded, skipped, backing off or out of attempts for this period
        end if;
      end if;

      if v_url is null or v_key is null then
        update public.job_runs set status = 'failed', finished_at = now(),
          detail = detail || case when v_vault_sqlstate is null
            then '{"reason":"vault_secrets_missing"}'::jsonb
            else jsonb_build_object('reason', 'vault_read_failed', 'sqlstate', v_vault_sqlstate) end
        where id = v_run;
        continue;
      end if;

      -- The dispatch has its own block. If it raises, only the HTTP call is undone: the job_runs row written above stays,
      -- and is marked failed here. (In the facility-wide block below, a raise would roll the row back with it.)
      begin
        perform public.report_job_post(
          v_url, v_key,
          jsonb_build_object(
            'job_run_id', v_run, 'cadence', p_cadence, 'facility_id', f.id,
            'period_start', v_start, 'period_end', v_end, 'attempt', v_attempt));
        v_started := v_started + 1;
      exception when others then
        -- Only the SQLSTATE: a message can quote a URL or a key.
        update public.job_runs set status = 'failed', finished_at = now(),
          detail = detail || jsonb_build_object('reason', 'dispatch_failed', 'sqlstate', sqlstate)
        where id = v_run;
      end;
    exception when others then
      -- Anything else for this facility (period maths, a bad timezone). Only the SQLSTATE.
      if v_run is not null then
        update public.job_runs set status = 'failed', finished_at = now(),
          detail = detail || jsonb_build_object('reason', 'run_failed', 'sqlstate', sqlstate) where id = v_run;
      end if;
    end;
  end loop;

  return v_started;
end;
$$;
revoke all on function public.run_report_job(text, boolean) from public, anon, authenticated;

-- Schedules (UTC = IST - 5:30). Skipped, with a notice, where pg_cron does not exist.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.schedule('daily_report', '0 1 * * *', $c$ select public.run_report_job('daily') $c$);
    perform cron.schedule('weekly_report', '30 1 * * 1', $c$ select public.run_report_job('weekly') $c$);
    perform cron.schedule('monthly_report', '30 1 1 * *', $c$ select public.run_report_job('monthly') $c$);
    -- Hourly, at :15. Revives only failed or stale runs of the current period (see RECOVERY above).
    perform cron.schedule('report_retry', '15 * * * *',
      $c$ select public.run_report_job('daily', true), public.run_report_job('weekly', true), public.run_report_job('monthly', true) $c$);
  else
    raise notice '0017: pg_cron is not available here; the report jobs were NOT scheduled';
  end if;
end $$;
