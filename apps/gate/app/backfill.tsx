import { useMemo, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";

import { createSubmissionGuard } from "../src/auth/submissionGuard";
import { WriteRuleError, writeEvent, writeExit } from "../src/data/writeEvent";
import {
  backfillDuplicateWarning,
  backfillEntryIssue,
  countBackfilled,
  entryEventIdFor,
  isOlderThan24h,
  planBackfillEntry,
  planBackfillExit,
  resolvePaperTime,
  validateBackfillTime,
  type BackfillEntryIssue,
  type BackfillExitMode,
  type BackfillExitPlan,
} from "../src/domain/backfill";
import { lookupExitSession, lostTokenSearch, resolveExitInput } from "../src/domain/exitFlow";
import type { FindOutcome } from "../src/domain/findOpenSession";
import { OVERRIDE_REASON_CODES } from "../src/domain/override";
import { findOpenShift } from "../src/domain/shiftTotals";
import { formatPaise, parseRupeeInput } from "../src/domain/paise";
import { istClockTime } from "../src/domain/istClock";
import { useI18n } from "../src/ui/useSyncState";
import { usePortRequired } from "../src/ui/port";
import { BigButton, Field, Muted, Note, P, Screen, Tabs, ToggleRow } from "../src/ui/ui";
import { addLogLine } from "../src/lib/log";

/**
 * Paper-backfill screen (GATE-11). A guard keys in what was written on the paper sheet while the
 * phone could not be used: entries (class, zone, optional plate, optional paper token code) and
 * exits (which vehicle, payment mode, an optional typed amount). Every saved event is marked
 * `source = PAPER_BACKFILL`, carries the PAPER time as `device_time` and the keying time as
 * `recorded_at` (OQ-42), so the operator can always tell it from a live one.
 *
 * Rules kept here, all decided in `src/domain/backfill.ts`:
 * - the paper time is the current shift or the previous 24 hours; a future time is refused;
 * - a paper exit is priced by the fare engine from the paper times unless an amount is typed, and
 *   a typed amount needs a reason (OTHER also needs a note);
 * - a possible duplicate (same code or plate within 10 minutes) must be confirmed, never silent;
 * - an exit needs its entry on this phone, so key the entry first.
 * The plate, token code, note and amount never go into the log.
 */

type Tab = "entries" | "exits";

type Saved = { kind: "entry"; code: string } | { kind: "exit"; amount: string } | null;

type ExitLookup =
  | { state: "idle" }
  | { state: "invalidCode" }
  | { state: "none" }
  | { state: "many" }
  | {
      state: "one";
      session: Extract<FindOutcome, { kind: "one" }>["session"];
      via: "CODE" | "LOOKUP";
    };

function describe(error: unknown): string {
  if (error instanceof WriteRuleError) return `${error.reason}: ${error.message}`;
  return error instanceof Error ? error.message : "unknown error";
}

export default function BackfillScreen() {
  const port = usePortRequired();
  const { t } = useI18n();
  const router = useRouter();
  const submissionGuard = useRef(createSubmissionGuard()).current;

  const [tab, setTab] = useState<Tab>("entries");
  const [timeText, setTimeText] = useState("");
  const [classId, setClassId] = useState<string | null>(null);
  const [zoneId, setZoneId] = useState<string | null>(null);
  const [plate, setPlate] = useState("");
  const [code, setCode] = useState("");
  const [exitMode, setExitMode] = useState<BackfillExitMode | null>(null);
  const [amountText, setAmountText] = useState("");
  const [reasonCode, setReasonCode] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [duplicateChecked, setDuplicateChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<Saved>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const events = port.readEvents();
  const openSessions = port.registry.list();
  const openShift = port.deviceId === null ? null : findOpenShift(events, port.deviceId);
  const nowIso = new Date().toISOString();
  const role = port.staffSession?.role ?? null;
  const loggedIn = port.staffSession !== null;

  const resolvedTime = useMemo(
    () => (timeText.trim() === "" ? null : resolvePaperTime(timeText, Date.parse(nowIso))),
    [timeText, nowIso],
  );
  // {ok:true; iso} | {ok:false} → the single usable instant (null while unresolved/invalid).
  const paperIso = resolvedTime !== null && resolvedTime.ok ? resolvedTime.iso : null;
  const timeCheck =
    paperIso !== null
      ? validateBackfillTime(paperIso, nowIso, openShift === null ? null : openShift.openAt)
      : null;
  const olderThan24 = paperIso !== null ? isOlderThan24h(paperIso, nowIso) : false;
  const supervisorRequired = olderThan24 && role !== "SUPERVISOR";
  const timeOk = timeCheck !== null && timeCheck.ok && !supervisorRequired;

  const duplicate =
    paperIso !== null && tab === "entries"
      ? backfillDuplicateWarning(
          openSessions,
          {
            shortCode: code.trim() === "" ? null : code.trim().toUpperCase(),
            vehicleNo: plate.trim() === "" ? null : plate.trim(),
          },
          paperIso,
        )
      : null;
  const hasDuplicate = duplicate !== null && duplicate.duplicateOf.length > 0;

  // ---- entries: is the draft complete (no random code is drawn until saving) -----------------
  const entryIssue: BackfillEntryIssue | null =
    tab === "entries"
      ? backfillEntryIssue({
          classId,
          zoneId,
          plate,
          code,
          openCodes: new Set(openSessions.map((row) => row.shortCode)),
        })
      : null;

  // ---- exits: which vehicle, and what would be written ---------------------------------------
  const exitLookup: ExitLookup = (() => {
    if (tab !== "exits") return { state: "idle" };
    const typedCode = code.trim();
    const typedPlate = plate.trim();
    let outcome: FindOutcome;
    let via: "CODE" | "LOOKUP";
    if (typedCode !== "") {
      const resolved = resolveExitInput({ kind: "code", typed: typedCode }, port.config.facilityId);
      if (resolved.kind !== "ok") return { state: "invalidCode" };
      outcome = lookupExitSession(resolved, openSessions);
      via = "CODE";
    } else if (typedPlate !== "") {
      outcome = lostTokenSearch({ kind: "plate", plate: typedPlate }, openSessions);
      via = "LOOKUP";
    } else {
      return { state: "idle" };
    }
    if (outcome.kind === "none") return { state: "none" };
    if (outcome.kind === "many") return { state: "many" };
    return { state: "one", session: outcome.session, via };
  })();

  const amount = parseRupeeInput(amountText);
  const typedAmount = amountText.trim() !== "";
  const exitPlan: BackfillExitPlan | null =
    exitLookup.state === "one" && paperIso !== null
      ? planBackfillExit({
          session: exitLookup.session,
          paperExitIso: paperIso,
          tariffs: port.config.tariffs,
          mode: exitMode,
          typedAmountPaise: typedAmount ? (amount === null ? Number.NaN : amount) : null,
          reasonCode,
          note: note.trim() === "" ? null : note,
          method: exitLookup.via,
          entryEventId: entryEventIdFor(events, exitLookup.session.sessionId),
        })
      : null;

  const counts = countBackfilled(events, nowIso);
  const canSave =
    loggedIn &&
    !saving &&
    timeOk &&
    (!hasDuplicate || duplicateChecked) &&
    (tab === "entries" ? entryIssue === null : exitPlan !== null && exitPlan.ok);

  function clearFields() {
    setTimeText("");
    setClassId(null);
    setZoneId(null);
    setPlate("");
    setCode("");
    setExitMode(null);
    setAmountText("");
    setReasonCode(null);
    setNote("");
    setDuplicateChecked(false);
  }

  function edited() {
    setSaved(null);
    setSaveError(null);
  }

  async function saveEntry() {
    if (!canSave || paperIso === null) return;
    // The session id and the free token code are drawn here, once, at save time.
    const entryPlan = planBackfillEntry({
      classId,
      zoneId,
      plate,
      code,
      openCodes: new Set(openSessions.map((row) => row.shortCode)),
      facilityId: port.config.facilityId,
    });
    if (!entryPlan.ok) return;
    const release = submissionGuard.tryAcquire();
    if (release === null) return;
    setSaving(true);
    setSaveError(null);
    setSaved(null);
    try {
      await writeEvent(
        port.writeDeps,
        {
          type: "ENTRY",
          session_id: entryPlan.sessionId,
          payload: entryPlan.payload,
        },
        { paperTimeIso: paperIso },
      );
      port.registry.record({
        sessionId: entryPlan.sessionId,
        shortCode: entryPlan.shortCode,
        vehicleClass: entryPlan.payload.vehicle_class,
        vehicleNo: entryPlan.vehicleNo,
        enteredAt: paperIso,
        zoneId: entryPlan.payload.zone_id,
      });
      // dev-mode occupancy adaptation (FakeSync-only; a real client's snapshot replaces this)
      port.devClient.attachSessionZone(entryPlan.sessionId, entryPlan.payload.zone_id);
      port.bump();
      addLogLine("backfill entry saved", new Date().toISOString());
      setSaved({ kind: "entry", code: entryPlan.shortCode });
      clearFields();
    } catch (error) {
      setSaveError(t("errors.writeRejected", { detail: describe(error) }));
      addLogLine(`backfill entry write failed: ${describe(error)}`, new Date().toISOString());
    } finally {
      release();
      setSaving(false);
    }
  }

  async function saveExit() {
    if (!canSave || paperIso === null || exitLookup.state !== "one") return;
    if (exitPlan === null || !exitPlan.ok) return;
    const release = submissionGuard.tryAcquire();
    if (release === null) return;
    setSaving(true);
    setSaveError(null);
    setSaved(null);
    try {
      await writeExit(port.writeDeps, exitPlan.bundle, { paperTimeIso: paperIso });
      port.registry.close(exitLookup.session.sessionId);
      port.bump();
      addLogLine(
        exitPlan.typedAmount ? "backfill exit saved (typed amount)" : "backfill exit saved",
        new Date().toISOString(),
      );
      setSaved({ kind: "exit", amount: formatPaise(exitPlan.farePaise) });
      clearFields();
    } catch (error) {
      setSaveError(t("errors.writeRejected", { detail: describe(error) }));
      addLogLine(`backfill exit write failed: ${describe(error)}`, new Date().toISOString());
    } finally {
      release();
      setSaving(false);
    }
  }

  function entryIssueText(issue: BackfillEntryIssue): string {
    switch (issue) {
      case "CLASS_REQUIRED":
        return t("backfill.classRequired");
      case "ZONE_REQUIRED":
        return t("backfill.zoneRequired");
      case "PLATE_INVALID":
        return t("entry.plateInvalid");
      case "CODE_INVALID":
        return t("backfill.codeInvalid");
      case "CODE_IN_USE":
        return t("backfill.codeInUse");
    }
  }

  function exitIssueText(plan: BackfillExitPlan, entryAt: string): string | null {
    if (plan.ok) return null;
    switch (plan.issue) {
      case "MODE_REQUIRED":
        return t("backfill.modeRequired");
      case "AMOUNT_INVALID":
        return t("backfill.invalidAmount");
      case "REASON_REQUIRED":
        return t("backfill.reasonRequired");
      case "NOTE_REQUIRED":
        return t("backfill.noteRequired");
      case "EXIT_BEFORE_ENTRY":
        return t("backfill.exitBeforeEntry", { time: istClockTime(Date.parse(entryAt)) });
      case "NO_TARIFF":
        return t("backfill.noTariff");
      case "FARE_ERROR":
        return t("backfill.fareError");
      case "ENTRY_EVENT_MISSING":
        return t("backfill.entryMissing");
    }
  }

  return (
    <Screen title={t("backfill.title")} onBack={() => router.back()}>
      <Tabs
        options={[
          { key: "entries", label: t("backfill.tabEntries") },
          { key: "exits", label: t("backfill.tabExits") },
        ]}
        active={tab}
        onSelect={(key) => {
          setTab(key === "exits" ? "exits" : "entries");
          setDuplicateChecked(false);
          edited();
        }}
      />

      {!loggedIn && <Note tone="warn">{t("backfill.loginFirst")}</Note>}

      <Field
        label={`${t("backfill.paperTime")} · ${t("backfill.hintTime")}`}
        value={timeText}
        onChangeText={(raw) => {
          setTimeText(raw);
          edited();
        }}
        placeholder={t("backfill.timeExample")}
      />
      {timeText.trim() !== "" && paperIso === null && (
        <Note tone="danger">{t("backfill.invalidTime")}</Note>
      )}
      {timeCheck !== null && !timeCheck.ok && timeCheck.issue === "FUTURE" && (
        <Note tone="danger">{t("backfill.futureRejected")}</Note>
      )}
      {timeCheck !== null && !timeCheck.ok && timeCheck.issue === "OLDER_THAN_24H" && (
        <Note tone="danger">{t("backfill.older24")}</Note>
      )}
      {resolvedTime !== null && resolvedTime.ok && (
        <Muted>{`→ ${istClockTime(Date.parse(resolvedTime.iso))} IST`}</Muted>
      )}

      {tab === "entries" && (
        <View>
          <Text style={styles.label}>{t("backfill.vehicleClass")}</Text>
          {port.config.classes.map((candidate) => (
            <ToggleRow
              key={candidate}
              label={t(`classes.${candidate}`)}
              active={classId === candidate}
              onPress={() => {
                setClassId(candidate);
                setZoneId(null);
                edited();
              }}
            />
          ))}
          {classId !== null && (
            <View>
              <Text style={styles.label}>{t("backfill.zone")}</Text>
              {port.config.zones
                .filter((zone) => zone.vehicle_class.includes(classId))
                .map((zone) => (
                  <ToggleRow
                    key={zone.id}
                    label={zone.id}
                    active={zoneId === zone.id}
                    onPress={() => {
                      setZoneId(zone.id);
                      edited();
                    }}
                  />
                ))}
            </View>
          )}
          <Field
            label={t("backfill.plateHint")}
            value={plate}
            onChangeText={(raw) => {
              setPlate(raw);
              setDuplicateChecked(false);
              edited();
            }}
          />
          <Field
            label={t("backfill.codeHint")}
            value={code}
            onChangeText={(raw) => {
              setCode(raw);
              setDuplicateChecked(false);
              edited();
            }}
          />
          {entryIssue !== null &&
            (classId !== null || code.trim() !== "" || plate.trim() !== "") && (
              <Note tone="warn">{entryIssueText(entryIssue)}</Note>
            )}
        </View>
      )}

      {tab === "exits" && (
        <View>
          <Muted>{t("backfill.exitIdentify")}</Muted>
          <Field
            label={t("backfill.exitCodeHint")}
            value={code}
            onChangeText={(raw) => {
              setCode(raw);
              edited();
            }}
          />
          <Field
            label={t("backfill.exitPlateHint")}
            value={plate}
            onChangeText={(raw) => {
              setPlate(raw);
              edited();
            }}
          />
          {exitLookup.state === "invalidCode" && (
            <Note tone="danger">{t("backfill.codeInvalid")}</Note>
          )}
          {exitLookup.state === "none" && <Note tone="warn">{t("backfill.sessionNone")}</Note>}
          {exitLookup.state === "many" && <Note tone="warn">{t("backfill.sessionMany")}</Note>}
          {exitLookup.state === "one" && (
            <Muted>
              {`${t(`classes.${exitLookup.session.vehicleClass}`)} · ${exitLookup.session.shortCode} · ${istClockTime(Date.parse(exitLookup.session.enteredAt))} IST`}
            </Muted>
          )}

          <Text style={styles.label}>{t("backfill.exitMode")}</Text>
          {(["CASH", "UPI"] as const).map((candidate) => (
            <ToggleRow
              key={candidate}
              label={candidate === "CASH" ? t("payment.cash") : t("payment.upi")}
              active={exitMode === candidate}
              onPress={() => {
                setExitMode(candidate);
                edited();
              }}
            />
          ))}
          <Field
            label={t("backfill.amount")}
            value={amountText}
            onChangeText={(raw) => {
              setAmountText(raw);
              edited();
            }}
            inputMode="decimal"
            placeholder={t("backfill.amountExample")}
          />
          {typedAmount && amount === null && (
            <Note tone="danger">{t("backfill.invalidAmount")}</Note>
          )}
          {typedAmount && (
            <View>
              <Text style={styles.label}>{t("backfill.amountReason")}</Text>
              {OVERRIDE_REASON_CODES.map((candidate) => (
                <ToggleRow
                  key={candidate}
                  label={t(`override.reasonLabel.${candidate}`)}
                  active={reasonCode === candidate}
                  onPress={() => {
                    setReasonCode(candidate);
                    edited();
                  }}
                />
              ))}
              {reasonCode === "OTHER" && (
                <Field
                  label={t("backfill.noteHint")}
                  value={note}
                  onChangeText={(raw) => {
                    setNote(raw);
                    edited();
                  }}
                  multiline
                  maxLength={200}
                />
              )}
            </View>
          )}
          {exitPlan !== null && exitPlan.ok && (
            <Note tone="ok">
              {exitPlan.typedAmount
                ? formatPaise(exitPlan.farePaise)
                : t("backfill.fareFromTariff", { amount: formatPaise(exitPlan.farePaise) })}
            </Note>
          )}
          {exitPlan !== null && !exitPlan.ok && exitLookup.state === "one" && (
            <Note tone="warn">{exitIssueText(exitPlan, exitLookup.session.enteredAt)}</Note>
          )}
        </View>
      )}

      {hasDuplicate && (
        <View>
          <Note tone="warn">
            {t("backfill.duplicate", {
              time: istClockTime(Date.parse(duplicate.duplicateOf[0]?.enteredAt ?? nowIso)),
            })}
          </Note>
          <ToggleRow
            label={t("backfill.duplicateConfirm")}
            active={duplicateChecked}
            onPress={() => setDuplicateChecked((value) => !value)}
          />
        </View>
      )}

      {saveError !== null && <Note tone="danger">{saveError}</Note>}
      {saved !== null && (
        <Note tone="ok">
          {saved.kind === "entry"
            ? t("backfill.savedEntry", { code: saved.code })
            : t("backfill.savedExit", { amount: saved.amount })}
        </Note>
      )}

      <BigButton
        title={
          saving
            ? t("entry.saving")
            : tab === "entries"
              ? t("backfill.saveEntry")
              : t("backfill.saveExit")
        }
        onPress={() => void (tab === "entries" ? saveEntry() : saveExit())}
        disabled={!canSave}
      />
      <Muted>{t("backfill.countToday", { entries: counts.entries, exits: counts.exits })}</Muted>
    </Screen>
  );
}

const styles = StyleSheet.create({
  label: { marginTop: 12, marginBottom: 2, color: P.muted, fontSize: 13 },
});
