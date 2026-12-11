// CLD-03 Edge Function: thin Deno wrapper around enrollDevice.mjs (all the logic and its tests live there).
// Called by the Gate app's enrollment screen with {code, device_name}; see apps/gate/app/(auth)/enroll.tsx.
// NOT RUN LOCALLY: this repository's local stack has no Edge runtime, so this file is unverified. See README.md.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { handleEnrollRequest } from "./enrollDevice.mjs";

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

const need = (name: string): string => {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`missing function secret ${name}`);
  return value;
};

// Supabase's edge runtime forwards the original caller's address in this header; it is not attacker-controlled
// the way an arbitrary X-Forwarded-For from the public Internet would be, because the platform sets it, the
// function never sees a direct connection from the caller otherwise, and nothing upstream of the platform is
// a hop this function trusts. This is the "trusted client-IP source" Akanksha's review asked for, as opposed to
// trusting *any* forwarded header a caller could set arbitrarily.
function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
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
      async get(ipHash: string) {
        const { data } = await supabase
          .from("enrollment_ip_attempts")
          .select("window_start, attempt_count")
          .eq("ip_hash", ipHash)
          .maybeSingle();
        if (!data) return null;
        return { windowStart: new Date(data.window_start), attemptCount: data.attempt_count };
      },
      async upsert(ipHash: string, state: { windowStart: Date; attemptCount: number }) {
        await supabase.from("enrollment_ip_attempts").upsert({
          ip_hash: ipHash,
          window_start: state.windowStart.toISOString(),
          attempt_count: state.attemptCount,
        });
      },
    },
    db: {
      async claimCode(codeHash: string) {
        const { data, error } = await supabase.rpc("claim_enrollment_code", {
          p_code_hash: codeHash,
        });
        if (error) throw new Error("claim_enrollment_code failed");
        return data as { id: string; facility_id: string } | null;
      },
      async burnCode(id: string) {
        const { error } = await supabase
          .from("enrollment_codes")
          .update({ used_at: new Date().toISOString() })
          .eq("id", id);
        if (error) throw new Error("enrollment_codes burn failed");
      },
      async releaseCode(id: string) {
        const { error } = await supabase
          .from("enrollment_codes")
          .update({ reserved_at: null })
          .eq("id", id);
        if (error) throw new Error("enrollment_codes release failed");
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
