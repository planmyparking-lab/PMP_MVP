import {
  isInitialSyncComplete,
  syncConfig,
  type PullTransport,
  type SyncConfigOptions,
  type SyncOutcome,
} from "@pmp/sync-rules";

import type { SqliteConfigStore } from "./sqliteConfigStore";

/**
 * One config sync for the Gate: runs `syncConfig()` and, only if it returned `SYNCED`, records
 * that the first sync is complete (OQ-78). Any other outcome (`FAILED`, `INVALID_ROWS`) leaves the
 * flag untouched, so an interrupted first sync can never make the device look ready, while the
 * rows and cursors it did apply stay in place and the next call resumes from them.
 *
 * `syncConfig()` itself never throws for a failed pull (it returns `FAILED`); a store failure
 * while recording the flag does propagate, because "synced but not recorded" must not pass quietly.
 */
export async function syncGateConfig(
  transport: PullTransport,
  store: SqliteConfigStore,
  now: () => string,
  options: SyncConfigOptions = {},
): Promise<SyncOutcome> {
  const outcome = await syncConfig(transport, store, options);
  if (isInitialSyncComplete(outcome)) await store.markInitialSyncComplete(now());
  return outcome;
}
