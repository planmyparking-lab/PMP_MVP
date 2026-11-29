-- 0015 (OQ-74, IC-06, CON-02): set_staff_pin() is the only path to a guard's pin_hash/pin_salt. 0010_rls.sql already
-- revoked UPDATE on those two columns from every application role for exactly this reason ("a PIN only set ... by a
-- security definer function such as set_staff_pin (IC-06, not written yet; OQ-58 item 8)").
--
-- Decision (OQ-74): PBKDF2-HMAC-SHA256, 100 000 iterations, a fresh random 16-byte salt per PIN, a 32-byte derived
-- key, both stored as lowercase hex. Why this and not bcrypt (pgcrypto's crypt()/gen_salt('bf', ...), already used
-- elsewhere in this project for the demo owner password):
--   - The Gate app verifies a PIN OFFLINE, on the phone, from a row `staff_for_device` already exposes to the
--     enrolled device (pin_hash, pin_salt, 0010_rls.sql). Whatever scheme set_staff_pin() uses here, the Gate app
--     must reimplement identically in JavaScript/React Native with no native dependency, which PBKDF2-HMAC-SHA256
--     is practical for and bcrypt is not (Gate app verifier: `apps/gate/src/auth/pinAuth.ts`, pull request #87,
--     open and under review as of this migration -- not built by this migration itself).
--   - It matches the format supabase/seed/generate.mjs's demo data: both derive the key from the salt's raw bytes
--     (hex-decoded, not the hex string itself) and store a bare hex hash with no algorithm prefix, so demo and real
--     data need no reconciliation.
--   - A guard PIN is 4 to 6 digits (10,000 to 1,000,000 possible values, apps/console/src/lib/pinPolicy.ts) -- no
--     hash work factor meaningfully slows an offline attacker who already has pin_hash and pin_salt; brute-forcing
--     the whole keyspace is fast regardless of iteration count in any range practical for a device to compute. The
--     real protection is that pin_hash/pin_salt are never exposed to any role except the enrolled device itself
--     (0010_rls.sql), plus rate-limiting a guard's failed PIN attempts (Gate app, not built here). 100 000
--     iterations is chosen for some added cost against a database compromise, bounded by what a cheap Android phone
--     can compute in pure JavaScript without a noticeable delay on every sign-in.
-- Both functions below are internal building blocks, never granted to any application role directly.
--
-- Dependency: pgcrypto must already be installed, in the `extensions` schema specifically (extensions.hmac(...),
-- extensions.gen_random_bytes(...) below), not just the database generally. This is Supabase's own convention for
-- where pgcrypto lives on a real hosted project (confirmed via `select extname, extnamespace::regnamespace from
-- pg_extension`) and matches supabase/seed/generate.mjs's existing extensions.crypt/extensions.gen_salt usage.
-- CI's plain Postgres has neither the schema nor the extension by default; scripts/test-db-ci.mjs creates both
-- before applying migrations (`create schema if not exists extensions; create extension if not exists pgcrypto
-- with schema extensions;`), and `postgresql-contrib-16` is installed in .github/workflows/ci.yml for the
-- pgcrypto shared library itself.

-- Pure PBKDF2-HMAC-SHA256 (RFC 8018), built from pgcrypto's hmac() since pgcrypto has no pbkdf2() of its own.
-- bytea has no built-in bitwise XOR in Postgres (only bit/varbit do), hence the byte-by-byte helper.
create function public.bytea_xor(a bytea, b bytea) returns bytea
    language plpgsql
    immutable
    set search_path = pg_catalog, public, pg_temp
as $$
declare
    result bytea := a;
    i int;
begin
    if length(a) <> length(b) then
        raise exception 'bytea_xor: operands must be the same length';
    end if;
    for i in 0 .. length(a) - 1 loop
        result := set_byte(result, i, get_byte(a, i) # get_byte(b, i));
    end loop;
    return result;
end;
$$;
revoke all on function public.bytea_xor(bytea, bytea) from public, anon, authenticated;

create function public.pbkdf2_hmac_sha256(p_password text, p_salt bytea, p_iterations int, p_key_length int)
    returns bytea
    language plpgsql
    immutable
    set search_path = pg_catalog, public, pg_temp
as $$
declare
    h_len constant int := 32; -- SHA-256 output size in bytes
    l int := ceil(p_key_length::numeric / h_len);
    dk bytea := ''::bytea;
    u bytea;
    t bytea;
    block_index int;
    iter int;
    pw bytea := convert_to(p_password, 'UTF8');
begin
    if p_iterations < 1 then
        raise exception 'pbkdf2_hmac_sha256: iterations must be at least 1' using errcode = '22023';
    end if;
    if p_key_length < 1 then
        raise exception 'pbkdf2_hmac_sha256: key_length must be at least 1' using errcode = '22023';
    end if;
    for block_index in 1 .. l loop
        -- U_1 = HMAC(password, salt || INT_32BE(block_index)); int4send() is the 4-byte big-endian form RFC 8018 asks for.
        u := extensions.hmac(p_salt || int4send(block_index), pw, 'sha256');
        t := u;
        for iter in 2 .. p_iterations loop
            u := extensions.hmac(u, pw, 'sha256');
            t := public.bytea_xor(t, u);
        end loop;
        dk := dk || t;
    end loop;
    return substr(dk, 1, p_key_length);
end;
$$;
revoke all on function public.pbkdf2_hmac_sha256(text, bytea, int, int) from public, anon, authenticated;

create function public.set_staff_pin(p_staff_id uuid, p_pin text) returns void
    language plpgsql
    security definer
    set search_path = pg_catalog, public, pg_temp
as $$
declare
    v_facility_id uuid;
    v_digits int[];
    v_salt bytea;
    v_hash bytea;
begin
    if auth.uid() is null then
        raise exception 'not authenticated' using errcode = '28000';
    end if;

    -- Mirrors apps/console/src/lib/pinPolicy.ts exactly, so the server never trusts client-side validation alone.
    if p_pin is null or p_pin !~ '^[0-9]{4,6}$' then
        raise exception 'PIN must be 4 to 6 digits' using errcode = '22023';
    end if;
    if p_pin ~ '^(.)\1+$' then
        raise exception 'PIN cannot repeat one digit' using errcode = '22023';
    end if;
    if length(p_pin) = 4 then
        v_digits := array[substr(p_pin, 1, 1)::int, substr(p_pin, 2, 1)::int,
                           substr(p_pin, 3, 1)::int, substr(p_pin, 4, 1)::int];
        if (v_digits[2] - v_digits[1] = 1 and v_digits[3] - v_digits[2] = 1 and v_digits[4] - v_digits[3] = 1)
           or (v_digits[2] - v_digits[1] = -1 and v_digits[3] - v_digits[2] = -1 and v_digits[4] - v_digits[3] = -1)
        then
            raise exception 'PIN cannot be a simple run such as 1234 or 4321' using errcode = '22023';
        end if;
    end if;

    select facility_id into v_facility_id from public.staff where id = p_staff_id;
    if not found then
        raise exception 'staff not found' using errcode = 'P0002';
    end if;
    if not public.is_member(v_facility_id, array['owner', 'manager']) then
        raise exception 'permission denied' using errcode = '42501';
    end if;

    v_salt := extensions.gen_random_bytes(16);
    v_hash := public.pbkdf2_hmac_sha256(p_pin, v_salt, 100000, 32);

    update public.staff
        set pin_hash = encode(v_hash, 'hex'), pin_salt = encode(v_salt, 'hex')
        where id = p_staff_id;
end;
$$;

revoke all on function public.set_staff_pin(uuid, text) from public, anon;
grant execute on function public.set_staff_pin(uuid, text) to authenticated;
