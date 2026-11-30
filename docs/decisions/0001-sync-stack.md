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
`tariffs`, `passes`, `staff` (via the `staff_for_device` view) and `open_sessions`, pulled with an `updated_at`
cursor per table (migration `0018_sync_config_cursors.sql` adds the column, since none of those tables had one) and
a version gate (`isSyncBlocked`) wrapping `@pmp/contracts`'s `isSupported`. `open_sessions` has no update path (a
session is inserted on `ENTRY`, deleted on its matching `EXIT` — 0005's trigger), so it is pulled in full per
facility rather than cursored.

## What would change this decision

A real staging Supabase project plus a PowerSync trial account, so the four go/no-go criteria could actually be
checked rather than assumed blocked. If that becomes available, re-run the spike before extending the hand-rolled
path further (for example before adding more config tables to it) — this decision is a default taken under a
missing precondition, not a verdict that PowerSync fails the criteria.

## Acknowledgement

SYNC-03's own "Definition of done" requires this record to be "merged and acknowledged by Nikhil and Akanksha" —
that acknowledgement has not happened (no review from either has occurred); tracked as a gap in the PR that adds
this file, not asserted here.
