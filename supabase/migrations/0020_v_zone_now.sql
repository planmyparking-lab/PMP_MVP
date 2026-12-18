-- 0020 (CLD-05, OQ-A7): v_zone_now. Read-only view over events and zones; no table, no function, no data change.
--
-- OQ-A7 (occupancy definition agreement between SYNC-04 and CLD-05) is NOT resolved by this migration. An earlier
-- version of this comment claimed it was, on the basis that both sides are implemented by the same person (Afzal) --
-- Akanksha's and Nikhil's PR #105 reviews correctly rejected that as sufficient evidence of agreement: CLD-05 remains
-- Akanksha's task (docs/team/README.md, the member sheets), and the occupancy definition becomes the Console's own
-- number, so her written sign-off is what actually resolves this, not a shared implementer. Tracked as OQ-86 in #109.
-- What this migration DOES claim, and can show directly: this view computes exactly what packages/sync-rules/src/
-- occupancy.ts computes for the same facts, with the server-side simplifications documented below, and T-CLD-05-U2
-- (the acceptance test requiring v_zone_now to equal occupancy.ts on shared fixtures) is covered by
-- supabase/tests/v_zone_now.test.sql, which ports occupancy.test.ts's scenarios -- Nikhil's review confirms this
-- reading matches occupancy.ts rule by rule. Akanksha's own agreement that this is the right definition is separate
-- from, and still needed on top of, that test passing.
--
-- WHY THIS IS SIMPLER THAN occupancy.ts. occupancy.ts runs on a single gate phone that has only a partial, possibly
-- stale view of the world (its own local events plus whatever open_sessions/closedSessions synced down last). That
-- is exactly why it takes openSessions, localEvents and closedSessions as three separate, possibly-overlapping
-- inputs it must de-duplicate and reconcile. This view runs inside Postgres against the one `events` table that is
-- already every device's merged, synced truth (CLAUDE.md: "The Console shows the merged truth regardless") -- there
-- is no second device's events to merge in separately, so there is no closedSessions equivalent here: an EXIT from
-- any device is already a row in `events` the moment it is ingested.
--
-- WHAT IS PORTED AS-IS from occupancy.ts:
--   - With a ZONE_COUNT baseline (the latest one, by device_time then highest id on a tie): count = baseline.counted
--     + sessions entered strictly after the baseline - sessions whose earliest known exit is strictly after the
--     baseline. At or before the baseline is already in the physical count, not counted again.
--   - Without a baseline: count = sessions with a known ENTRY and no known EXIT yet.
--   - A session's zone always comes from its first ENTRY. For the untested case of two ENTRY events for the same
--     session_id disagreeing on zone (a DUPLICATE_ENTRY conflict, flagged to a person by sync_conflicts either way),
--     this is NOT quite "ported as-is": occupancy.ts picks whichever ENTRY it happens to see first in local
--     iteration order (an artifact of one device's own event order, not a declared time rule), while this view picks
--     the earliest by (device_time, id) -- the same first-wins tie-break v_hourly/v_daily_kpis already use. Neither
--     occupancy.test.ts nor v_zone_now.test.sql has a scenario covering this specific disagreement, so the two are
--     not proven to agree there; in the ordinary (non-conflict) case there is only one ENTRY and no tie to break.
--   - A session's exit time is the EARLIEST EXIT event for that session_id; a second, later or duplicate EXIT does
--     not subtract a second vehicle (MIN(device_time) already gives this for free).
--   - An EXIT with no matching ENTRY (orphan) does not decrement anything (occupancy.ts: raises ORPHAN_EXIT but
--     still does not decrement; this view has no warnings channel, so only the "does not decrement" half applies --
--     see below).
--   - A displayed count is never negative (`greatest(..., 0)`); it is not clamped to capacity (over-capacity is a
--     real count, not an error -- occupancy.ts warns OVER_CAPACITY but still reports the true count).
--   - Future-tolerance guard (occupancy.ts FUTURE_TOLERANCE_MS, 5 minutes): any event whose device_time is more than
--     5 minutes ahead of the server's own now() is not trusted and is dropped before anything else runs, for every
--     event type (ENTRY, EXIT, ZONE_COUNT alike) -- a clock-skewed phone cannot inflate, deflate or fake-baseline a
--     zone's count. An event exactly 5 minutes ahead is accepted, matching occupancy.ts's `>` (not `>=`) comparison.
--
-- WHAT IS DELIBERATELY NOT PORTED (no column or mechanism exists here for it):
--   - occupancy.ts's `warnings` array (NEGATIVE, OVER_CAPACITY, STALE_BASELINE, ORPHAN_EXIT, FUTURE_EVENT_IGNORED).
--     Nothing in the Console (CON-04 occupancyBand.ts, CON-05) consumes per-zone warnings today; inventing a column
--     for them is scope no specification asks for. `as_of` is exposed (see columns below) so a future caller
--     can derive STALE_BASELINE itself (now() - as_of) without this view re-deciding a staleness threshold.
--   - occupancy.ts's MISSING_ZONE_CONFIG error. A view cannot return an error; an ENTRY payload naming a zone_id that
--     is not a real row in `zones` (data corruption -- zone_id is not a foreign key, since it lives inside payload
--     jsonb) simply contributes to no zone's count here. This is an accepted, undefined edge case, not a decision
--     anyone was asked to make.
--   - rawCount (the unclamped count). Nothing currently needs it; `occupied` (clamped at 0) is what occupancyBand.ts's
--     comment says this view supplies.
--
-- COLUMNS: v_zone_now(facility_id uuid, zone_id uuid, zone_name text, capacity integer, occupied integer,
-- as_of timestamptz) -- matching the contract in member-04-akanksha.md's CLD-05 spec and member-03-anamika.md's
-- CON-04 consumer contract (IC-07) exactly (Akanksha's PR #105 review: the first version of this view used
-- count/baseline_at and had no zone_name column at all).
-- One row per zone that exists in `zones`, always (even a zone with zero vehicles and no baseline reads occupied 0,
-- as_of null) -- unlike v_hourly/v_daily_kpis, which produce no row for an inactive period, a zone is a
-- configured, persistent thing, not a period, so "no data yet" is a real zero, not a missing row.
--
-- NO FACILITY-TIMEZONE DEPENDENCY. Unlike v_hourly/v_daily_kpis, occupancy is instantaneous, not calendar-bucketed:
-- occupancy.ts's `now` is a single UTC instant, not a local date. This view therefore does not join `facilities` at
-- all and cannot be broken by an invalid timezone name.
--
-- RLS. security_invoker = true: the caller's own RLS applies. Unlike 0009 (written before 0010 existed), the needed
-- select policies (zones_select, events_select, both in 0010_rls.sql) are already on `main`, so this view is usable
-- by an authenticated owner/manager as soon as it is deployed -- no further migration is required for read access.
--
-- PERFORMANCE. events_facility_device_time_idx (0003) does not help here: zone_id lives inside payload jsonb, not a
-- column, so the only pre-existing index cannot narrow a ZONE_COUNT/ENTRY/EXIT lookup. The partial index below lets
-- Postgres find the few rows of each relevant type for a facility without scanning every PAYMENT/OVERRIDE/SHIFT_*
-- row too. facility_id is carried through session_zone_stats (grouped by facility_id, zone_id, not zone_id alone) so
-- a caller's `where facility_id = X` has a column to match against at every join step, not just at the final zones
-- scan. This WAS benchmarked once a local Docker daemon became available: EXPLAIN ANALYZE against a seeded
-- ~120k-row local database (3 facilities) showed 159ms with a full Seq Scan over every facility's events, because
-- the facility_id column alone does not make Postgres push the predicate into a twice-read CTE (see the NOT
-- MATERIALIZED hints below) -- with that fixed, the same query ran in 0.38ms using an Index Scan on this index.
-- Not yet re-measured under 0009's own k6 load scenario (docs/integrations/cld-05-kpi-views.md section 5); that
-- gap is still real, the same honesty 0009's own unresolved OQ-56 already asks for.
create index events_zone_occupancy_idx on public.events (facility_id, type, device_time)
  where type in ('ENTRY', 'EXIT', 'ZONE_COUNT');

create view public.v_zone_now with (security_invoker = true) as
with usable_events as not materialized (
  -- Future-tolerance guard, applied uniformly to every event type this view reads (see header). NOT MATERIALIZED:
  -- this CTE is read by both `sessions` and `baselines` below, so Postgres would otherwise materialize it once,
  -- which blocks it from inlining a caller's `where facility_id = X` into this scan at all -- confirmed by
  -- EXPLAIN ANALYZE against a seeded 114k-row local database: without this hint, every call Seq Scans every
  -- facility's events, and the partial index below is never touched, regardless of the facility_id column being
  -- threaded through every CTE (the column alone does not make Postgres push the predicate). With this hint, the
  -- planner inlines a copy per consumer and propagates the equality through the facility_id-keyed GROUP BYs and
  -- joins below, turning the plan into an Index Scan on events_zone_occupancy_idx for the one requested facility.
  select *
  from public.events
  where device_time <= now() + interval '5 minutes'
),
sessions as (
  -- One row per session with a known ENTRY: its zone (from the first ENTRY, by device_time then id) and the
  -- earliest known EXIT, if any. A session with only EXIT events (no ENTRY at all -- an orphan) is dropped by the
  -- `having` clause: it has no known zone, so it cannot affect any zone's count, matching occupancy.ts exactly.
  select e.facility_id,
         e.session_id,
         (array_agg(e.payload ->> 'zone_id' order by e.device_time, e.id)
            filter (where e.type = 'ENTRY'))[1]::uuid as zone_id,
         min(e.device_time) filter (where e.type = 'ENTRY') as entry_time,
         min(e.device_time) filter (where e.type = 'EXIT') as exit_time
  from usable_events e
  where e.type in ('ENTRY', 'EXIT')
  group by e.facility_id, e.session_id
  having bool_or(e.type = 'ENTRY')
),
baselines as not materialized (
  -- Latest ZONE_COUNT per zone: latest device_time, then highest id on a tie (mirrors occupancy.ts's baseline
  -- selection: `t > have.time || (t === have.time && c.id > have.id)` picks the latest, breaking a tie toward the
  -- larger id -- the same "smaller id is earlier" convention v_hourly/v_daily_kpis already use for first-wins).
  -- facility_id is carried through (ZONE_COUNT's own facility_id, not derived from zone_id) so a caller's
  -- facility_id filter has a column to match at this step too, not only at the final join to `zones` (see the
  -- PERFORMANCE note above the view). NOT MATERIALIZED: this CTE is itself read twice below (directly, and inside
  -- session_zone_stats), which would otherwise block the facility_id pushdown from reaching this far in, same
  -- reasoning as usable_events above -- confirmed by the same EXPLAIN ANALYZE run.
  select distinct on (facility_id, zone_id)
         facility_id, zone_id, counted, device_time as baseline_at
  from (
    select facility_id,
           (payload ->> 'zone_id')::uuid as zone_id,
           (payload ->> 'counted')::integer as counted,
           device_time,
           id
    from usable_events
    where type = 'ZONE_COUNT'
  ) c
  order by facility_id, zone_id, device_time desc, id desc
),
-- Per-(facility, zone) session facts. Grouped by facility_id and zone_id together, not zone_id alone, so a
-- facility_id filter on the final query has a matching column here too (see the PERFORMANCE note above the view).
session_zone_stats as (
  select s.facility_id,
         s.zone_id,
         count(*) filter (where b.baseline_at is not null and s.entry_time > b.baseline_at)
           as entered_since_baseline,
         count(*) filter (where b.baseline_at is not null and s.exit_time is not null
                             and s.exit_time > b.baseline_at)
           as exited_since_baseline,
         count(*) filter (where s.exit_time is null) as open_now
  from sessions s
  left join baselines b on b.facility_id = s.facility_id and b.zone_id = s.zone_id
  group by s.facility_id, s.zone_id
)
select z.facility_id,
       z.id as zone_id,
       z.name as zone_name,
       z.capacity,
       -- Cast to integer: count(*) filter(...) (entered_since_baseline, exited_since_baseline, open_now) is bigint,
       -- which would otherwise make this column bigint too, contradicting the documented column contract above and
       -- pgTAP's strict column-type matching in results_eq (caught by v_zone_now.test.sql's first assertion).
       greatest(
         case when b.baseline_at is not null
              then b.counted + coalesce(zs.entered_since_baseline, 0) - coalesce(zs.exited_since_baseline, 0)
              else coalesce(zs.open_now, 0)
         end,
         0)::integer as occupied,
       -- as_of: the latest ZONE_COUNT baseline's own device_time, same value the column was called baseline_at
       -- before this rename (OQ-A7 contract fix). It is null whenever a zone has no baseline yet -- open question:
       -- CON-04's "as of" label (member-03-anamika.md line 113) may want this to always carry a freshness value
       -- (e.g. the latest contributing event's device_time) rather than null in that case; not changed here without
       -- confirmation (OQ-81, docs/team/open-questions-and-assumptions.md).
       b.baseline_at as as_of
from public.zones z
left join baselines b on b.facility_id = z.facility_id and b.zone_id = z.id
left join session_zone_stats zs on zs.facility_id = z.facility_id and zs.zone_id = z.id;

-- ACCESS. Same grant shape as 0009's v_hourly/v_daily_kpis: `to authenticated`, with per-row visibility left entirely
-- to the caller's own RLS through security_invoker (no policy here widens access). This is a Console-only view by
-- design (member-03-anamika.md: CON-04 reads it as owner or manager) -- a gate device is not an intended caller.
-- A device happens to pass the `authenticated` grant and zones' own RLS (0010_rls.sql: `zones_select` allows a
-- device to read its own facility's zones), but `events_select` is owner/manager only (devices read no events,
-- OQ-58's fail-closed decision), so a device query would not be denied -- it would silently return every zone with
-- occupied 0, as_of null, since the events-derived CTEs return nothing for it. Flagged by Akanksha's PR #105 review
-- ("device access"); documented here rather than changed, since narrowing the grant or RLS is a policy decision on
-- a shared migration, not something to do unilaterally.
revoke all on table public.v_zone_now from public, anon, authenticated;
grant select on table public.v_zone_now to authenticated;
