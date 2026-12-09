// SYNC-07 scenario generator. Seeded (mulberry32, reused from tools/load/events.js so two tools do not carry two
// copies of the same PRNG), so a run is reproducible from its seed alone. Produces 300 vehicles over a compressed
// virtual 6-hour window across two virtual gate devices, with the deliberate injections the spec names: one
// duplicate exit across devices, one exit whose entry arrives late (out-of-order sync), one skewed clock, plus the
// C3/C7 chaos cases that are expressed as properties of the event LIST rather than as network behaviour (see
// network.mjs for the outage/outage-flush chaos cases).
import { makeRng, shortCode, utcTime, uuidv7 } from "../load/events.js";

export const VEHICLE_CLASSES = ["CAR", "TWO_WHEELER"];
export const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/**
 * One event envelope (IC-01 shape, minus schema_version which the caller sets per-event so the SCHEMA_VERSION_TOO_OLD
 * injection can override exactly one of them).
 */
function envelope({ id, facilityId, deviceId, staffId, deviceTime, type, sessionId, payload }) {
  return {
    id,
    facility_id: facilityId,
    device_id: deviceId,
    staff_id: staffId,
    device_time: deviceTime,
    source: "LIVE",
    schema_version: 1,
    type,
    session_id: sessionId,
    payload,
  };
}

/**
 * @param {{
 *   seed: number, vehicles?: number, durationMs?: number,
 *   facilityId: string, zoneId: string,
 *   deviceAId: string, deviceBId: string, staffAId: string, staffBId: string,
 *   nowMs?: number,
 * }} opts
 * @returns {{ events: object[], injected: { duplicateExitEventId: string, lateEntryEventId: string,
 *   clockSkewEventId: string, schemaTooOldEventId: string, vehicleCount: number } }}
 */
