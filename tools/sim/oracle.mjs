// SYNC-07's independent oracle: replays the SAME rules the SQL triggers implement (0004_ingest_events.sql,
// 0005_open_sessions.sql, 0006_conflict_detector.sql) in plain JavaScript, over the event list in the exact order
// run.mjs will actually submit it. This is a second, separate implementation of those rules -- not a read of
// scenario.mjs's own injection bookkeeping -- so it can catch a real regression in the SQL side, which is the
// entire point of an oracle (member-01-afzal.md, SYNC-07 step 4.2: "computes expected events, sessions and zone
// counts without using the sync code").
//
// Deliberately NOT modelled (kept out so this stays a small, exact reimplementation of the rules that matter to
// SYNC-07's own assertions, not a second copy of the whole schema): DUPLICATE_ENTRY (scenario.mjs never sets a
// vehicle_no, so it cannot occur) and zone occupancy counts (SYNC-04's own computeOccupancy already has a
// thoroughly tested independent implementation and its own oracle-style property tests; re-deriving zone counts a
// third time here would test occupancy.ts against itself, not against the SQL side).
export const MIN_SCHEMA_VERSION = 1; // min_supported_schema_version() at the time of writing (0004_ingest_events.sql)
export const CLOCK_SKEW_THRESHOLD_MS = 5 * 60_000; // 0006_conflict_detector.sql's clock_skew_seconds default

/**
 * @param {object[]} events IC-01 envelopes, in the exact order they will be submitted.
 * @param {number} receivedAtMs Wall-clock time to compare each LIVE event's device_time against, approximating
 *   each event's real `received_at` (the actual run submits everything within seconds of this, so the
 *   approximation cannot cross the 5-minute/24-hour margins this harness's own injections use).
 */
export function computeOracle(events, receivedAtMs = Date.now()) {
  let accepted = 0;
  let rejected = 0;
  const openSessions = new Set();
  const seenEntryFor = new Set(); // sessions with an accepted ENTRY inserted so far
  const seenExitFor = new Map(); // sessionId -> first accepted EXIT's event id
  const conflicts = []; // { type, key, status }

  for (const event of events) {
    if (event.schema_version < MIN_SCHEMA_VERSION) {
      rejected += 1;
      continue; // 0004: SCHEMA_VERSION_TOO_OLD -- never reaches events, so no trigger runs for it
    }
    accepted += 1;

    if (event.type === "ENTRY") {
      if (!seenExitFor.has(event.session_id)) {
        openSessions.add(event.session_id);
        seenEntryFor.add(event.session_id);
      }
      // 0006: a later ENTRY resolves a matching open ORPHAN_EXIT for the same session.
      const orphan = conflicts.find(
        (c) => c.type === "ORPHAN_EXIT" && c.key === event.session_id && c.status === "OPEN",
      );
      if (orphan) orphan.status = "RESOLVED";
    } else if (event.type === "EXIT") {
      openSessions.delete(event.session_id);
      if (event.source === "LIVE" && event.device_time) {
        const skewMs = Date.parse(event.device_time) - receivedAtMs;
        if (skewMs > CLOCK_SKEW_THRESHOLD_MS) {
          conflicts.push({ type: "CLOCK_SKEW", key: event.id, status: "OPEN" });
        }
      }
      if (seenExitFor.has(event.session_id)) {
        // 0006: a second EXIT for a session already closed -- DUPLICATE_EXIT (one conflict per session, "create
        // only if none open for that session").
        if (!conflicts.some((c) => c.type === "DUPLICATE_EXIT" && c.key === event.session_id)) {
          conflicts.push({ type: "DUPLICATE_EXIT", key: event.session_id, status: "OPEN" });
        }
      } else {
        seenExitFor.set(event.session_id, event.id);
        if (!seenEntryFor.has(event.session_id)) {
          // 0006: an EXIT with no ENTRY seen yet -- ORPHAN_EXIT, auto-resolved if/when the ENTRY shows up later.
          conflicts.push({ type: "ORPHAN_EXIT", key: event.session_id, status: "OPEN" });
        }
      }
    }
  }

  return {
    accepted,
    rejected,
    openSessionCount: openSessions.size,
    conflicts,
  };
}
