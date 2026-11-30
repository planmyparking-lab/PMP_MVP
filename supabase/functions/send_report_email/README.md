# send_report_email (CLD-06)

Edge Function that finishes one scheduled report run. `public.run_report_job()` (migration `0017`) starts it through `pg_net`, one call per facility and period. Logic and tests are in `reportJob.mjs` and `reportJob.test.mjs` (`pnpm test:scripts`); `index.ts` is only the Deno wrapper.

**Status: not run.** The local stack has no Edge runtime, no Storage and no Resend account. The logic is tested with fakes; the wrapper, Storage, the signed links and a real email are unverified until deployed to staging.

## Function secrets (`supabase secrets set`)

| Name                                        | What                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `REPORT_JOB_KEY`                            | Must equal the Vault secret `report_job_key`: the bearer key `run_report_job` sends            |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Provided by the platform                                                                       |
| `CONSOLE_URL`                               | Base URL of the deployed Console (the report route lives at `/api/reports/...`)                |
| `REPORT_ROUTE_SECRET`                       | The same value as the Console's, and the one whose SHA-256 is in `report_route_secret` (OQ-72) |
| `RESEND_API_KEY`, `REPORT_MAIL_FROM`        | Resend key and a sender on a verified domain                                                   |

## Database setup (once per environment, by an administrator)

1. Vault secrets `report_job_url` (this function's URL) and `report_job_key`.
2. Recipients: `insert into report_recipients (facility_id, email, cadence) values (...)`, cadence `daily`, `weekly` or `monthly`.
3. Enable `pg_cron` and `pg_net` (Dashboard, Database, Extensions) before applying `0017`, or the jobs are not scheduled.

**Recovery and limits.** A run still `running` after 30 minutes is stale and is dispatched again; the hourly `report_retry` cron restarts failed or stale runs of the current period. Each dispatch is counted in `job_runs.attempts`; a failed run waits 10 minutes times its attempts before the next try, and after 5 attempts it is not tried again (a stale run on its last attempt is closed as `failed`, reason `attempts_exhausted`). After fixing the cause, restart a run with `update job_runs set attempts = 0 where id = '...'`. A missing function secret marks the run `failed` (`function_secret_missing`). Recipients already emailed are kept in `detail.delivered` (tags, not addresses) and are skipped on a retry.

**Where to look when a report does not arrive.**

| Symptom in `job_runs`                                                                     | Meaning and where to look                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `failed`, `vault_secrets_missing`                                                         | Vault has no `report_job_url` or `report_job_key`                                                                                                                                                                                                                  |
| `failed`, `vault_read_failed` + `sqlstate`                                                | Vault could not be read: permissions or the extension                                                                                                                                                                                                              |
| `failed`, `dispatch_failed` + `sqlstate`                                                  | `pg_net` is not installed or raised; check the extension                                                                                                                                                                                                           |
| `failed`, `function_secret_missing`                                                       | a function secret is unset: `supabase secrets list`                                                                                                                                                                                                                |
| `running` for over 30 minutes, then `failed` after several attempts, `attempts_exhausted` | the function never finished: a 401 means `REPORT_JOB_KEY` differs from the Vault `report_job_key`, a 5xx or no answer means the function is down. See `net._http_response` (pg_net's reply to each POST) and the function's logs (`report_job_config_error` lines) |
| `failed`, `route_failed` / `storage_failed` / `email_failed`                              | the Console route, Storage or Resend; `http_status` is recorded when there is one                                                                                                                                                                                  |

**`REPORT_ROUTE_SECRET` must be at least 32 random bytes**: `report_data()` has no rate limit, so length is the only brake on guessing.

A run with a missing Vault secret is recorded in `job_runs` as `failed` with `vault_secrets_missing`; a facility with no recipient as `skipped`.
