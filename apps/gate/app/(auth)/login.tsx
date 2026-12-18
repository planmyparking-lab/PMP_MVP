import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";

import {
  LOCKOUT_MAX_FAILS,
  isLocked,
  lockRemainingMs,
  recordFailedAttempt,
  recordSuccessfulLogin,
  type LockoutRecord,
} from "../../src/auth/lockout";
import { countsTowardLockout, verifyPin } from "../../src/auth/pinAuth";
import { runPinBenchmark } from "../../src/auth/pinBenchmark";
import { loginStalenessGate, pinShapeError } from "../../src/auth/pinSession";
import { createSubmissionGuard } from "../../src/auth/submissionGuard";
import { useHealth, useI18n } from "../../src/ui/useSyncState";
import { lockoutElapsedNow, usePortRequired } from "../../src/ui/port";
import { BigButton, Muted, Note, Screen, ToggleRow } from "../../src/ui/ui";
import { addLogLine } from "../../src/lib/log";
import { DEV_CONTROLS_ENABLED } from "../../src/lib/buildMode";

/**
 * Login screen (GATE-09 sequences 1-5): staff picker, PIN input, the 5-fail/5-minute lockout
 * countdown, the 14-day (or never-synced) staleness gate, and the labeled dev bypass.
 *
 * How a login is decided:
 * - the PIN is verified on the phone against the synced IC-06 record (`pinAuth.verifyPin`,
 *   PBKDF2-HMAC-SHA256 as decided in OQ-74): no network call, so it works in airplane mode;
 * - only a real mismatch counts toward the 5-fail lockout. A guard with no PIN on this phone, a
 *   deactivated guard or an unreadable record is refused with its own message and is NOT counted,
 *   because none of those is a wrong guess;
 * - the failed attempt is held in memory before it is persisted, so a failed save can never give
 *   free retries (and PIN actions stay blocked when the save fails, see port.tsx);
 * - the 14-day / never-synced staleness gate refuses the login itself, not just the banner;
 * - the lockout record is the restored one (port.lockout; restart-rollback aware per
 *   pinSession.ts) and every mutation is persisted through port.persistLockoutElapsed;
 * - the dev bypass and the simulated wrong PIN exist only in a labelled DEV build.
 */

