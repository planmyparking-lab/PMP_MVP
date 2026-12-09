import type { Event, ReasonCode, Tariff } from "@pmp/contracts";

import { resolveFare } from "./exitFlow";
import { validateOverrideInput } from "./override";
import { normalizeVehicleNo } from "./plates";
import { SHORT_CODE_PATTERN, defaultUuidV7, generateToken, normalizeShortCode } from "./token";
import type { OpenSessionRecord } from "./findOpenSession";

/**
 * Paper-sheet backfill rules (GATE-11, tests T-GATE-11-U1/U2/N1/N2) as pure functions so
 * `app/backfill.tsx` stays a thin wrapper.
 *
 * Time rule (GATE-11 sequence 2 / D.11-U1): the picker is constrained to the CURRENT SHIFT or the
 * PREVIOUS 24 HOURS — a future paper time is rejected; a time older than 24 hours needs the
 * supervisor role (R: "entries older than 24 hours (supervisor only)"; D.11-N2 "Guard bulk
 * backfill ... events older than the shift" — the sheet's guard boundary is the shift for
 * in-shift work and 24 h otherwise; both readings accept exactly what the union accepts).
 *
 * Amount rule (D.11-N1): a typed amount requires a reason code (sheet rule 13: "typed amount
 * requires a reason"). Typed zero means "no typed amount" only when deliberately entered as 0 —
 * any typed positive paise amount forces the reason.
 *
 * Duplicate rule (D.11-U2): a matching short code or plate on an ENTRY saved within 10 minutes of
 * the paper time triggers a warning (never a hard block — cross-device events are not readable
 * locally yet; this check covers what this device demonstrably knows).
 *
 * Provenance (OQ-42, resolved): the IC-01 envelope carries `source = PAPER_BACKFILL` and an
 * optional `recorded_at`. A backfilled event takes the PAPER time as `device_time` and the keying
 * time as `recorded_at` (`BackfillProvenance` in data/writeEvent.ts), so it can never look like a
 * live one. This module only decides WHAT may be written; the stamping lives in writeEvent.
 *
 * Fare rule (sheet rule 7): an exit is priced by the fare engine from the paper times unless an
 * amount is typed; any typed amount (even zero) needs a reason code.
 */

const DUPLICATE_WINDOW_MINUTES = 10;
const DAY_MS = 24 * 60 * 60_000;

/** Clock-time entry (HH:MM) → the most recent instant with that wall time at/before `nowMs`
 * (today, or yesterday when today's would be in the future). Strict pattern; no seconds allowed. */
export function resolvePaperTime(
  hhmm: string,
  nowMs: number,
): { ok: true; iso: string } | { ok: false } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (match === null) return { ok: false };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return { ok: false };
  }
  const now = new Date(nowMs);
  let candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (candidate.getTime() > nowMs) {
    candidate = new Date(candidate.getTime() - DAY_MS);
  }
  return { ok: true, iso: candidate.toISOString() };
}

export type BackfillTimeValidation =
  | { ok: true; inShift: boolean }
  | { ok: false; issue: "INVALID_TIME" | "FUTURE" | "OLDER_THAN_24H" };

export function validateBackfillTime(
  paperTimeIso: string,
  nowIso: string,
  /** device_time of the currently open shift, when one is open (findOpenShift). */
  shiftOpenedAtIso: string | null | undefined,
): BackfillTimeValidation {
  const paper = Date.parse(paperTimeIso);
  const now = Date.parse(nowIso);
  if (Number.isNaN(paper) || Number.isNaN(now)) return { ok: false, issue: "INVALID_TIME" };
  if (paper > now) return { ok: false, issue: "FUTURE" };
  if (paper <= now - DAY_MS) return { ok: false, issue: "OLDER_THAN_24H" };
  const opened =
    shiftOpenedAtIso === null || shiftOpenedAtIso === undefined
      ? Number.NaN
      : Date.parse(shiftOpenedAtIso);
  const inShift = !Number.isNaN(opened) && paper >= opened;
  return { ok: true, inShift };
}

