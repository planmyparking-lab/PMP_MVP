-- Hotfix for resolve_conflict() (0013_resolve_conflict.sql, merged as #83): `p_action not in (...)` evaluates to
-- NULL, not TRUE, when p_action is itself NULL, so the "unknown action" rejection was silently skipped for a NULL
-- input instead of raising a clean 22023 -- found by Akanksha while reviewing the same pattern in #84's
-- set_staff_pin(). This replaces the function with the one-line fix; nothing else about its behaviour changes.

create or replace function public.resolve_conflict(p_conflict_id uuid, p_action text, p_note text default null)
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
