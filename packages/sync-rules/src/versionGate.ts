// SYNC-03 step 4.4: "on start and at each sync, fetch min_supported_version; if SCHEMA_VERSION is lower, set
// syncBlocked = true (offline operation continues)." A pure state holder around contracts' isSupported: the gate
// app and the Console never compare raw version numbers themselves, only call isSyncBlocked().
import { isSupported, SCHEMA_VERSION } from "@pmp/contracts";

export class VersionGate {
  private blocked = false;

  /** Call with the server's min_supported_version -- from the outbox's UploadOutcome (UPLOADED.minSupportedVersion,
   * SYNC-02) or from syncConfig's own pull response (pull.ts), whichever arrives first in a given app. Once raised,
   * the block is never cleared by a later observe() (a stale or out-of-order response reporting a lower minimum
   * must not un-block a build that is genuinely too old); only reset() clears it. */
  observe(minSupportedVersion: number): void {
    if (!isSupported(SCHEMA_VERSION, minSupportedVersion)) this.blocked = true;
  }

  /** True once any observed minimum exceeded this build's SCHEMA_VERSION. Sync is blocked, not the app: entry and
   * exit continue offline per the spec's "Failure" rule. */
  isSyncBlocked(): boolean {
    return this.blocked;
  }

  /** For tests, and for the one real case an app restart does not already cover: the app was updated past the gate
   * without the process restarting (SYNC-03 does not specify this happening in practice; provided so a caller is
   * never stuck without an escape hatch other than killing the app). */
  reset(): void {
    this.blocked = false;
  }
}