/** True only for a time older than 24 h (D.11-N2: guard role is blocked; supervisor allowed). */
export function isOlderThan24h(paperTimeIso: string, nowIso: string): boolean {
  const paper = Date.parse(paperTimeIso);
  const now = Date.parse(nowIso);
  if (Number.isNaN(paper) || Number.isNaN(now)) return true; // unparseable: fail closed
  return paper <= now - DAY_MS;
}

export type BackfillExitMode = "CASH" | "UPI";

export type BackfillExitValidation =
  { ok: true } | { ok: false; issue: "MODE_REQUIRED" | "AMOUNT_INVALID" | "REASON_REQUIRED" };

/**
 * Paper-exit draft validation (D.11-N1). `amountPaise === null` means "no typed amount": the fare
 * engine prices the stay. A typed amount must be a non-negative integer of paise and ALWAYS needs
 * a reason (including a typed zero, which is a deliberate waiver of the fare). The exact
 * reason-code semantics (OTHER needs a note) are checked again in `planBackfillExit`.
 */
export function validateBackfillExit(input: {
  mode: BackfillExitMode | null;
  amountPaise: number | null;
  reasonCode: string | null;
}): BackfillExitValidation {
  if (input.mode === null) return { ok: false, issue: "MODE_REQUIRED" };
  if (input.amountPaise === null || input.amountPaise === undefined) return { ok: true };
  if (!Number.isSafeInteger(input.amountPaise) || input.amountPaise < 0)
    return { ok: false, issue: "AMOUNT_INVALID" };
  if (input.reasonCode === null || (input.reasonCode ?? "").trim().length === 0)
    return { ok: false, issue: "REASON_REQUIRED" };
  return { ok: true };
}

export type BackfillDuplicateWarning = {
  duplicateOf: OpenSessionRecord[];
};

/**
 * D.11-U2: existing local ENTRY rows matching the normalized plate OR the (normalized) short
 * code whose entry time falls within ±10 minutes of the paper time. Null plate/code simply
 * never matches. `rows` is the local open-session list plus any locally-known sessions the
 * caller can supply — closed sessions are invisible until payload fields land (documented gap).
 */
export function backfillDuplicateWarning(
  rows: readonly OpenSessionRecord[],
  identity: { shortCode: string | null; vehicleNo: string | null },
  paperTimeIso: string,
): BackfillDuplicateWarning {
  const paper = Date.parse(paperTimeIso);
  if (Number.isNaN(paper)) return { duplicateOf: [] };
  const plate = identity.vehicleNo === null ? null : normalizeVehicleNo(identity.vehicleNo);
  const code = identity.shortCode === null ? null : identity.shortCode.toUpperCase();
  const shortCodeValid = code !== null && SHORT_CODE_PATTERN.test(code);
  const matches = rows.filter((row) => {
    const at = Date.parse(row.enteredAt);
    if (Number.isNaN(at) || Math.abs(at - paper) > DUPLICATE_WINDOW_MINUTES * 60_000) return false;
    if (shortCodeValid && row.shortCode === code) return true;
    if (plate !== null && row.vehicleNo != null && row.vehicleNo === plate) return true;
    return false;
  });
  return { duplicateOf: matches };
}

// ---- write planning (GATE-11 sequence 3) ------------------------------------------------------

export type BackfillEntryIssue =
  "CLASS_REQUIRED" | "ZONE_REQUIRED" | "PLATE_INVALID" | "CODE_INVALID" | "CODE_IN_USE";

export type BackfillEntryPlan =
  | {
      ok: true;
      sessionId: string;
      shortCode: string;
      vehicleNo: string | null;
      /** Exactly the IC-01 ENTRY payload the screen hands to writeEvent. */
      payload: {
        vehicle_class: string;
        zone_id: string;
        short_code: string;
        vehicle_no?: string;
      };
    }
  | { ok: false; issue: BackfillEntryIssue };

