import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useRouter } from "expo-router";

import { createSubmissionGuard } from "../../src/auth/submissionGuard";
import { loadDeviceCredentials, saveDeviceCredentials } from "../../src/auth/deviceCredentials";
import { enrollmentFailureKey, requestEnrollment } from "../../src/auth/enrollment";
import { secureKv } from "../../src/ui/port";
import { Scanner } from "../../src/ui/Scanner";
import { useI18n } from "../../src/ui/useSyncState";
import { BigButton, Field, Muted, Note, Screen } from "../../src/ui/ui";
import { addLogLine } from "../../src/lib/log";

/**
 * Device enrollment (GATE-09 sequence 1-2, IC-05): scan the one-time `parkos-enroll:<code>` QR the
 * manager shows in the Console (or type the code), name the phone, and redeem the code with the
 * `enroll_device` function. The credentials it returns once are saved in `expo-secure-store`
 * (`src/auth/deviceCredentials.ts`); they never go to the log or onto the screen.
 *
 * Honesty notes:
 * - the function (PR #106) was not deployed or verified against a real Supabase project when this
 *   was written, so a real enrollment has never been run; the client is tested against its
 *   documented contract with a fake `fetch`;
 * - enrolling stores the identity only. The shell still runs on the demo data (`DEV_FAKE`), and
 *   no session or sync is started from here, so the screen says so instead of claiming a sync;
 * - a phone that already holds credentials, or whose stored record cannot be read, is NOT offered
 *   a second enrollment: a second code would create a second device row for the same phone;
 * - camera unavailable (permission/hardware) switches to a manual code field rather than a dead
 *   scanner.
 */

const ENROLL_PAYLOAD = /^parkos-enroll:([A-Za-z0-9._:-]+)$/;
const ENROLL_CODE = /^[A-Za-z0-9._:-]+$/;

export default function EnrollScreen() {
  const { t } = useI18n();
  const router = useRouter();

  const [code, setCode] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [manual, setManual] = useState("");
  const [unavailable, setUnavailable] = useState<"permission" | "camera" | null>(null);
  const [deviceName, setDeviceName] = useState(t("enroll.deviceNameDefault"));
  const [stored, setStored] = useState<"checking" | "none" | "enrolled" | "unreadable">("checking");
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const guard = useRef(createSubmissionGuard()).current;

  useEffect(() => {
    let cancelled = false;
    void loadDeviceCredentials(secureKv).then((result) => {
      if (cancelled) return;
      if (!result.ok) setStored("unreadable");
      else setStored(result.credentials === null ? "none" : "enrolled");
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function enroll() {
    if (code === null || busy || stored !== "none") return;
    const release = guard.tryAcquire();
    if (release === null) return;
    setBusy(true);
    setErrorKey(null);
    try {
      const outcome = await requestEnrollment({
        baseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
        anonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY,
        code,
        deviceName,
        fetchImpl: (url, init) => fetch(url, init),
      });
      if (!outcome.ok) {
        setErrorKey(enrollmentFailureKey(outcome.reason));
        // The reason code only: never the code, the password or the server's text.
        addLogLine(`device enrollment failed (${outcome.reason})`, new Date().toISOString());
        return;
      }
      const saved = await saveDeviceCredentials(secureKv, outcome.credentials);
      if (!saved.ok) {
        setErrorKey("enroll.saveFailed");
        addLogLine(
          "device enrolled on the server but credentials were not stored",
          new Date().toISOString(),
        );
        return;
      }
      setCode(null);
      setStored("enrolled");
      setDone(true);
      addLogLine("device enrolled; credentials stored", new Date().toISOString());
    } finally {
      release();
      setBusy(false);
    }
  }

  function acceptPayload(payload: string) {
    const match = ENROLL_PAYLOAD.exec(payload.trim());
    if (match === null || match[1] === undefined) {
      setInvalid(true);
      setCode(null);
      return;
    }
    setInvalid(false);
    setCode(match[1]);
    // The code itself is a one-time credential: log the fact, never the value.
    addLogLine("device enrollment code captured", new Date().toISOString());
  }

  function acceptManual(raw: string) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      setInvalid(true);
      return;
    }
    if (trimmed.startsWith("parkos-enroll:")) {
      acceptPayload(trimmed);
      return;
    }
    if (!ENROLL_CODE.test(trimmed)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setCode(trimmed);
    addLogLine("device enrollment code typed manually", new Date().toISOString());
  }

  return (
    <Screen title={t("enroll.title")} onBack={() => router.back()}>
      <Note>{t("enroll.scanHint")}</Note>

      {unavailable === null ? (
        <Scanner
          hint={t("enroll.scanHint")}
          onScanned={(payload) => acceptPayload(payload)}
          onUnavailable={(reason) => setUnavailable(reason)}
        />
      ) : (
        <View>
          <Muted>{t("enroll.manualEntry")}</Muted>
          <Field label={t("enroll.title")} value={manual} onChangeText={setManual} maxLength={80} />
          <BigButton
            title={t("common.confirm")}
            kind="secondary"
            onPress={() => acceptManual(manual)}
          />
        </View>
      )}

      {stored === "enrolled" && (
        <Note tone={done ? "ok" : "warn"}>
          {done ? t("enroll.enrolledNote") : t("enroll.alreadyEnrolled")}
        </Note>
      )}
      {stored === "unreadable" && <Note tone="danger">{t("enroll.credentialsUnreadable")}</Note>}

      {code !== null && stored === "none" && (
        <View>
          <Note tone="ok">{t("enroll.codeCaptured")}</Note>
          <Field
            label={t("enroll.deviceName")}
            value={deviceName}
            onChangeText={setDeviceName}
            maxLength={60}
          />
          {errorKey !== null && <Note tone="danger">{t(errorKey)}</Note>}
          <BigButton
            title={busy ? t("enroll.enrolling") : t("enroll.enrollButton")}
            onPress={() => void enroll()}
            disabled={busy}
          />
        </View>
      )}
      {invalid && <Note tone="danger">{t("enroll.invalidCode")}</Note>}

      <BigButton title={t("common.back")} kind="quiet" onPress={() => router.back()} />
    </Screen>
  );
}
