-- 0018 (CLD-06 follow-up, OQ-73-style): the two fixes from Akanksha's non-blocking review on #78 (invalid
-- timezones, the 365/366-day boundary), shipped as CREATE OR REPLACE FUNCTION instead of edits to 0016/0017.
--
-- WHY A NEW MIGRATION, NOT AN EDIT TO 0016/0017 (Nikhil, review on #95). #78 (0169997) is already applied on the
-- staging project: `supabase db push` tracks applied migrations by version in schema_migrations and skips anything
-- already recorded there, regardless of whether the file's content changed afterward -- the whole reason a
-- migration is never edited after merge (README.md section 8). Editing 0016/0017 directly only changes what a
-- FRESH database gets (which is why `pnpm test:db`, which resets from scratch, showed the fixed behaviour and
-- looked green); it would never reach the already-migrated staging database at all. The actual fix has to be a new
-- migration that replaces the two functions' bodies, the same way any other post-merge bugfix to a function would.
--
-- Fix 1 (run_report_job): a facility with an unrecognized timezone (facilities.timezone is free text, never
-- validated) used to fail silently inside the generic per-facility catch-all exception handler, indistinguishable
-- from a genuine period-maths bug. Checked against pg_timezone_names up front now, with a named RAISE WARNING, so
-- it is visible without stopping other facilities in the same run. The check matches pg_timezone_names
-- case-insensitively and also accepts a pg_timezone_abbrevs entry, since `at time zone` itself accepts a full zone
-- name in any case (e.g. `asia/kolkata`) and a fixed-offset abbreviation (e.g. `IST`, `EST`) that an exact,
-- case-sensitive match against pg_timezone_names alone would have rejected (Akanksha's review on #95).
-- Fix 2 (report_data): the period-length check was `p_to - p_from > 366`, which let a 367-day span through even
-- though the function's own header comment says 366 days is the limit. Fixed to `> 365` (both endpoints count, so
-- a 365-day gap is a 366-day period -- a leap year's worth).

create or replace function public.run_report_job(p_cadence text, p_retry_only boolean default false) returns integer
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
    -- in the function's own log instead of vanishing silently. `at time zone` itself resolves a full zone name
    -- case-insensitively (so 'asia/kolkata' works the same as 'Asia/Kolkata') and also accepts a fixed-offset
    -- abbreviation (pg_timezone_abbrevs, e.g. 'IST', 'EST') that never appears in pg_timezone_names -- an exact,
    -- case-sensitive match against pg_timezone_names alone rejected both of those valid forms (Akanksha's review).
    if not exists (select 1 from pg_timezone_names where lower(name) = lower(f.timezone))
       and not exists (select 1 from pg_timezone_abbrevs where lower(abbrev) = lower(f.timezone)) then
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

create or replace function public.report_data(p_secret text, p_facility_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_name text;
  v_revenue jsonb;
  v_hourly jsonb;
begin
  if p_secret is null
     or not exists (
       select 1 from public.report_route_secret
       where secret_sha256 = sha256(convert_to(p_secret, 'UTF8'))
     )
  then
    raise exception 'report_data: not authorised' using errcode = '28000';
  end if;

  -- p_from and p_to both count, so a 365-day gap between them is a 366-day period inclusive (the longest a leap
  -- year can be); > 366 here let a 367-day period through, one more than the 366-day limit this function's own
  -- header comment states.
  if p_facility_id is null or p_from is null or p_to is null or p_from > p_to or p_to - p_from > 365 then
    raise exception 'report_data: invalid period' using errcode = '22023';
  end if;

  select name into v_name from public.facilities where id = p_facility_id;
  if not found then
    return null;
  end if;

  select jsonb_build_object(
    'cash_paise', coalesce(sum(cash_paise), 0)::bigint,
    'upi_paise', coalesce(sum(upi_paise), 0)::bigint,
    'pass_paise', coalesce(sum(pass_paise), 0)::bigint
  )
  into v_revenue
  from public.v_daily_kpis
  where facility_id = p_facility_id and local_date between p_from and p_to;

  select coalesce(jsonb_agg(
    jsonb_build_object('local_date', local_date, 'hour', hour, 'entries', entries, 'exits', exits)
    order by local_date, hour
  ), '[]'::jsonb)
  into v_hourly
  from public.v_hourly
  where facility_id = p_facility_id and local_date between p_from and p_to;

  return jsonb_build_object('facility_name', v_name, 'revenue', v_revenue, 'hourly', v_hourly);
end;
$$;
revoke all on function public.report_data(text, uuid, date, date) from public, anon, authenticated;
grant execute on function public.report_data(text, uuid, date, date) to anon;