type BackfillEntryInput = {
  classId: string | null;
  zoneId: string | null;
  plate: string;
  code: string;
  openCodes: ReadonlySet<string>;
};

/** What is wrong with a paper-entry draft, or null when it can be saved. Draws no random code, so
 * the screen can call it on every render. A typed code that an open session already uses is
 * refused: two open sessions with one code would make the exit lookup ambiguous. */
export function backfillEntryIssue(input: BackfillEntryInput): BackfillEntryIssue | null {
  if (input.classId === null) return "CLASS_REQUIRED";
  if (input.zoneId === null) return "ZONE_REQUIRED";
  const rawPlate = input.plate.trim();
  if (rawPlate !== "" && normalizeVehicleNo(rawPlate) === null) return "PLATE_INVALID";
  const rawCode = input.code.trim();
  if (rawCode !== "") {
    const normalized = normalizeShortCode(rawCode);
    if (normalized === null || !SHORT_CODE_PATTERN.test(normalized)) return "CODE_INVALID";
    if (input.openCodes.has(normalized)) return "CODE_IN_USE";
  }
  return null;
}

/**
 * A paper ENTRY becomes a new session. The paper token's own code is kept when the guard typed
 * it (so a later exit can be found by that code); otherwise a fresh free code is drawn. Call this
 * once, when saving: it mints the session id.
 */
export function planBackfillEntry(
  input: BackfillEntryInput & { facilityId: string; newSessionId?: () => string },
): BackfillEntryPlan {
  const issue = backfillEntryIssue(input);
  if (issue !== null) return { ok: false, issue };
  const classId = input.classId as string;
  const zoneId = input.zoneId as string;
  const rawPlate = input.plate.trim();
  const vehicleNo = rawPlate === "" ? null : normalizeVehicleNo(rawPlate);

  let sessionId: string;
  let shortCode: string;
  const rawCode = input.code.trim();
  if (rawCode === "") {
    const token = generateToken(input.openCodes, input.facilityId, input.newSessionId);
    sessionId = token.sessionId;
    shortCode = token.shortCode;
  } else {
    sessionId = (input.newSessionId ?? defaultUuidV7)();
    shortCode = normalizeShortCode(rawCode) as string; // backfillEntryIssue proved it
  }
  return {
    ok: true,
    sessionId,
    shortCode,
    vehicleNo,
    payload: {
      vehicle_class: classId,
      zone_id: zoneId,
      short_code: shortCode,
      ...(vehicleNo === null ? {} : { vehicle_no: vehicleNo }),
    },
  };
}

/** The bundle `writeExit` takes (same shape as `ExitBundle` in data/writeEvent.ts). */
export type BackfillExitBundle = {
  sessionId: string;
  farePaise: number;
  exitMethod: "SCAN" | "CODE" | "LOOKUP";
  tariffId?: string;
  payment: { mode: BackfillExitMode; amountPaise: number };
  override?: { target_event_id: string; reason_code: ReasonCode; note?: string };
};

export type BackfillExitPlan =
  | { ok: true; bundle: BackfillExitBundle; farePaise: number; typedAmount: boolean }
  | {
      ok: false;
      issue:
        | "MODE_REQUIRED"
        | "AMOUNT_INVALID"
        | "REASON_REQUIRED"
        | "NOTE_REQUIRED"
        | "EXIT_BEFORE_ENTRY"
        | "NO_TARIFF"
        | "FARE_ERROR"
        | "ENTRY_EVENT_MISSING";
    };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id of a session's ENTRY event, needed as the target of the reason OVERRIDE. */
export function entryEventIdFor(events: readonly Event[], sessionId: string): string | null {
  const entry = events.find((e) => e.type === "ENTRY" && e.session_id === sessionId);
  return entry === undefined ? null : entry.id;
}

