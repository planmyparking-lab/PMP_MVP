-- pgTAP tests for migration 0014_set_staff_pin.sql (OQ-74, IC-06, CON-02). Run with `pnpm test:db`.
-- PBKDF2-HMAC-SHA256 test vectors below were computed independently with Node's crypto.pbkdf2Sync (sha256), not
-- copied from memory, to avoid asserting against a misremembered hex string.
begin;
select plan(26);

-- pbkdf2_hmac_sha256: known-answer tests -----------------------------------------------------------------------
select is(encode(public.pbkdf2_hmac_sha256('password', convert_to('salt', 'UTF8'), 1, 32), 'hex'),
  '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b'::text, 'PBKDF2 vector: 1 iteration');
select is(encode(public.pbkdf2_hmac_sha256('password', convert_to('salt', 'UTF8'), 2, 32), 'hex'),
  'ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43'::text, 'PBKDF2 vector: 2 iterations');
select is(encode(public.pbkdf2_hmac_sha256('password', convert_to('salt', 'UTF8'), 4096, 32), 'hex'),
  'c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a'::text, 'PBKDF2 vector: 4096 iterations');
select is(encode(public.pbkdf2_hmac_sha256('1234', convert_to('abc', 'UTF8'), 10, 32), 'hex'),
  '47077125208fd83de057de0b010b9fc628514f161567374b062772f859f14310'::text, 'PBKDF2 vector: short numeric PIN-shaped input');
select is(length(public.pbkdf2_hmac_sha256('x', convert_to('y', 'UTF8'), 1, 32)), 32,
  'the derived key is truncated to the requested length');
select throws_ok($$select public.pbkdf2_hmac_sha256('x', convert_to('y', 'UTF8'), 0, 32)$$, '22023', null,
  'pbkdf2_hmac_sha256 rejects zero iterations');

-- bytea_xor -------------------------------------------------------------------------------------------------------
select is(public.bytea_xor('\x0f0f'::bytea, '\xff00'::bytea), '\xf00f'::bytea, 'bytea_xor is a byte-wise XOR');
select throws_ok($$select public.bytea_xor('\xff'::bytea, '\xffff'::bytea)$$, 'P0001', null,
  'bytea_xor rejects mismatched lengths');

-- privileges --------------------------------------------------------------------------------------------------
select is(has_function_privilege('authenticated', 'public.pbkdf2_hmac_sha256(text,bytea,int,int)', 'EXECUTE'), false,
  'pbkdf2_hmac_sha256 is an internal helper, not callable by any application role');
select is(has_function_privilege('anon', 'public.set_staff_pin(uuid,text)', 'EXECUTE'), false,
  'anon cannot call set_staff_pin');
select is(has_function_privilege('authenticated', 'public.set_staff_pin(uuid,text)', 'EXECUTE'), true,
  'authenticated can call set_staff_pin');
select is((select count(*) from information_schema.column_privileges
           where table_name = 'staff' and column_name in ('pin_hash', 'pin_salt') and grantee = 'authenticated'),
  0::bigint, 'no application role can read or write pin_hash/pin_salt directly (0010_rls.sql)');

-- fixtures ------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000f001', 'owner@test.invalid'),
  ('00000000-0000-0000-0000-00000000f002', 'manager@test.invalid'),
  ('00000000-0000-0000-0000-00000000f003', 'stranger@test.invalid'),
  ('00000000-0000-0000-0000-00000000f004', 'other-manager@test.invalid');
insert into public.organizations (id, name) values
  ('00000000-0000-0000-0000-00000000a000', 'Org A'),
  ('00000000-0000-0000-0000-00000000b000', 'Org B');
insert into public.facilities (id, org_id, name, timezone, slot_count) values
  ('00000000-0000-0000-0000-00000000a001', '00000000-0000-0000-0000-00000000a000', 'A1', 'Asia/Kolkata', 10),
  ('00000000-0000-0000-0000-00000000b001', '00000000-0000-0000-0000-00000000b000', 'B1', 'Asia/Kolkata', 10);
insert into public.memberships (user_id, org_id, facility_id, role) values
  ('00000000-0000-0000-0000-00000000f001', '00000000-0000-0000-0000-00000000a000', null, 'owner'),
  ('00000000-0000-0000-0000-00000000f002', '00000000-0000-0000-0000-00000000a000', '00000000-0000-0000-0000-00000000a001', 'manager'),
  ('00000000-0000-0000-0000-00000000f004', '00000000-0000-0000-0000-00000000b000', '00000000-0000-0000-0000-00000000b001', 'manager');
insert into public.staff (id, facility_id, name, pin_hash, pin_salt) values
  ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-00000000a001', 'Guard 1', 'placeholder', 'placeholder');

create function pg_temp.as_manager() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f002","role":"authenticated"}', true);
  set local role authenticated $$;
create function pg_temp.as_stranger() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f003","role":"authenticated"}', true);
  set local role authenticated $$;
create function pg_temp.as_other_facility_manager() returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f004","role":"authenticated"}', true);
  set local role authenticated $$;

-- PIN validation, mirroring apps/console/src/lib/pinPolicy.ts -----------------------------------------------------
select pg_temp.as_manager();
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '12a4')$$, '22023', null,
  'a non-digit PIN is rejected');
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '123')$$, '22023', null,
  'a 3-digit PIN is rejected (too short)');
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '1234567')$$, '22023', null,
  'a 7-digit PIN is rejected (too long)');
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', null)$$, '22023', null,
  'a null PIN is rejected cleanly, not an unhandled crash deeper in the function');
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '1111')$$, '22023', null,
  'a PIN that repeats one digit is rejected');
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '1234')$$, '22023', null,
  'an ascending 4-digit run is rejected');
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '4321')$$, '22023', null,
  'a descending 4-digit run is rejected');
select lives_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '12345')$$,
  'a 5-digit ascending run is allowed (the sequential check is 4-digit-only, matching pinPolicy.ts)');

-- end-to-end: the stored hash actually matches the PIN, with a fresh salt each time ---------------------------
select lives_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '7319')$$,
  'a manager sets a valid PIN for their own facility''s guard');
reset role;
-- pin_hash/pin_salt are not readable by any application role (0010_rls.sql), so this check reads them as the
-- superuser -- the same thing a direct database inspection would do, not something any API caller can do.
select is((select encode(public.pbkdf2_hmac_sha256('7319', decode(pin_salt, 'hex'), 100000, 32), 'hex') = pin_hash
           from public.staff where id = '00000000-0000-0000-0000-00000000c001'),
  true, 'the stored hash is the PBKDF2 of the real PIN under the stored salt');

-- permission checks -----------------------------------------------------------------------------------------
select pg_temp.as_stranger();
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '7319')$$, '42501', null,
  'a user with no membership on the facility cannot set this guard''s PIN');
reset role;
select pg_temp.as_other_facility_manager();
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '7319')$$, '42501', null,
  'a manager of a different, real facility cannot set this guard''s PIN (not just a stranger with no membership at all)');
reset role;
set local role anon;
select throws_ok($$select public.set_staff_pin('00000000-0000-0000-0000-00000000c001', '7319')$$, '42501', null,
  'anon cannot call set_staff_pin at all (no EXECUTE grant)');
reset role;
select pg_temp.as_manager();
select throws_ok($$select public.set_staff_pin(gen_random_uuid(), '7319')$$, 'P0002', null,
  'a staff id that does not exist is rejected');
reset role;

select * from finish();
rollback;
