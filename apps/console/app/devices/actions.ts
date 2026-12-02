"use server";

import { revalidatePath } from "next/cache";
import {
  credentialUpdateError,
  GuardPinInput,
  pinRpcError,
  DeviceTarget,
  GuardTarget,
  nothingChanged,
} from "../../src/lib/credentialActions";
import type { ActionState } from "../../src/lib/credentialActions";
import { validatePin } from "../../src/lib/pinPolicy";
import { getConsoleSession } from "../../src/lib/data/session";
import { createSupabaseServerClient } from "../../src/lib/supabase/server";

/**
 * CON-02 credential actions. The facility is always the session's selected facility and the actor is the signed-in
 * user; only the target row id comes from the form. The #34 column grants allow exactly these two columns
 * (`staff.active`, `devices.revoked_at`) and its policies limit them to an owner or manager of the facility.
 * Sheet C2 asks for an audit line with the actor; it goes to the server log and never contains a PIN or a name.
 */
async function context() {
  const session = await getConsoleSession();
  if (session.kind !== "ok" || !session.facility) return null;
  const supabase = await createSupabaseServerClient();
  if (!supabase) return null;
  return { session, facilityId: session.facility.id, supabase };
}

function audit(event: string, actor: string, facility: string, target: string) {
  console.info(JSON.stringify({ event, actor, facility, target, at: new Date().toISOString() }));
}

export async function deactivateGuard(_prev: ActionState, form: FormData): Promise<ActionState> {
  const ctx = await context();
  if (!ctx) return { ok: false, message: "Sign in and choose a facility first." };
  const parsed = GuardTarget.safeParse({ staff_id: form.get("staff_id") });
  if (!parsed.success)
    return { ok: false, message: "That guard could not be read. Reload the page." };

  const { data, error } = await ctx.supabase
    .from("staff")
    .update({ active: false })
    .eq("id", parsed.data.staff_id)
    .eq("facility_id", ctx.facilityId)
    .eq("active", true)
    .select("id");
  if (error) return { ok: false, message: credentialUpdateError(error.code) };
  if (!data || data.length === 0) return { ok: false, message: nothingChanged("guard") };

  audit("staff.deactivated", ctx.session.userId, ctx.facilityId, parsed.data.staff_id);
  revalidatePath("/devices");
  return {
    ok: true,
    message:
      "Guard deactivated. The cloud now refuses events signed by this guard. Phones may still accept their PIN until the gate app supports removing it.",
  };
}

export async function revokeDevice(_prev: ActionState, form: FormData): Promise<ActionState> {
  const ctx = await context();
  if (!ctx) return { ok: false, message: "Sign in and choose a facility first." };
  const parsed = DeviceTarget.safeParse({ device_id: form.get("device_id") });
  if (!parsed.success)
    return { ok: false, message: "That phone could not be read. Reload the page." };

  const { data, error } = await ctx.supabase
    .from("devices")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", parsed.data.device_id)
    .eq("facility_id", ctx.facilityId)
    .is("revoked_at", null)
    .select("id");
  if (error) return { ok: false, message: credentialUpdateError(error.code) };
  if (!data || data.length === 0) return { ok: false, message: nothingChanged("phone") };

  audit("device.revoked", ctx.session.userId, ctx.facilityId, parsed.data.device_id);
  revalidatePath("/devices");
  return { ok: true, message: "Phone revoked. Its next sync is refused." };
}

/**
 * CON-02 (IC-06): set a guard's PIN through `set_staff_pin()` (0015), which validates, salts and hashes it in the
 * database. With `reactivate` the PIN is set first and the guard is switched back on only if that succeeded, so a guard
 * is never active without a PIN the manager just chose. The PIN change is audited as soon as the function succeeds;
 * the reactivation is audited separately, and only when a row really changed. The PIN is read from the form, passed once to the function and
 * never logged, returned or put in the audit line.
 */
export async function setGuardPin(_prev: ActionState, form: FormData): Promise<ActionState> {
  const ctx = await context();
  if (!ctx) return { ok: false, message: "Sign in and choose a facility first." };
  const parsed = GuardPinInput.safeParse({
    staff_id: form.get("staff_id"),
    pin: form.get("pin"),
    mode: form.get("mode"),
  });
  if (!parsed.success)
    return { ok: false, message: "That guard could not be read. Reload the page." };
  const { staff_id, pin, mode } = parsed.data;
  const check = validatePin(pin);
  if (!check.ok) return { ok: false, message: check.message };

  // The function checks the role, but not that the guard belongs to the selected facility.
  const { data: own, error: ownError } = await ctx.supabase
    .from("staff")
    .select("id")
    .eq("id", staff_id)
    .eq("facility_id", ctx.facilityId);
  if (ownError) return { ok: false, message: credentialUpdateError(ownError.code) };
  if (!own || own.length === 0) return { ok: false, message: nothingChanged("guard") };

  const { error } = await ctx.supabase.rpc("set_staff_pin", { p_staff_id: staff_id, p_pin: pin });
  if (error) return { ok: false, message: pinRpcError(error.code) };

  // The PIN has changed: record that now, whatever happens to the reactivation below.
  audit("pin.reset", ctx.session.userId, ctx.facilityId, staff_id);

  if (mode === "reactivate") {
    const { data: updated, error: activeError } = await ctx.supabase
      .from("staff")
      .update({ active: true })
      .eq("id", staff_id)
      .eq("facility_id", ctx.facilityId)
      .select("id");
    if (activeError || !updated || updated.length === 0) {
      // The PIN was saved, so the page still needs a refresh.
      revalidatePath("/devices");
      return {
        ok: false,
        message: "The new PIN was saved, but the guard could not be reactivated. Try again.",
      };
    }
    audit("staff.reactivated", ctx.session.userId, ctx.facilityId, staff_id);
  }

  revalidatePath("/devices");
  return {
    ok: true,
    message:
      mode === "reactivate"
        ? "Guard reactivated with the new PIN. Phones pick it up at their next sync."
        : "PIN saved. Phones pick it up at their next sync.",
  };
}