/**
 * A paper EXIT for one known open session. Priced by the fare engine from the entry time to the
 * paper exit time; a typed amount replaces it and brings a reason OVERRIDE targeting the ENTRY
 * event (the audit trail for why the charged amount is not the tariff's). A paper exit before
 * its entry is refused: the live skew shortcut (price a zero-minute stay) would hide a keying
 * mistake on a paper sheet.
 */
export function planBackfillExit(input: {
  session: OpenSessionRecord;
  paperExitIso: string;
  tariffs: readonly Tariff[];
  mode: BackfillExitMode | null;
  /** Typed amount in paise, or null to let the fare engine price the stay. */
  typedAmountPaise: number | null;
  reasonCode: string | null;
  note: string | null;
  method: "CODE" | "LOOKUP";
  entryEventId: string | null;
}): BackfillExitPlan {
  const checked = validateBackfillExit({
    mode: input.mode,
    amountPaise: input.typedAmountPaise,
    reasonCode: input.reasonCode,
  });
  if (!checked.ok) return { ok: false, issue: checked.issue };
  const mode = input.mode as BackfillExitMode;

  const exitMs = Date.parse(input.paperExitIso);
  const entryMs = Date.parse(input.session.enteredAt);
  if (Number.isNaN(exitMs) || Number.isNaN(entryMs) || exitMs < entryMs) {
    return { ok: false, issue: "EXIT_BEFORE_ENTRY" };
  }

  if (input.typedAmountPaise !== null) {
    const reason = validateOverrideInput({ reasonCode: input.reasonCode ?? "", note: input.note });
    if (!reason.ok) {
      return {
        ok: false,
        issue: reason.issue === "NOTE_LENGTH" ? "NOTE_REQUIRED" : "REASON_REQUIRED",
      };
    }
    if (input.entryEventId === null) return { ok: false, issue: "ENTRY_EVENT_MISSING" };
    const note = (input.note ?? "").trim();
    return {
      ok: true,
      typedAmount: true,
      farePaise: input.typedAmountPaise,
      bundle: {
        sessionId: input.session.sessionId,
        farePaise: input.typedAmountPaise,
        exitMethod: input.method,
        payment: { mode, amountPaise: input.typedAmountPaise },
        override: {
          target_event_id: input.entryEventId,
          reason_code: input.reasonCode as ReasonCode, // validateOverrideInput proved it
          ...(note === "" ? {} : { note }),
        },
      },
    };
  }

  const fare = resolveFare(input.session, input.paperExitIso, input.tariffs);
  if (!fare.ok) {
    return { ok: false, issue: fare.reason === "NO_TARIFF" ? "NO_TARIFF" : "FARE_ERROR" };
  }
  return {
    ok: true,
    typedAmount: false,
    farePaise: fare.farePaise,
    bundle: {
      sessionId: input.session.sessionId,
      farePaise: fare.farePaise,
      exitMethod: input.method,
      ...(UUID_PATTERN.test(fare.tariffId) ? { tariffId: fare.tariffId } : {}),
      payment: { mode, amountPaise: fare.farePaise },
    },
  };
}

/** Backfilled ENTRY and EXIT events keyed in during the last 24 hours (sheet step 4: the daily
 * count shown on the diagnostics screen; rule 12: counts per shift). Counted by `recorded_at`,
 * the keying time, never the paper time. */
export function countBackfilled(
  events: readonly Event[],
  nowIso: string,
): { entries: number; exits: number } {
  const now = Date.parse(nowIso);
  let entries = 0;
  let exits = 0;
  if (Number.isNaN(now)) return { entries, exits };
  for (const e of events) {
    if (e.source !== "PAPER_BACKFILL") continue;
    const keyed = Date.parse(e.recorded_at ?? e.device_time);
    if (Number.isNaN(keyed) || keyed > now || keyed <= now - DAY_MS) continue;
    if (e.type === "ENTRY") entries += 1;
    else if (e.type === "EXIT") exits += 1;
  }
  return { entries, exits };
}