export function generateScenario({
  seed,
  vehicles = 300,
  durationMs = SIX_HOURS_MS,
  facilityId,
  zoneId,
  deviceAId,
  deviceBId,
  staffAId,
  staffBId,
  // The one input NOT derived from the seed: the clock-skew injection (C6) must be ahead of whatever the real
  // database's clock reads when run.mjs actually submits it, which is inherently a real-world moment, not
  // something a seed can encode. Taking it as an explicit parameter (default Date.now(), the caller's own "now")
  // rather than reading Date.now() internally is what keeps this function itself pure and reproducible: the same
  // seed AND the same nowMs always produce the identical event list, which is the property a reviewer (Akanksha)
  // found broken when it read Date.now() directly -- two calls in the same test, a seed apart in time only by
  // however long a few lines of code take to run, could and did produce different timestamps.
  nowMs = Date.now(),
}) {
  const rng = makeRng(seed);
  const devices = [
    { id: deviceAId, staffId: staffAId },
    { id: deviceBId, staffId: staffBId },
  ];
  const startMs = Date.parse("2026-10-01T00:00:00Z");
  const events = [];

  // One ENTRY/EXIT pair per vehicle, arrival spread evenly (with jitter) over the window, dwell time 2 to 45
  // virtual minutes, device picked at random per vehicle (a vehicle's own entry and exit are normally the same
  // device -- the cross-device duplicate-exit injection below is what deliberately breaks that for one vehicle).
  const sessions = [];
  for (let i = 0; i < vehicles; i++) {
    const arrivalMs =
      startMs + Math.floor((durationMs * i) / vehicles) + Math.floor(rng() * 10_000);
    const dwellMs = (2 + Math.floor(rng() * 43)) * 60_000;
    const device = devices[Math.floor(rng() * devices.length)];
    const vehicleClass = VEHICLE_CLASSES[Math.floor(rng() * VEHICLE_CLASSES.length)];
    const sessionId = uuidv7(arrivalMs, rng);
    const entryId = uuidv7(arrivalMs, rng);
    const exitId = uuidv7(arrivalMs + dwellMs, rng);
    sessions.push({
      sessionId,
      entryId,
      exitId,
      device,
      vehicleClass,
      arrivalMs,
      exitMs: arrivalMs + dwellMs,
    });
  }

  for (const s of sessions) {
    events.push(
      envelope({
        id: s.entryId,
        facilityId,
        deviceId: s.device.id,
        staffId: s.device.staffId,
        deviceTime: utcTime(s.arrivalMs),
        type: "ENTRY",
        sessionId: s.sessionId,
        payload: { vehicle_class: s.vehicleClass, zone_id: zoneId, short_code: shortCode(rng) },
      }),
    );
    events.push(
      envelope({
        id: s.exitId,
        facilityId,
        deviceId: s.device.id,
        staffId: s.device.staffId,
        deviceTime: utcTime(s.exitMs),
        type: "EXIT",
        sessionId: s.sessionId,
        payload: { fare_paise: (1 + Math.floor(rng() * 40)) * 100, exit_method: "SCAN" },
      }),
    );
  }

  // Injection 1: a duplicate exit across devices (C5 -- "two phones exit the same vehicle offline"). The other
  // device independently records its own EXIT for a session it did not see close; same session_id, a different id.
  const dupTarget = sessions[Math.floor(rng() * sessions.length)];
  const otherDevice = devices.find((d) => d.id !== dupTarget.device.id);
  const duplicateExitEventId = uuidv7(dupTarget.exitMs + 1000, rng);
  events.push(
    envelope({
      id: duplicateExitEventId,
      facilityId,
      deviceId: otherDevice.id,
      staffId: otherDevice.staffId,
      deviceTime: utcTime(dupTarget.exitMs + 1000),
      type: "EXIT",
      sessionId: dupTarget.sessionId,
      payload: { fare_paise: (1 + Math.floor(rng() * 40)) * 100, exit_method: "SCAN" },
    }),
  );

  // Injection 2: an exit whose entry arrives late. Picks a DIFFERENT session so it does not interact with
  // injection 1; its ENTRY is moved to the end of the event list (run.mjs/network.mjs send events in list order
  // within a device's own stream, so moving it here is what "arrives late" means for this harness).
  const lateTarget = sessions.find((s) => s.sessionId !== dupTarget.sessionId);
  const lateEntryEventId = lateTarget.entryId;
  const entryIdx = events.findIndex((e) => e.id === lateEntryEventId);
  const [lateEntryEvent] = events.splice(entryIdx, 1);
  events.push(lateEntryEvent);

  // Injection 3: a skewed clock (C6 -- "clock a day ahead"). device_time set a day ahead of when the harness will
  // actually send it; the conflict detector flags LIVE events whose device_time is ahead of received_at.
  const skewTarget = sessions.find(
    (s) => s.sessionId !== dupTarget.sessionId && s.sessionId !== lateTarget.sessionId,
  );
  const clockSkewEventId = uuidv7(skewTarget.exitMs, rng);
  events.push(
    envelope({
      id: clockSkewEventId,
      facilityId,
      deviceId: skewTarget.device.id,
      staffId: skewTarget.device.staffId,
      deviceTime: utcTime(nowMs + 24 * 60 * 60 * 1000),
      type: "EXIT",
      // A fresh session (not skewTarget.sessionId: reusing it would also trip DUPLICATE_EXIT, conflating two
      // injections into one event and making the oracle's "every conflict present was injected, and every
      // injected conflict present" assertion ambiguous about which rule produced which conflict).
      sessionId: uuidv7(skewTarget.exitMs + 2000, rng),
      payload: { fare_paise: 100, exit_method: "SCAN" },
    }),
  );

  // Injection 4 (C7 -- "build below minimum version"): one otherwise-ordinary EXIT sent with schema_version 0, well
  // below min_supported_schema_version() (1 at the time of writing) -- ingest_events rejects it directly
  // (SCHEMA_VERSION_TOO_OLD) rather than this being an HTTP-layer concern, so it needs no real network boundary.
  const versionTarget = sessions.find(
    (s) =>
      s.sessionId !== dupTarget.sessionId &&
      s.sessionId !== lateTarget.sessionId &&
      s.sessionId !== skewTarget.sessionId,
  );
  const schemaTooOldEvent = envelope({
    id: uuidv7(versionTarget.exitMs, rng),
    facilityId,
    deviceId: versionTarget.device.id,
    staffId: versionTarget.device.staffId,
    deviceTime: utcTime(versionTarget.exitMs),
    type: "EXIT",
    sessionId: uuidv7(versionTarget.exitMs + 3000, rng),
    payload: { fare_paise: 100, exit_method: "SCAN" },
  });
  schemaTooOldEvent.schema_version = 0;
  events.push(schemaTooOldEvent);

  return {
    events,
    injected: {
      duplicateExitEventId,
      lateEntryEventId,
      clockSkewEventId,
      schemaTooOldEventId: schemaTooOldEvent.id,
      vehicleCount: vehicles,
    },
  };
}
