-- 0020 (CLD-03, IC-05): device enrollment. Two building blocks for the `enroll_device` Edge Function
-- (supabase/functions/enroll_device/, not written by this migration -- it needs the Supabase Auth admin API,
-- which plain SQL cannot call) plus the Console-side code generator.
--
-- Decisions made with Akanksha before writing this (design review on CLD-03, Dec 2026):
--
-- 1. Code format: reuses the existing `enrollment_codes` table and RLS from 0002/0010 unchanged. The plaintext
--    code is 12 lowercase hex characters (6 random bytes via pgcrypto's gen_random_bytes, already a dependency
--    since 0015), which is a subset of the Gate app's accepted charset (apps/gate/app/(auth)/enroll.tsx:
--    `ENROLL_CODE = /^[A-Za-z0-9._:-]+$/`), so no second code format is introduced.
--
-- 2. Partial-failure safety: `claim_enrollment_code()` below is the only way to move a code from "outstanding" to
--    "being redeemed". It is service-role only -- a device has no session yet when redeeming a code, so it cannot
--    go through RLS at all, and only the Edge Function's service-role key can call it. A claim reserves the code
--    for 30 seconds (`reserved_at`) rather than burning it immediately: creating the Auth user and inserting the
--    `devices` row happen in the Edge Function, outside any single SQL transaction (the Auth admin API is a
--    separate HTTP service), so a failure between those two steps must not permanently burn a valid code. The
--    Edge Function marks the code `used_at` only after both steps succeed; on failure it releases the reservation
--    immediately (`reserved_at = null`) so a retry does not wait out the 30 seconds. If the function crashes before
--    reaching either path, the reservation lapses on its own after 30 seconds -- no cleanup job is needed for the
--    code side. (The Auth-user side of a partial failure -- an orphaned `auth.users` row with no matching
--    `devices` row -- is the Edge Function's concern, not this migration's: see its own comments.)
--
-- 3. Attempt counting is two separate mechanisms, deliberately not one column serving both:
--      - A wrong *guess* at a code never matches any row by hash, so there is nothing in this table to attach it
--        to. Brute-forcing the code space is caught only by a per-IP limiter in the Edge Function itself (keyed
--        by a trusted client-IP source, not a blindly-trusted forwarded header), never by this migration.
--      - `attempt_count` here counts repeated calls against a code that *was* found by hash but could not be
--        claimed for any reason (already used, expired, mid-claim by a concurrent call, or already over the
--        cap) -- bounding how many times one correctly-identified code can be hammered (replay, or a code an
--        attacker obtained verbatim) independent of the IP it comes from. After 5 such calls the code stops being
--        claimable even if it is otherwise still valid (T-CLD-03-N5), matching the member sheet's "after 5
--        attempts the correct code also fails".
--
-- 4. Auth user claims: the created `auth.users` row must carry `app_metadata = {"role": "device", "device_id":
--    "<devices.id>", "facility_id": "<devices.facility_id>"}` exactly -- this is not decided here, it is already
--    load-bearing: `device_facility()` (0010_rls.sql) reads precisely those three claims against the `devices`
--    row. No `org_id` claim is needed; `device_facility()` never reads one.
--
-- 5. Device email domain: `device.parkos.internal` (Edge Function constant, not stored here) -- an address that
--    cannot resolve or receive real mail, chosen so a leaked value is inert. Not yet validated against a live
--    Supabase Auth project (this repository's local stack has no Edge runtime to test against; see
--    supabase/functions/enroll_device/README.md).

alter table public.enrollment_codes
  add column attempt_count int not null default 0,
  add column reserved_at timestamptz;

comment on column public.enrollment_codes.attempt_count is
  'Claim attempts against this specific code once found by hash (see 0020 migration comment, point 3). Not a brute-force guess counter -- a wrong guess never matches a row.';
comment on column public.enrollment_codes.reserved_at is
  'Set by claim_enrollment_code() while the Edge Function is mid-redemption; cleared on failure or after 30s so a crashed attempt does not strand the code.';

-- Atomically moves one enrollment_codes row from "outstanding" to "claimed by this call", or returns null if the
-- code cannot be claimed right now for any reason (not found, used, expired, over the attempt cap, or currently
-- reserved by another call). The single UPDATE below is the entire race-safety story: two concurrent calls with
-- the same code_hash cannot both have their UPDATE match, because the second one only runs after the first
-- commits (ordinary row-lock behaviour), by which point reserved_at is already set and its own WHERE clause no
-- longer matches.
create function public.claim_enrollment_code(p_code_hash text) returns public.enrollment_codes
    language plpgsql
    security definer
    set search_path = pg_catalog, public, pg_temp
