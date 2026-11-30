// CLD-06 Edge Function: thin Deno wrapper around reportJob.mjs (all the logic and its tests live there).
// Called by public.run_report_job() through pg_net with `Authorization: Bearer <report_job_key>`.
// NOT RUN LOCALLY: this repository's local stack has no Edge runtime, so this file is unverified. See README.md.
import { createHash, timingSafeEqual } from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { parsePayload, runReportJob } from "./reportJob.mjs";

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

const need = (name: string): string => {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`missing function secret ${name}`);
  return value;
};

/**
 * Constant-time comparison of two secrets. Both sides are hashed first so the comparison's own timing never
 * correlates with the real secret's length, the same property apps/console/src/lib/reports/access.ts's
 * secretMatches() already has for the report route's secret check -- that module cannot be imported here (a
 * Deno Edge Function is a separate deployment unit from the Next.js app), so this mirrors its algorithm with
 * Deno's node:crypto compatibility layer rather than a plain byte-length-dependent XOR loop.
 */
function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

  // Only the database's own scheduler call (carrying the Vault key) may start a run.
  const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const expected = Deno.env.get("REPORT_JOB_KEY");
  if (!expected) {
    // No run is identified yet; the run stays 'running' until the stale-run retry re-dispatches it.
    console.log(
      JSON.stringify({
        event: "report_job_config_error",
        message: "missing function secret REPORT_JOB_KEY",
      }),
    );
    return new Response("misconfigured", { status: 500 });
  }
  if (!bearer || !sameSecret(bearer, expected)) {
    return new Response("unauthorized", { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (!parsePayload(body)) return new Response("bad request", { status: 400 });

  // A missing secret must not leave the run 'running': record it failed (the hourly retry picks it up) and answer 500.
  let supabase: ReturnType<typeof createClient>;
  let config: { consoleUrl: string; routeSecret: string; resendKey: string; mailFrom: string };
  try {
    supabase = createClient(need("SUPABASE_URL"), need("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    config = {
      consoleUrl: need("CONSOLE_URL"),
      routeSecret: need("REPORT_ROUTE_SECRET"),
      resendKey: need("RESEND_API_KEY"),
      mailFrom: need("REPORT_MAIL_FROM"),
    };
  } catch (e) {
    console.log(
      JSON.stringify({
        event: "report_job_config_error",
        message: e instanceof Error ? e.message : "error",
      }),
    );
    try {
      const runId = (body as { job_run_id: string }).job_run_id;
      const url = Deno.env.get("SUPABASE_URL");
      const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (url && key) {
        await createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
          .from("job_runs")
          .update({
            status: "failed",
            detail: { reason: "function_secret_missing" },
            finished_at: new Date().toISOString(),
          })
          .eq("id", runId);
      }
    } catch {
      // Nothing more can be done; the run goes stale and the retry job re-dispatches it.
    }
    return new Response("misconfigured", { status: 500 });
  }
  const deps = {
    config,
    fetch: (url: string, init?: RequestInit) => fetch(url, init),
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    log: (line: Record<string, unknown>) => console.log(JSON.stringify(line)),
    db: {
      async getRun(id: string) {
        const { data, error } = await supabase
          .from("job_runs")
          .select("id, job, facility_id, period_start, status, detail, attempts")
          .eq("id", id)
          .maybeSingle();
        if (error) throw new Error("job_runs read failed");
        return data;
      },
      async facilityName(id: string) {
        const { data } = await supabase
          .from("facilities")
          .select("name")
          .eq("id", id)
          .maybeSingle();
        return data?.name ?? null;
      },
      async recipients(facilityId: string, cadence: string) {
        const { data, error } = await supabase
          .from("report_recipients")
          .select("email")
          .eq("facility_id", facilityId)
          .eq("cadence", cadence);
        if (error) throw new Error("report_recipients read failed");
        return (data ?? []).map((r: { email: string }) => r.email);
      },
      // Persisted the moment a send succeeds (not only in the final finish() write), via one atomic UPDATE: a
      // read-then-write here could race with a concurrent call and lose another tag between the read and the
      // write, which appending inside the UPDATE itself cannot.
      async recordDelivery(id: string, tag: string) {
        const { error } = await supabase.rpc("report_job_record_delivery", {
          p_job_run_id: id,
          p_tag: tag,
        });
        if (error) throw new Error("job_runs delivery write failed");
      },
      // Conditioned on the row still being at `expectedAttempt`: a retry increments job_runs.attempts before
      // dispatching, so if a newer attempt has already started, this UPDATE matches no row rather than
      // overwriting whatever that newer attempt is doing or has already recorded. `{ updated: false }` tells the
      // caller its result must not be treated as having taken effect.
      async finish(
        id: string,
        status: string,
        detail: Record<string, unknown>,
        expectedAttempt: number,
      ) {
        const { data, error } = await supabase
          .from("job_runs")
          .update({ status, detail, finished_at: new Date().toISOString() })
          .eq("id", id)
          .eq("attempts", expectedAttempt)
          .select("id");
        if (error) throw new Error("job_runs write failed");
        return { updated: (data?.length ?? 0) > 0 };
      },
    },
    storage: {
      async upload(path: string, bytes: Uint8Array, contentType: string) {
        const { error } = await supabase.storage
          .from("reports")
          .upload(path, bytes, { contentType, upsert: true });
        if (error) throw new Error("upload failed");
      },
      async signedUrl(path: string, seconds: number) {
        const { data, error } = await supabase.storage
          .from("reports")
          .createSignedUrl(path, seconds);
        if (error || !data) throw new Error("sign failed");
        return data.signedUrl;
      },
    },
  };

  // Rendering a PDF can take longer than pg_net waits for a reply: answer now, finish in the background.
  const work = runReportJob(body, deps);
  if (typeof EdgeRuntime !== "undefined") {
    EdgeRuntime.waitUntil(work);
  } else {
    // No background-execution primitive on this runtime: without it, the isolate could be frozen or recycled
    // the moment this handler returns, truncating `work` mid-run with no error surfaced anywhere. Awaiting it
    // here is the only way to guarantee it actually finishes; the job stays correct at the cost of pg_net
    // waiting for the full run instead of getting an immediate 202 (db/0017_report_scheduler.sql already treats
    // a slow dispatch as a stale run the hourly retry re-dispatches, so this is safe, just slower).
    await work;
  }
  return new Response(JSON.stringify({ accepted: true }), {
    status: 202,
    headers: { "content-type": "application/json" },
  });
});
