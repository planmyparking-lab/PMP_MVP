import { z } from "zod";
import { maskNote } from "./activity";
import { CONFLICT_ACTIONS } from "./conflicts";

/**
 * CON-07 notes and decisions. Both go through `resolve_conflict` (0013, OQ-49), the only write path to
 * `conflict_resolutions` (the direct-insert policy was dropped). ADD_NOTE leaves the conflict open; Keep first, Keep
 * second, Mark as test entry and Acknowledge close it, once, together with recording the decision.
 */
export const MAX_CONFLICT_NOTE_LENGTH = 500;

/**
 * One decision or note for resolve_conflict(). A note is required for ADD_NOTE and optional for the closing actions
 * (a blank one is sent as null). The facility never appears here: it comes from the session.
 */
export const ConflictDecisionInput = z
  .object({
    conflict_id: z.uuid(),
    action: z.enum(CONFLICT_ACTIONS),
    note: z
      .string()
      .trim()
      .max(MAX_CONFLICT_NOTE_LENGTH, `Keep the note under ${MAX_CONFLICT_NOTE_LENGTH} characters.`),
  })
  .superRefine((v, ctx) => {
    if (v.action === "ADD_NOTE" && v.note === "") {
      ctx.addIssue({ code: "custom", path: ["note"], message: "Write a note first." });
    }
  });
export type ConflictDecisionInput = z.infer<typeof ConflictDecisionInput>;

export type DecisionCheck =
  | {
      ok: true;
      input: { conflict_id: string; action: ConflictDecisionInput["action"]; note: string | null };
    }
  | { ok: false; error: string };

export function checkConflictDecision(raw: unknown): DecisionCheck {
  const parsed = ConflictDecisionInput.safeParse(raw);
  if (parsed.success) {
    const { conflict_id, action, note } = parsed.data;
    return { ok: true, input: { conflict_id, action, note: note === "" ? null : note } };
  }
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    error:
      issue?.path[0] === "note"
        ? issue.message
        : "That conflict or action could not be read. Reload the page and try again.",
  };
}

/** User-facing text when resolve_conflict() refuses. Never echoes the database message. */
export function resolveConflictError(code: string | null | undefined): string {
  switch (code) {
    case "28000":
      return "Your session has ended. Sign in again.";
    case "42501":
      return "Only an owner or manager of this facility can resolve conflicts.";
    case "P0002":
      return "This conflict no longer exists. Reload the page.";
    case "55000":
      return "Another owner or manager has already resolved this conflict. Reload the page.";
    case "22023":
      return "That action is not allowed for this kind of conflict.";
    case "23514":
      return "Write a note first.";
    case "PGRST202":
    case "42883":
      return "Resolving conflicts is not available yet: resolve_conflict is not deployed in this database.";
    default:
      return "Nothing was saved. Try again in a moment.";
  }
}

export interface ConflictNote {
  id: string;
  conflictId: string;
  action: string;
  /** Masked like override notes in the activity log: words with digits are hidden (OQ-26). */
  note: string;
  resolvedBy: string;
  resolvedAt: string;
}

const NoteRow = z.object({
  id: z.string(),
  conflict_id: z.string(),
  action: z.string(),
  note: z.string().nullable(),
  resolved_by: z.string(),
  resolved_at: z.string(),
});

/** Parses `conflict_resolutions` rows (newest first) and groups them by conflict. */
export function groupConflictNotes(rows: unknown): Record<string, ConflictNote[]> {
  const out: Record<string, ConflictNote[]> = {};
  for (const r of z.array(NoteRow).parse(rows)) {
    (out[r.conflict_id] ??= []).push({
      id: r.id,
      conflictId: r.conflict_id,
      action: r.action,
      note: r.note === null ? "" : maskNote(r.note),
      resolvedBy: r.resolved_by,
      resolvedAt: r.resolved_at,
    });
  }
  return out;
}
