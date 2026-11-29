-- 0013 (OQ-49, CON-07): resolve_conflict() is the only path from an open conflict to a closed one. 0007 deliberately
-- left this undecided ("no resolve_conflict() function and no change to sync_conflicts.status... belong to
-- resolve_conflict(), not to this file"). Signature and per-type action rules follow
-- docs/integrations/console-backend-handoffs.md section 1, already agreed with Anamika.
--
-- OQ-49 decision: ADD_NOTE is commentary only and never changes sync_conflicts.status -- a conflict can carry any
-- number of notes while still OPEN (this is what stops "a note can accidentally hide an unresolved conflict", the
-- risk OQ-49 named). KEEP_FIRST, KEEP_SECOND, MARK_AS_TEST_ENTRY and ACKNOWLEDGE are the only closing actions: each
-- sets status to RESOLVED, resolved_by to the caller and resolved_at to now(), exactly once. A closing action on an
-- already-resolved conflict is rejected (the "second manager" case from the CON-07 sheet, section 6); ADD_NOTE is
-- always allowed regardless of status, since adding context later is harmless and should never itself fail.
--
-- Per-type action rules (console-backend-handoffs.md, unchanged by this decision):
--   DUPLICATE_EXIT, ORPHAN_EXIT, DUPLICATE_ENTRY: KEEP_FIRST, KEEP_SECOND, MARK_AS_TEST_ENTRY, ADD_NOTE.
--   CLOCK_SKEW: ADD_NOTE, ACKNOWLEDGE only.
-- What KEEP_FIRST/KEEP_SECOND change in the reporting views, and what "first"/"second" mean for ORPHAN_EXIT's
-- single-event conflicts and for DUPLICATE_ENTRY's not-necessarily-chronological event_ids order, is OQ-55, not this
-- migration: this function only records the caller's decision in conflict_resolutions and flips sync_conflicts'
-- status; it never reads or writes events, open_sessions or any KPI view.

-- The function below is now the only write path for conflict_resolutions (security definer, bypassing RLS
-- internally after its own checks). The direct-insert policy from 0007 is dropped: a raw insert through it could
-- record a "resolution" (even a closing one) without ever updating sync_conflicts.status, which is exactly the
-- inconsistency OQ-49 exists to prevent. Nothing used this policy: CON-07's Console actions were built to call this
-- function and were disabled in the UI until it existed.
drop policy conflict_resolutions_insert on public.conflict_resolutions;

create function public.resolve_conflict(p_conflict_id uuid, p_action text, p_note text default null)
    returns public.conflict_resolutions
    language plpgsql
    security definer
    set search_path = pg_catalog, public, pg_temp
as $$
declare
    v_conflict public.sync_conflicts%rowtype;
    v_closing constant boolean := p_action <> 'ADD_NOTE';
    v_row public.conflict_resolutions%rowtype;
begin
    if auth.uid() is null then
        raise exception 'not authenticated' using errcode = '28000';
    end if;
    if p_action is null or p_action not in ('KEEP_FIRST', 'KEEP_SECOND', 'MARK_AS_TEST_ENTRY', 'ADD_NOTE', 'ACKNOWLEDGE') then
        raise exception 'unknown action %', p_action using errcode = '22023';
    end if;

    -- Locks the conflict row so two concurrent resolve_conflict() calls for the same conflict serialise: the second
    -- to acquire the lock sees the first's status change before deciding whether it is still OPEN (below).
    select * into v_conflict from public.sync_conflicts where id = p_conflict_id for update;
    if not found then
        raise exception 'conflict not found' using errcode = 'P0002';
    end if;
    if not public.is_member(v_conflict.facility_id, array['owner', 'manager']) then
        raise exception 'permission denied' using errcode = '42501';
    end if;

    if v_conflict.type = 'CLOCK_SKEW' then
        if p_action not in ('ADD_NOTE', 'ACKNOWLEDGE') then
            raise exception 'action % is not allowed for CLOCK_SKEW', p_action using errcode = '22023';
        end if;
    elsif p_action = 'ACKNOWLEDGE' then
        raise exception 'ACKNOWLEDGE is only for CLOCK_SKEW' using errcode = '22023';
    end if;

    if v_closing and v_conflict.status <> 'OPEN' then
        raise exception 'conflict already resolved' using errcode = '55000';
    end if;

    -- The ADD_NOTE-must-not-be-blank rule is enforced by conflict_resolutions' own check constraint (0007).
    insert into public.conflict_resolutions (conflict_id, action, note, resolved_by)
    values (p_conflict_id, p_action, p_note, auth.uid())
    returning * into v_row;

    if v_closing then
        update public.sync_conflicts
            set status = 'RESOLVED', resolved_by = auth.uid(), resolved_at = now()
            where id = p_conflict_id;
    end if;

    return v_row;
end;
$$;

revoke all on function public.resolve_conflict(uuid, text, text) from public, anon;
grant execute on function public.resolve_conflict(uuid, text, text) to authenticated;
