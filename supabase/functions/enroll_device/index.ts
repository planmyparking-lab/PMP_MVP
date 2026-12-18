// CLD-03 Edge Function: thin Deno wrapper around enrollDevice.mjs (all the logic and its tests live there).
// Called by the Gate app's enrollment screen with {code, device_name}; see apps/gate/app/(auth)/enroll.tsx.
// NOT RUN LOCALLY: this repository's local stack has no Edge runtime, so this file is unverified. See README.md.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { IP_RATE_LIMIT, IP_WINDOW_MS, handleEnrollRequest } from "./enrollDevice.mjs";

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

const need = (name: string): string => {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`missing function secret ${name}`);
  return value;
};

// Supabase's edge runtime appends the connecting address to this header rather than replacing it, the same as
// any standard reverse proxy: a caller is free to send its own X-Forwarded-For with arbitrary values prepended,
// but cannot alter what a trusted hop appends after them. Akanksha's PR #106 review flagged the previous
// `.split(",")[0]` as trusting a client-provided forwarded IP: taking the first entry takes whatever the caller
// put there.
//
// How many trusted hops actually sit in front of this function is itself unverified (OQ-83, #109's audit): the
// earlier fix hardcoded "always the last entry", i.e. exactly one trusted proxy, which both Akanksha's and
// Nikhil's PR #106 reviews flagged as an unverified assumption that fails unfairly, not just insecurely, if
// wrong -- too low, and an attacker picks its own bucket; too high (if there are actually more hops than
// assumed), every caller's real IP collapses onto whatever the last trusted hop always sends, sharing one
// bucket. ENROLL_TRUSTED_PROXY_HOPS makes it a number to measure on staging and set, not guess in code; it
// counts from the right, so N=1 (the prior hardcoded behavior) still means "last entry".
const DEFAULT_TRUSTED_PROXY_HOPS = 1;

function trustedProxyHops(): number {
  const raw = Deno.env.get("ENROLL_TRUSTED_PROXY_HOPS");
  if (raw === undefined || raw === "") return DEFAULT_TRUSTED_PROXY_HOPS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_TRUSTED_PROXY_HOPS;
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (!forwarded) return "unknown";
  const hops = forwarded
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  const index = hops.length - trustedProxyHops();
  // Fewer entries than the configured hop count means the header does not reach a real client at all -- do not
  // fall back to some other entry, which would just be trusting an attacker-controlled value instead.
  return index >= 0 ? hops[index] : "unknown";
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "bad_request" }), { status: 400 });
  }

  const supabase = createClient(need("SUPABASE_URL"), need("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const deps = {
    hash: (text: string) => createHash("sha256").update(text).digest("hex"),
    randomBytes: (n: number) => randomBytes(n),
    randomUuid: () => randomUUID(),
    now: () => new Date(),
    log: (line: Record<string, unknown>) => console.log(JSON.stringify(line)),
    ip: {
      // Single atomic DB round trip (record_enrollment_attempt(), 0020) -- no client-side read-then-write, so
      // concurrent requests from the same IP cannot race each other into both being admitted (Akanksha's PR #106
      // review).
      async recordAttempt(ipHash: string) {
        const { data, error } = await supabase.rpc("record_enrollment_attempt", {
          p_ip_hash: ipHash,
          p_window_ms: IP_WINDOW_MS,
          p_limit: IP_RATE_LIMIT,
        });
        if (error) throw new Error("record_enrollment_attempt failed");
        return data as boolean;
      },
    },
    db: {
      async claimCode(codeHash: string) {
        const { data, error } = await supabase.rpc("claim_enrollment_code", {
          p_code_hash: codeHash,
        });
        if (error) throw new Error("claim_enrollment_code failed");
        return data as { id: string; facility_id: string; reserved_at: string } | null;
      },
      // Compare-and-swap on reserved_at (the token claimCode returned): only matches this call's own, still-live
      // reservation, never a different claim that has since taken over the same row (Akanksha's PR #106 review:
      // "reservation ownership"). Returns whether a row actually matched, so the caller can tell the two apart.
      async burnCode(id: string, reservedAt: string) {
        const { data, error } = await supabase
          .from("enrollment_codes")
          .update({ used_at: new Date().toISOString() })
          .eq("id", id)
          .eq("reserved_at", reservedAt)
          .select("id");
        if (error) throw new Error("enrollment_codes burn failed");
        return (data?.length ?? 0) > 0;
      },
      async releaseCode(id: string, reservedAt: string) {
        const { data, error } = await supabase
          .from("enrollment_codes")
          .update({ reserved_at: null })
          .eq("id", id)
          .eq("reserved_at", reservedAt)
          .select("id");
        if (error) throw new Error("enrollment_codes release failed");
        return (data?.length ?? 0) > 0;
      },
      async insertDevice(device: {
        id: string;
        facilityId: string;
        name: string;
        authUserId: string;
      }) {
        const { error } = await supabase.from("devices").insert({
          id: device.id,
          facility_id: device.facilityId,
          name: device.name,
          auth_user_id: device.authUserId,
        });
        if (error) throw new Error("devices insert failed");
      },
      // Compensates insertDevice when this call's own enrollment cannot complete (enrollDevice.mjs: burning the
      // code failed or lost its compare-and-swap race) -- deletes the row THIS call just inserted, never a row
      // a concurrent call may have inserted for the same code.
      async deleteDevice(id: string) {
        const { error } = await supabase.from("devices").delete().eq("id", id);
        if (error) throw new Error("devices delete failed");
      },
    },
    authAdmin: {
      async createUser(args: {
        email: string;
        password: string;
        appMetadata: Record<string, string>;
      }) {
        const { data, error } = await supabase.auth.admin.createUser({
          email: args.email,
          password: args.password,
          email_confirm: true,
          app_metadata: args.appMetadata,
        });
        if (error || !data.user) throw new Error("auth admin createUser failed");
        return { id: data.user.id };
      },
      async deleteUser(id: string) {
        const { error } = await supabase.auth.admin.deleteUser(id);
        if (error) throw new Error("auth admin deleteUser failed");
      },
    },
  };

  const result = await handleEnrollRequest(body, clientIp(req), deps);
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { "content-type": "application/json" },
  });
});
