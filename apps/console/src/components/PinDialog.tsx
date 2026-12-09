"use client";

import { useActionState, useEffect, useState } from "react";
import { setGuardPin } from "../../app/devices/actions";
import { ACTION_IDLE } from "../lib/credentialActions";
import type { ActionState } from "../lib/credentialActions";
import { PIN_MAX_LENGTH } from "../lib/pinPolicy";
import { Modal } from "./ui/Modal";
import { Button } from "./ui/primitives";
import { useToast } from "./ui/Toast";

/**
 * CON-02: set a guard's PIN, or reactivate an inactive guard with a new one. The PIN goes to the server action and from
 * there to `set_staff_pin()`, which hashes it; it is never shown again, stored in the browser or put in a URL.
 */
export function PinDialog({
  mode,
  staffId,
  name,
}: {
  mode: "reset" | "reactivate";
  staffId: string;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const reactivate = mode === "reactivate";
  return (
    <>
      <Button
        size="sm"
        variant={reactivate ? "secondary" : "ghost"}
        icon="lock"
        onClick={() => setOpen(true)}
      >
        {reactivate ? "Reactivate" : "Set PIN"}
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={reactivate ? `Reactivate ${name}` : `Set a new PIN for ${name}`}
      >
        {open && <PinForm mode={mode} staffId={staffId} onDone={() => setOpen(false)} />}
      </Modal>
    </>
  );
}

function PinForm({
  mode,
  staffId,
  onDone,
}: {
  mode: "reset" | "reactivate";
  staffId: string;
  onDone: () => void;
}) {
  const [state, action, pending] = useActionState<ActionState, FormData>(setGuardPin, ACTION_IDLE);
  const [pin, setPin] = useState("");
  const toast = useToast();
  useEffect(() => {
    if (state.ok && state.message) {
      toast(state.message);
      onDone();
    }
  }, [state, toast, onDone]);

  return (
    <form action={action} className="stack" autoComplete="off">
      <input suppressHydrationWarning type="hidden" name="staff_id" value={staffId} />
      <input suppressHydrationWarning type="hidden" name="mode" value={mode} />
      <p>
        {mode === "reactivate"
          ? "A reactivated guard needs a new PIN. Choose one and tell the guard in person."
          : "Choose a new PIN and tell the guard in person. It replaces the old one."}{" "}
        The PIN is hashed in the database and cannot be shown again.
      </p>
      <label className="field">
        <span>New PIN (4 to {PIN_MAX_LENGTH} digits)</span>
        <input
          name="pin"
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={PIN_MAX_LENGTH}
          autoComplete="new-password"
          required
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
        />
      </label>
      <div className="issue tone-info">
        <div>
          A phone picks up the new PIN at its next sync. A guard who is mid-shift offline keeps the
          old PIN until then.
        </div>
      </div>
      {!state.ok && state.message && (
        <div className="issue tone-bad" role="alert">
          <div>{state.message}</div>
        </div>
      )}
      <Button type="submit" disabled={pending || pin.length < 4}>
        {pending ? "Saving…" : mode === "reactivate" ? "Reactivate guard" : "Save PIN"}
      </Button>
    </form>
  );
}