export default function LoginScreen() {
  const port = usePortRequired();
  const { t } = useI18n();
  const router = useRouter();
  const health = useHealth(port.client);

  const [staffId, setStaffId] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [record, setRecord] = useState<LockoutRecord>(port.lockout.record);
  const [busy, setBusy] = useState(false);
  const [benchText, setBenchText] = useState<string | null>(null);
  const [benchRunning, setBenchRunning] = useState(false);
  const submissionGuard = useRef(createSubmissionGuard()).current;
  const [, tick] = useState(0);
  const lockoutReady = port.lockoutLoadStatus === "ready";

  // 1 s re-render drives the lockout countdown while it is active.
  useEffect(() => {
    const interval = setInterval(() => tick((value) => value + 1), 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (lockoutReady) setRecord(port.lockout.record);
  }, [lockoutReady, port.lockout.record]);

  const locked = isLocked(record, lockoutElapsedNow());
  const remainingSeconds = Math.ceil(
    Math.max(0, lockRemainingMs(record, lockoutElapsedNow())) / 1000,
  );
  const stale = loginStalenessGate(health?.lastSyncAt ?? null, Date.now());

  async function submit() {
    if (!lockoutReady || busy || locked) return;
    if (pinShapeError(pin) !== null) {
      setError(t("login.wrongLength"));
      return;
    }
    const candidate = port.config.staff.find((row) => row.staffId === staffId);
    if (candidate === undefined) {
      setError(t("login.chooseStaff"));
      return;
    }
    if (!stale.ok) {
      setError(
        stale.reason === "NEVER_SYNCED"
          ? t("login.stalenessNever")
          : t("login.stalenessDays", { days: Math.floor(stale.daysOld) }),
      );
      return;
    }
    const release = submissionGuard.tryAcquire();
    if (release === null) return;
    setBusy(true);
    setError(null);
    try {
      let result;
      try {
        result = await verifyPin(candidate.staffId, pin, {
          staffId: candidate.staffId,
          pinHash: candidate.pinHash,
          pinSalt: candidate.pinSalt,
          active: candidate.active !== false,
        });
      } catch {
        setError(t("login.verifyFailed"));
        return;
      }

      if (result.ok) {
        const cleared = recordSuccessfulLogin();
        try {
          await port.persistLockoutElapsed(cleared);
        } catch {
          setError(t("login.lockoutPersistenceFailed"));
          return;
        }
        setRecord(cleared);
        port.setStaffSession({
          staffId: candidate.staffId,
          name: candidate.name,
          role: candidate.role,
          startedAtIso: new Date().toISOString(),
        });
        addLogLine("PIN login succeeded", new Date().toISOString());
        setPin("");
        router.replace("/");
        return;
      }

      if (countsTowardLockout(result)) {
        const next = recordFailedAttempt(record, lockoutElapsedNow());
        setRecord(next); // in memory first: a failed save must not hand out free retries
        setPin("");
        try {
          await port.persistLockoutElapsed(next);
        } catch {
          setError(t("login.lockoutPersistenceFailed"));
          return;
        }
        if (!isLocked(next, lockoutElapsedNow())) {
          setError(t("login.wrongPin", { left: LOCKOUT_MAX_FAILS - next.failCount }));
        }
        addLogLine(
          `PIN login failed (counted ${next.failCount}/${LOCKOUT_MAX_FAILS})`,
          new Date().toISOString(),
        );
        return;
      }

      // Not a wrong guess: nothing is counted toward the lockout.
      setError(
        result.reason === "NO_PIN_SET"
          ? t("login.pinNotSet")
          : result.reason === "INACTIVE"
            ? t("login.staffInactive")
            : result.reason === "BAD_PIN_SHAPE"
              ? t("login.wrongLength")
              : t("login.recordUnreadable"),
      );
      addLogLine(`PIN login refused (${result.reason}); not counted`, new Date().toISOString());
    } finally {
      release();
      setBusy(false);
    }
  }

  async function simulateWrongPin() {
    if (!DEV_CONTROLS_ENABLED || !lockoutReady || locked) return;
    const release = submissionGuard.tryAcquire();
    if (release === null) return;
    setBusy(true);
    try {
      const next = recordFailedAttempt(record, lockoutElapsedNow());
      await port.persistLockoutElapsed(next);
      setRecord(next);
    } catch {
      setError(t("login.lockoutPersistenceFailed"));
      return;
    } finally {
      release();
      setBusy(false);
    }
    addLogLine("DEV: simulated wrong PIN counted toward the lockout", new Date().toISOString());
  }

  async function devBypass() {
    if (!DEV_CONTROLS_ENABLED || !lockoutReady) return;
    const staff = port.config.staff.find((row) => row.staffId === staffId);
    if (staff === undefined) {
      setError(t("login.chooseStaff"));
      return;
    }
    const release = submissionGuard.tryAcquire();
    if (release === null) return;
    setBusy(true);
    // Successful login clears the counter (lockout rule) — through the SAME persist path even on
    // a bypass row, so the persisted state matches what the screen did.
    const cleared = recordSuccessfulLogin();
    try {
      await port.persistLockoutElapsed(cleared);
    } catch {
      setError(t("login.lockoutPersistenceFailed"));
      return;
    } finally {
      release();
      setBusy(false);
    }
    setRecord(cleared);
    port.setStaffSession({
      staffId: staff.staffId,
      name: staff.name,
      role: staff.role,
      startedAtIso: new Date().toISOString(),
    });
    addLogLine(
      `dev bypass session opened as ${staff.name} (no PIN verify)`,
      new Date().toISOString(),
    );
    setError(null);
    setPin("");
    router.replace("/");
  }

  /** DEV only: time the real PIN check on this phone (T-GATE-09-U2). Uses a fixed test vector, not
   * any guard's PIN, and never touches the lockout counter. */
  async function timePinCheck() {
    if (!DEV_CONTROLS_ENABLED || benchRunning) return;
    setBenchRunning(true);
    setBenchText(null);
    try {
      const result = await runPinBenchmark(() => performance.now());
      const line = `PIN check, ${result.runs} runs: median ${Math.round(result.medianMs)} ms, first ${Math.round(result.firstMs)} ms, fastest ${Math.round(result.minMs)} ms, slowest ${Math.round(result.maxMs)} ms`;
      addLogLine(line, new Date().toISOString());
      setBenchText(
        result.allCorrect
          ? t("login.devBenchResult", {
              runs: result.runs,
              median: Math.round(result.medianMs),
              first: Math.round(result.firstMs),
              min: Math.round(result.minMs),
              max: Math.round(result.maxMs),
            })
          : t("login.devBenchWrong"),
      );
    } catch {
      setBenchText(t("login.devBenchWrong"));
    } finally {
      setBenchRunning(false);
    }
  }

  async function retryLockoutLoad() {
    const release = submissionGuard.tryAcquire();
    if (release === null) return;
    setBusy(true);
    try {
      const recovered = await port.retryLockoutLoad();
      setError(recovered ? null : t("login.lockoutUnavailable"));
    } finally {
      release();
      setBusy(false);
    }
  }

  return (
    <Screen title={t("login.title")} onBack={() => router.back()}>
      {port.lockout.rollbackDetected && <Note tone="warn">{t("login.rollbackDetected")}</Note>}
      {!lockoutReady && (
        <View>
          <Note tone="danger">
            {port.lockoutLoadStatus === "loading"
              ? t("login.lockoutLoading")
              : t("login.lockoutUnavailable")}
          </Note>
          {port.lockoutLoadStatus === "error" && (
            <BigButton
              title={t("login.retryLockout")}
              kind="secondary"
              onPress={() => void retryLockoutLoad()}
              disabled={busy}
            />
          )}
        </View>
      )}

      <Text style={styles.label}>{t("login.chooseStaff")}</Text>
      {port.config.staff
        .filter((candidate) => candidate.active !== false)
        .map((candidate) => (
          <ToggleRow
            key={candidate.staffId}
            label={`${candidate.name} · ${candidate.role}`}
            active={staffId === candidate.staffId}
            onPress={() => setStaffId(candidate.staffId)}
          />
        ))}

      <Text style={styles.label}>{t("login.pinPrompt")}</Text>
      <TextInput
        style={[styles.pin, locked && styles.pinDisabled]}
        value={pin}
        onChangeText={(raw) => {
          setPin(raw.replace(/\D/g, "").slice(0, 6));
        }}
        keyboardType="number-pad"
        secureTextEntry
        maxLength={6}
        editable={lockoutReady && !locked && !busy}
        accessibilityLabel={t("login.pinPrompt")}
      />
      {error !== null && <Note tone="danger">{error}</Note>}

      {locked ? (
        <Note tone="danger">
          {t("login.lockout", {
            minutes: Math.floor(remainingSeconds / 60),
            seconds: remainingSeconds % 60,
          })}
        </Note>
      ) : (
        <BigButton
          title={busy ? t("login.verifying") : t("login.title")}
          onPress={() => void submit()}
          disabled={!lockoutReady || busy}
        />
      )}

      {!stale.ok && (
        <View>
          <Note tone="warn">
            {stale.reason === "NEVER_SYNCED"
              ? t("login.stalenessNever")
              : t("login.stalenessDays", { days: Math.floor(stale.daysOld) })}
          </Note>
        </View>
      )}

      {DEV_CONTROLS_ENABLED && (
        <>
          <View>
            <Note>{t("login.devBypassBody")}</Note>
            <BigButton title={t("login.devBypass")} kind="secondary" onPress={() => devBypass()} />
          </View>

          <View>
            <Muted>{t("login.devSimulateWrongPin")}</Muted>
            <BigButton
              title={t("login.devSimulateWrongPin")}
              kind="quiet"
              onPress={() => simulateWrongPin()}
              disabled={!lockoutReady || locked || busy}
            />
          </View>

          <View>
            <BigButton
              title={benchRunning ? t("login.devBenchBusy") : t("login.devBench")}
              kind="quiet"
              onPress={() => void timePinCheck()}
              disabled={benchRunning}
            />
            {benchText !== null && <Note>{benchText}</Note>}
          </View>
        </>
      )}

      <BigButton
        title={t("enroll.title")}
        kind="secondary"
        onPress={() => router.push("/enroll")}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  label: { marginTop: 12, marginBottom: 2, fontSize: 13 },
  pin: {
    borderWidth: 1,
    borderColor: "#8895a7",
    borderRadius: 8,
    paddingVertical: 14,
    fontSize: 24,
    textAlign: "center",
    letterSpacing: 8,
  },
  pinDisabled: { opacity: 0.4 },
});