as $$
declare
    v_claimed public.enrollment_codes%rowtype;
begin
    -- Counts toward the 5-attempt cap regardless of whether the claim below succeeds (point 3 above): a doomed
    -- claim (already used, expired, or lost the race) still used up one legitimate attempt against this code.
    update public.enrollment_codes
        set attempt_count = attempt_count + 1
        where code_hash = p_code_hash;

    update public.enrollment_codes
        set reserved_at = now()
        where code_hash = p_code_hash
          and used_at is null
          and expires_at > now()
          and attempt_count <= 5
          and (reserved_at is null or reserved_at <= now() - interval '30 seconds')
        returning * into v_claimed;

    if not found then
        return null;
    end if;
    return v_claimed;
end;
$$;

revoke all on function public.claim_enrollment_code(text) from public, anon, authenticated;
-- No grant to authenticated or anon: only the service-role key (the Edge Function) calls this. A device has no
-- session yet when redeeming a code, and an authenticated manager has no business calling it at all.

-- Console-side code generator (CON-* UI, apps/console/src/components/DevicesView.tsx already calls out this
-- exact function name as the missing piece). Returns the plaintext code once; only its hash is ever stored.
create function public.create_enrollment_code(p_facility_id uuid) returns table (code text, expires_at timestamptz)
    language plpgsql
    security definer
    set search_path = pg_catalog, public, pg_temp
as $$
declare
    v_code text;
    v_expires_at timestamptz := now() + interval '10 minutes';
begin
    if not public.is_member(p_facility_id, array['owner', 'manager']) then
        raise exception 'permission denied' using errcode = '42501';
    end if;

    v_code := encode(extensions.gen_random_bytes(6), 'hex'); -- 12 lowercase hex chars; within the Gate app's ENROLL_CODE charset

    insert into public.enrollment_codes (code_hash, facility_id, created_by, expires_at)
        values (encode(extensions.digest(v_code, 'sha256'), 'hex'), p_facility_id, auth.uid(), v_expires_at);

    return query select v_code, v_expires_at;
end;
$$;

revoke all on function public.create_enrollment_code(uuid) from public, anon;
grant execute on function public.create_enrollment_code(uuid) to authenticated;

-- Per-IP brute-force guard for the Edge Function (point 3 above). Keyed by a hash of the client IP, never the
-- raw address, so a compromise of this table does not hand out a reusable list of real IPs. service_role only
-- (no policy is granted to anon/authenticated; the Edge Function is the only caller, same as devices/
-- enrollment_codes writes).
create table public.enrollment_ip_attempts (
  ip_hash text primary key,
  window_start timestamptz not null default now(),
  attempt_count int not null default 0
);

alter table public.enrollment_ip_attempts enable row level security;
revoke all on table public.enrollment_ip_attempts from anon, authenticated;

-- Atomically records one attempt from an IP and reports whether it is still within the limit, in a single
-- INSERT ... ON CONFLICT statement -- same race-safety story as claim_enrollment_code above (one row-lock,
-- not a read-then-write from the caller). Akanksha's PR #106 review flagged the original Edge-Function-side
-- get-then-upsert as a TOCTOU race: two concurrent requests from the same IP could both read attempt_count=4,
-- both compute 5, and both write 5, silently admitting more than p_limit attempts. Doing the read-modify-write
-- as one statement here closes that race.
create function public.record_enrollment_attempt(p_ip_hash text, p_window_ms bigint, p_limit int)
returns boolean
    language plpgsql
    security definer
    set search_path = pg_catalog, public, pg_temp
as $$
declare
    v_attempt_count int;
begin
    insert into public.enrollment_ip_attempts (ip_hash, window_start, attempt_count)
        values (p_ip_hash, now(), 1)
    on conflict (ip_hash) do update
        set window_start = case
              when public.enrollment_ip_attempts.window_start <= now() - make_interval(secs => p_window_ms / 1000.0)
                then now()
              else public.enrollment_ip_attempts.window_start
            end,
            attempt_count = case
              when public.enrollment_ip_attempts.window_start <= now() - make_interval(secs => p_window_ms / 1000.0)
                then 1
              else public.enrollment_ip_attempts.attempt_count + 1
            end
    returning attempt_count into v_attempt_count;
    return v_attempt_count <= p_limit;
end;
$$;

revoke all on function public.record_enrollment_attempt(text, bigint, int) from public, anon, authenticated;
-- No grant to authenticated or anon: only the service-role key (the Edge Function) calls this, same as
-- claim_enrollment_code above.
