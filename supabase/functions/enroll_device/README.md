# enroll_device (CLD-03, IC-05)

Edge Function that redeems a one-time enrollment code for device credentials. Called by the Gate app's enrollment screen (`apps/gate/app/(auth)/enroll.tsx`) with `{code, device_name}`, answers `{device_id, email, password, facility_id}` once. Logic and tests are in `enrollDevice.mjs` and `enrollDevice.test.mjs` (`pnpm test:scripts`); `index.ts` is only the Deno wrapper.

**Status: not run.** The local stack has no Edge runtime, so this is tested with fakes only. The wrapper, the real Supabase Auth admin calls (including whether `device.parkos.internal` is accepted as an email domain) and the `x-forwarded-for` header's actual shape on this platform are unverified until deployed to staging — flagged explicitly to Akanksha as still open from her review.

## What it does

1. Validates `{code, device_name}` against the same charset the Gate app's QR scanner accepts (`apps/gate/app/(auth)/enroll.tsx`'s `ENROLL_CODE`).
2. Per-IP rate limit (`enrollment_ip_attempts`, migration `0020`): 5 attempts per 10-minute window from one IP, independent of which code is submitted.
3. Calls `claim_enrollment_code()` (service-role only) to atomically reserve the code for up to 30 seconds. Any failure here — not found, already used, expired, over its own 5-attempt cap, or already claimed by a concurrent call — answers the single generic `INVALID_CODE`, never a more specific reason (so a caller cannot tell a near-miss from a wrong guess).
4. Creates a Supabase Auth user (`device-<uuid>@device.parkos.internal`, a random password, `app_metadata = {role: "device", device_id, facility_id}` — the exact claims `device_facility()` in `0010_rls.sql` checks) and the matching `devices` row.
5. Burns the code only once both of those succeed. If either step fails, the code is released immediately (not left to expire its 30-second reservation) and, if the `devices` insert is what failed, the just-created Auth user is deleted to avoid leaving a live credential nobody can use.

## Function secrets (`supabase secrets set`)

| Name                                        | What                     |
| ------------------------------------------- | ------------------------ |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Provided by the platform |

## Known open item

The compensating delete in step 5 can itself fail (network blip while cleaning up). When that happens the function logs `enroll_device_orphaned_auth_user` loudly and moves on — there is no automatic sweep of orphaned Auth users yet. They are inert (no `devices` row references them, and the password was never returned to any caller), so this is an acceptable gap for the pilot, not a security hole, but a periodic cleanup job is worth adding later if `enroll_device_orphaned_auth_user` ever actually fires in production logs.
