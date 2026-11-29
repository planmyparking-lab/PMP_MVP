"use client";

import { useActionState, useEffect } from "react";
import { resolveConflict } from "../../app/conflicts/actions";
import { CONFLICT_ACTION_LABELS, allowedConflictActions, isClosingAction } from "../lib/conflicts";
import type { ConflictStatus, ConflictType } from "../lib/conflicts";
import { MAX_CONFLICT_NOTE_LENGTH } from "../lib/conflictNotes";
import type { ConflictNote } from "../lib/conflictNotes";
import { ACTION_IDLE } from "../lib/credentialActions";
import type { ActionState } from "../lib/credentialActions";
import { formatIstDateTime } from "../lib/format";
import { Modal } from "./ui/Modal";
import { Button } from "./ui/primitives";
import { useToast } from "./ui/Toast";

export interface ConflictReviewTarget {
  id: string;
  type: ConflictType;
  status: ConflictStatus;
  typeLabel: string;
  typeText: string;
  eventCount: number;
}

/**
 * CON-07 review dialog: what the conflict means, the notes recorded so far, and one form to decide or add a note. The
 * decisions call resolve_conflict (0013, OQ-49): a closing one resolves the conflict, once; a note never does.
 */
export function ConflictReviewDialog({
  target,
  notes,
  notesUnavailable,
  userId,
  onClose,
}: {
  target: ConflictReviewTarget | null;
  notes: readonly ConflictNote[];
  /** Set when notes cannot be read or written yet; the form is then hidden and this reason shown. */
  notesUnavailable: string | null;
  userId: string | null;
  onClose: () => void;
}) {
  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      title={target ? `${target.typeLabel}: review` : "Review conflict"}
    >
      {target && (
        <div className="stack">
          <p>{target.typeText}</p>
          <div>
            <div className="small muted" style={{ marginBottom: 6 }}>
              Notes ({notes.length})
            </div>
            {notes.length === 0 ? (
              <p className="small muted">No notes yet.</p>
            ) : (
              <ul className="note-list">
                {notes.map((n) => (
                  <li key={n.id}>
                    <div className="small muted">
                      {n.resolvedBy === userId ? "You" : "Another owner or manager"} ·{" "}
                      {formatIstDateTime(n.resolvedAt)}
                      {n.action !== "ADD_NOTE" ? ` · ${n.action}` : ""}
                    </div>
                    <div>{n.note || "(no text)"}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {notesUnavailable ? (
            <div className="issue tone-info">
              <div>{notesUnavailable}</div>
            </div>
          ) : (
            <DecisionForm
              key={target.id}
              conflictId={target.id}
              type={target.type}
              status={target.status}
              onDone={onClose}
            />
          )}
        </div>
      )}
    </Modal>
  );
}

function DecisionForm({
  conflictId,
  type,
  status,
  onDone,
}: {
  conflictId: string;
  type: ConflictType;
  status: ConflictStatus;
  onDone: () => void;
}) {
  const [state, action, pending] = useActionState<ActionState, FormData>(
    resolveConflict,
    ACTION_IDLE,
  );
  const toast = useToast();
  useEffect(() => {
    if (state.ok && state.message) {
      toast(state.message);
      onDone();
    }
  }, [state, toast, onDone]);

  const open = status === "OPEN";
  const closing = open ? allowedConflictActions(type).filter(isClosingAction) : [];

  return (
    <form action={action} className="stack-sm">
      <input suppressHydrationWarning type="hidden" name="conflict_id" value={conflictId} />
      <div className="field">
        <label htmlFor="conflict-note">Note</label>
        <textarea
          suppressHydrationWarning
          id="conflict-note"
          name="note"
          className="input"
          rows={3}
          maxLength={MAX_CONFLICT_NOTE_LENGTH}
          placeholder="What did you check, or who will follow up?"
        />
        <span className="small muted">
          Saved with your account and the time. Required for a note, optional for a decision. Words
          with numbers (vehicle or phone numbers) are hidden when notes are shown.
        </span>
      </div>
      {!state.ok && state.message && (
        <div className="issue tone-bad" role="alert">
          <div>{state.message}</div>
        </div>
      )}
      {closing.length > 0 && (
        <div>
          <div className="small muted" style={{ marginBottom: 6 }}>
            Decide (closes the conflict and cannot be undone)
          </div>
          <div className="row">
            {closing.map((a) => (
              <Button key={a} type="submit" name="action" value={a} disabled={pending}>
                {CONFLICT_ACTION_LABELS[a]}
              </Button>
            ))}
          </div>
          <span className="small muted">
            A decision records what you chose. How reports and the dashboard count the events is
            still undecided (OQ-55), so no figure changes yet.
          </span>
        </div>
      )}
      <div>
        <Button
          variant="primary"
          type="submit"
          name="action"
          value="ADD_NOTE"
          disabled={pending}
          icon="check"
        >
          {pending ? "Saving…" : "Save note only"}
        </Button>
      </div>
      {!open && <p className="small muted">This conflict is resolved. You can still add notes.</p>}
    </form>
  );
}
