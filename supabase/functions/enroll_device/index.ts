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
// but cannot alter what the platform's own hop appends after them. So the trustworthy entry is the LAST one in
// the list -- the one closest to this function -- never the first, which is exactly what a caller controls.
// Akanksha's PR #106 review flagged the previous `.split(",")[0]` as trusting a client-provided forwarded IP:
// taking the first entry takes whatever the caller put there.
function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (!forwarded) return "unknown";
  const hops = forwarded
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  return hops.length > 0 ? hops[hops.length - 1] : "unknown";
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
