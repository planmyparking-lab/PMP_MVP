"use server";

import { revalidatePath } from "next/cache";
import { decisionBlocker, isClosingAction } from "../../src/lib/conflicts";
import { checkConflictDecision, resolveConflictError } from "../../src/lib/conflictNotes";
import type { ActionState } from "../../src/lib/credentialActions";
import { getConsoleSession } from "../../src/lib/data/session";
import { createSupabaseServerClient } from "../../src/lib/supabase/server";

/**
 * CON-07: every note and every decision is one call to `resolve_conflict(conflict_id, action, note)` (0013, OQ-49).
 * That function is the only write path to `conflict_resolutions`; it checks the caller is an owner or manager of the
 * conflict's facility, records the decision and, for a closing action, sets the conflict RESOLVED in the same
 * transaction. The Console never edits an event, and the actor is the function's `auth.uid()`, never the form.
 *
 * The conflict is read first, scoped to the session's selected facility, so a decision never reaches another
 * facility's conflict and an impossible action is refused in plain words before the database is asked.
 */
async function applyDecision(raw: { conflict_id: unknown; action: unknown; note: unknown }) {
  const session = await getConsoleSession();
  if (session.kind !== "ok" || !session.facility) {
    return { ok: false, message: "Sign in and choose a facility first." } satisfies ActionState;
  }
  const supabase = await createSupabaseServerClient();
  if (!supabase) {
    return {
      ok: false,
      message: "The Console is not connected to a database.",
    } satisfies ActionState;
  }

  const check = checkConflictDecision(raw);
  if (!check.ok) return { ok: false, message: check.error } satisfies ActionState;
  const { conflict_id, action, note } = check.input;

  const conflict = await supabase
    .from("sync_conflicts")
    .select("id, type, status")
    .eq("id", conflict_id)
    .eq("facility_id", session.facility.id)
    .maybeSingle();
  if (conflict.error) {
    return {
      ok: false,
      message: "The conflict could not be read. Try again.",
    } satisfies ActionState;
  }
  if (!conflict.data) {
    return {
      ok: false,
      message: "This conflict is not in the selected facility.",
    } satisfies ActionState;
  }
  const blocked = decisionBlocker(conflict.data.type, conflict.data.status, action);
  if (blocked) return { ok: false, message: blocked } satisfies ActionState;

  const started = Date.now();
  const { error } = await supabase.rpc("resolve_conflict", {
    p_conflict_id: conflict_id,
    p_action: action,
    p_note: note,
  });
  if (error) return { ok: false, message: resolveConflictError(error.code) } satisfies ActionState;

  // Sheet C7 / CR-8: one structured line, no note text and no vehicle numbers.
  console.info(
    JSON.stringify({
      event: isClosingAction(action) ? "conflict.resolved" : "conflict.note_added",
      action,
      actor: session.userId,
      facility: session.facility.id,
      target: conflict_id,
      result: "ok",
      ms: Date.now() - started,
    }),
  );
  revalidatePath("/conflicts");
  // A closed conflict leaves the dashboard's exception list.
  if (isClosingAction(action)) revalidatePath("/");
  return {
    ok: true,
    message: isClosingAction(action)
      ? "Decision recorded. The conflict is resolved."
      : "Note added. The conflict stays open.",
  } satisfies ActionState;
}

/** Add a note. The conflict stays open (OQ-49). */
export async function addConflictNote(_prev: ActionState, form: FormData): Promise<ActionState> {
  return applyDecision({
    conflict_id: form.get("conflict_id"),
    action: "ADD_NOTE",
    note: form.get("note") ?? "",
  });
}

/**
 * Keep first, Keep second, Mark as test entry, Acknowledge (closing) or Add note, chosen by the submit button's
 * `action` value. The note is optional for a closing action.
 */
export async function resolveConflict(_prev: ActionState, form: FormData): Promise<ActionState> {
  return applyDecision({
    conflict_id: form.get("conflict_id"),
    action: form.get("action"),
    note: form.get("note") ?? "",
  });
}
