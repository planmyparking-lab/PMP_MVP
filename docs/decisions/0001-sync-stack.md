# 0001: Download sync stack — hand-rolled outbox, not PowerSync

Status: Decided (Afzal, 30 Nov 2026). Feature: SYNC-03. Revisit when a staging Supabase project exists (see "What
would change this decision" below) — this is a decision made without being able to run the spike it was meant to
follow, not a considered rejection of PowerSync.

## The choice member-01-afzal.md actually asks for

SYNC-03 step 4.1 ("Implementation sequence") specifies a go/no-go spike: evaluate PowerSync against four required
criteria (the `T-SYNC-05-I1` duplicate-exit test, a reduced `SYNC-07` run, syncing the five config tables plus
`open_sessions` through two buckets, team operational fit, visible cost). **If any criterion fails, the spec says to
build the hand-rolled outbox instead** (`pull.ts` calling `GET config since <cursor>` on `updated_at` cursors) **and
not build both.**

## Why this decision is "hand-rolled" without having run the spike

The spike's own criteria need infrastructure this environment does not have: a PowerSync project/account, and (per
its own first criterion) a passing `SYNC-07` run, which itself names a staging Supabase project as a precondition
(none exists — see `tools/load/README.md`'s and `tools/sim/README.md`'s own "not measured here" sections for the
same gap in other features). Spending engineering time standing up a PowerSync trial to evaluate it, with no
staging project to point it at and no second device to test the two-bucket behaviour against, would not produce a
real answer to the four criteria — only a guess. Per CLAUDE.md ("do not invent requirements"), guessing a spike
result is worse than declaring the spike blocked and taking the spec's own named fallback.

The hand-rolled outbox has a second, independent point in its favour here: `packages/sync-rules` already has
exactly the shape a pull side needs (see `outbox.ts`'s `IngestTransport`/`Uploader` pattern — storage-agnostic pure
logic plus an injected transport), so `pull.ts` extends an established pattern instead of introducing a second sync
runtime (PowerSync's own client + bucket model) alongside it for only half the data.

## What is built as a result

`packages/sync-rules/src/{schema.ts, versionGate.ts, pull.ts}`: local read-only mirrors of `facilities`, `zones`,
`tariffs`, `passes`, `staff` (via the `staff_for_device` view, including a deactivated row — OQ-76) and
`open_sessions`, pulled with a composite `(updated_at, id)` cursor per table (migration
`0018_sync_config_cursors.sql` adds the column, since none of those tables had one), not a plain `updated_at`
cursor: two rows can share an identical `clock_timestamp()` reading from one bulk update, which a plain cursor can
cut off mid-tie and permanently skip (Akanksha's review on #96). The stored cursor also deliberately lags the
newest row it has applied by a short safety margin (`stableCursor()`, `CURSOR_SAFETY_MARGIN_MS`), since a row's
timestamp is stamped when its own statement runs, not when its transaction commits — a slower, earlier-timestamped
transaction can still commit after a faster, later one the cursor already advanced past, and the margin re-asks
for that window rather than trusting it is never still in flight (idempotent upsert makes the harmless re-fetch
free); this bounds the risk to transactions longer than the margin, it does not eliminate it the way a
commit-ordered sequence column would — a heavier schema change, out of scope here. The margin is judged against
the SERVER's own clock (`ConfigPage.serverNowMs`, returned with every pull — the same pattern `ingest_events()`'s
own `server_time` field already uses), never the device's: a phone clock running ahead of the server could
otherwise make a row look older than it really is and advance the cursor prematurely (Akanksha's review on #96).
`syncConfig()` also pages each table until a call returns zero rows, not just once, so a table larger than one
page cannot be marked synced after only its first page (the same review). `0018_sync_config_cursors.sql`'s trigger
fires on insert as well as update (an earlier draft reasoned a fresh row "already gets now() from the column
default", which is exactly the frozen-transaction-time bug clock_timestamp() exists to avoid — caught in the same
review). A version gate (`isSyncBlocked`) wraps `@pmp/contracts`'s `isSupported`. `open_sessions` has no update
path (a session is inserted on `ENTRY`, deleted on its matching `EXIT` — 0005's trigger), so it is pulled in full
per facility rather than cursored.

## What would change this decision

A real staging Supabase project plus a PowerSync trial account, so the four go/no-go criteria could actually be
checked rather than assumed blocked. If that becomes available, re-run the spike before extending the hand-rolled
path further (for example before adding more config tables to it) — this decision is a default taken under a
missing precondition, not a verdict that PowerSync fails the criteria.

## Acknowledgement

SYNC-03's own "Definition of done" requires this record to be "merged and acknowledged by Nikhil and Akanksha" —
**acknowledged by Nikhil** (review on #96, 30 Nov 2026): agrees with taking the spec's own named fallback given no
PowerSync account or staging project exists to run the required go/no-go spike, and that guessing that result
would be worse than declaring it blocked. **Akanksha's acknowledgement has not happened** (her reviews on #96 so
far are about the pull/cursor mechanics, not the stack decision itself).
