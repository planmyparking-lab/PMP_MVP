// SYNC-07's "network.ts": this harness drives ingest_events directly against a local Postgres (see db.mjs), never
// over real HTTP, so there is no real proxy to toggle -- this is the in-process fake transport the spec itself
// names as the fallback for when Toxiproxy is not installable ("record that the network layer was not covered").
// What this module models instead is the ordering/batching effect an outage has on one device's own upload
// stream: a device buffers everything while offline and sends it in one batch on reconnect, which is the part of
// "the network" that actually changes what the conflict detector and open_sessions projection see, and so the
// part worth simulating headlessly.
import { chunk } from "../load/events.js";

export const MAX_BATCH = 500; // ingest_events' own per-call limit (0004_ingest_events.sql)

/**
 * Splits one device's events (already in the order they are to be sent) into upload batches. `outageGroupSizes`
 * (e.g. `[40]` for C2, "reboot offline with 40 unsynced events") names leading groups to batch as one outage flush
 * each, before the remainder is chunked normally at MAX_BATCH; `[]` sends everything as ordinary batches.
 */
export function planBatches(events, outageGroupSizes = []) {
  const batches = [];
  let i = 0;
  for (const size of outageGroupSizes) {
    const group = events.slice(i, i + Math.min(size, events.length - i));
    i += group.length;
    if (group.length > 0) batches.push(...chunk(group, MAX_BATCH));
  }
  batches.push(...chunk(events.slice(i), MAX_BATCH));
  return batches;
}
