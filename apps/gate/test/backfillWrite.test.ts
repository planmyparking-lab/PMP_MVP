import { describe, expect, it } from "vitest";

import { parseEvent, type Event, type Tariff } from "@pmp/contracts";
import { TARIFF_IDS } from "@pmp/domain/src/fixtures/tariffIds";
import tariffFixturesJson from "@pmp/domain/src/fixtures/tariffs.json";

import { FakeSync } from "../src/data/fakeSync";
import { WriteRuleError, writeEvent, writeExit, type WriteDeps } from "../src/data/writeEvent";
import {
  backfillEntryIssue,
  countBackfilled,
  entryEventIdFor,
  planBackfillEntry,
  planBackfillExit,
} from "../src/domain/backfill";
import type { OpenSessionRecord } from "../src/domain/findOpenSession";

/**
 * GATE-11 write path (OQ-42 resolved). Mirrors T-GATE-11-I1 (source flag, `device_time` = paper
 * time, checked by inspecting the FakeSync store) and the exit rules of sheet rule 7: the fare
 * engine prices a paper exit unless an amount is typed, and a typed amount needs a reason.
 */

const FACILITY = "fa7a7a7a-7a7a-7a7a-8a7a-7a7a7a7a7a7a";
const STAFF = "018aaaaa-0000-7000-8000-00000000000a";
const DEVICE = "018bbbbb-0000-7000-8000-00000000000b";
const ZONE = "01855555-5555-7555-8555-555555555501";
// Keyed in "now" (the recorded_at); the paper times below are earlier the same day.
const NOW = "2026-11-01T06:00:00.000Z";
const PAPER_ENTRY = "2026-11-01T02:00:00.000Z"; // inside CAR-A's effective window
const PAPER_EXIT = "2026-11-01T03:30:00.000Z"; // 90 minutes later → CAR-A fare 6000

const carA = (tariffFixturesJson as Tariff[]).find((t) => t.id === TARIFF_IDS["CAR-A"]) as Tariff;

function makeFake(): FakeSync {
  return new FakeSync({ zones: { [ZONE]: { capacity: 5 } }, clock: () => new Date(NOW) });
}

function makeDeps(fake: FakeSync, now: string = NOW): WriteDeps {
  let minted = 0;
  return {
    client: fake,
    readEvents: () => fake.listEvents(),
    facilityId: FACILITY,
    staffId: STAFF,
    deviceId: DEVICE,
    now: () => now,
    generateId: () => {
      minted += 1;
      return `01822222-2222-7222-8222-${String(minted).padStart(12, "0")}`;
    },
  };
}

function entryPlan(overrides: Partial<Parameters<typeof planBackfillEntry>[0]> = {}) {
  return planBackfillEntry({
    classId: "Car",
    zoneId: ZONE,
    plate: "",
    code: "",
    openCodes: new Set<string>(),
    facilityId: FACILITY,
    ...overrides,
  });
}

function sessionRecord(plan: Extract<ReturnType<typeof entryPlan>, { ok: true }>) {
  const session: OpenSessionRecord = {
    sessionId: plan.sessionId,
    shortCode: plan.shortCode,
    vehicleClass: "Car",
    vehicleNo: plan.vehicleNo,
    enteredAt: PAPER_ENTRY,
    zoneId: ZONE,
  };
  return session;
}

async function backfillEntry(fake: FakeSync, deps: WriteDeps, plate = "") {
  const plan = entryPlan({ plate });
  if (!plan.ok) throw new Error(`entry plan refused: ${plan.issue}`);
  const event = await writeEvent(
    deps,
    { type: "ENTRY", session_id: plan.sessionId, payload: plan.payload },
    { paperTimeIso: PAPER_ENTRY },
  );
  return { plan, event, session: sessionRecord(plan), fake };
}

describe("planBackfillEntry", () => {
  it("needs a class and a zone", () => {
    expect(entryPlan({ classId: null })).toEqual({ ok: false, issue: "CLASS_REQUIRED" });
    expect(entryPlan({ zoneId: null })).toEqual({ ok: false, issue: "ZONE_REQUIRED" });
  });

  it("normalizes the plate and refuses one that cannot be a plate", () => {
    const ok = entryPlan({ plate: "up 32-ab 1234" });
    expect(ok.ok && ok.payload.vehicle_no).toBe("UP32AB1234");
    expect(entryPlan({ plate: "!!" })).toEqual({ ok: false, issue: "PLATE_INVALID" });
    const none = entryPlan({ plate: "  " });
    expect(none.ok && "vehicle_no" in none.payload).toBe(false);
  });

  it("keeps the paper token's own code, Crockford-normalized", () => {
    const plan = entryPlan({ code: "ab0de" });
    expect(plan.ok && plan.shortCode).toBe("AB0DE");
    const swapped = entryPlan({ code: "abode" }); // letter O reads as zero
    expect(swapped.ok && swapped.shortCode).toBe("AB0DE");
  });

  it("refuses a typed code that is malformed or already used by an open session", () => {
    expect(entryPlan({ code: "ABC" })).toEqual({ ok: false, issue: "CODE_INVALID" });
    expect(entryPlan({ code: "ABCDU" })).toEqual({ ok: false, issue: "CODE_INVALID" });
    expect(entryPlan({ code: "ABCDE", openCodes: new Set(["ABCDE"]) })).toEqual({
      ok: false,
      issue: "CODE_IN_USE",
    });
  });

  it("draws a fresh free code when none was typed", () => {
    const open = new Set(["ABCDE"]);
    const plan = entryPlan({ openCodes: open });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.shortCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}$/);
      expect(open.has(plan.shortCode)).toBe(false);
    }
  });
});

describe("backfillEntryIssue (render-time check, draws nothing random)", () => {
  const base = {
    classId: "Car",
    zoneId: ZONE,
    plate: "",
    code: "",
    openCodes: new Set<string>(),
  };

  it("agrees with planBackfillEntry on every refusal", () => {
    const cases = [
      { ...base, classId: null },
      { ...base, zoneId: null },
      { ...base, plate: "!!" },
      { ...base, code: "ABC" },
      { ...base, code: "ABCDE", openCodes: new Set(["ABCDE"]) },
    ];
    for (const input of cases) {
      const issue = backfillEntryIssue(input);
      expect(issue).not.toBeNull();
      expect(planBackfillEntry({ ...input, facilityId: FACILITY })).toEqual({ ok: false, issue });
    }
  });

  it("is null for a complete draft, with or without a plate and a code", () => {
    expect(backfillEntryIssue(base)).toBeNull();
    expect(backfillEntryIssue({ ...base, plate: "UP32AB1234", code: "ab0de" })).toBeNull();
  });

  it("does not mint ids: planning twice from the same draft gives different sessions", () => {
    const first = entryPlan();
    const second = entryPlan();
    expect(first.ok && second.ok && first.sessionId !== second.sessionId).toBe(true);
  });
});

describe("a backfilled ENTRY (T-GATE-11-I1)", () => {
  it("is stored as PAPER_BACKFILL with the paper time as device_time and the keying time as recorded_at", async () => {
    const fake = makeFake();
    const { event, plan } = await backfillEntry(fake, makeDeps(fake), "UP32AB1234");
    expect(event.source).toBe("PAPER_BACKFILL");
    expect(event.device_time).toBe(PAPER_ENTRY);
    expect(event.recorded_at).toBe(NOW);
    expect(event.facility_id).toBe(FACILITY);
    expect(event.staff_id).toBe(STAFF);
    expect(event.type === "ENTRY" && event.payload.short_code).toBe(plan.shortCode);

    const stored = await fake.listEvents();
    expect(stored).toHaveLength(1);
    // Whatever the store holds must still pass the IC-01 contract parser as it would on ingest.
    expect(parseEvent(stored[0]).ok).toBe(true);
  });

  it("leaves LIVE writes exactly as before: LIVE source, current time, no recorded_at", async () => {
    const fake = makeFake();
    const plan = entryPlan();
    if (!plan.ok) throw new Error("plan");
    const event = await writeEvent(makeDeps(fake), {
      type: "ENTRY",
      session_id: plan.sessionId,
      payload: plan.payload,
    });
    expect(event.source).toBe("LIVE");
    expect(event.device_time).toBe(NOW);
    expect("recorded_at" in event).toBe(false);
  });

  it("refuses a paper time in the future or not an instant, and stores nothing", async () => {
    const fake = makeFake();
    const plan = entryPlan();
    if (!plan.ok) throw new Error("plan");
    for (const paperTimeIso of ["2026-11-01T06:00:00.001Z", "not-a-time", ""]) {
      await expect(
        writeEvent(
          makeDeps(fake),
          { type: "ENTRY", session_id: plan.sessionId, payload: plan.payload },
          { paperTimeIso },
        ),
      ).rejects.toBeInstanceOf(WriteRuleError);
    }
    expect(await fake.listEvents()).toHaveLength(0);
  });

  it("still refuses an unattributed write (no staff id) under backfill", async () => {
    const fake = makeFake();
    const plan = entryPlan();
    if (!plan.ok) throw new Error("plan");
    await expect(
      writeEvent(
        { ...makeDeps(fake), staffId: "" },
        { type: "ENTRY", session_id: plan.sessionId, payload: plan.payload },
        { paperTimeIso: PAPER_ENTRY },
      ),
    ).rejects.toBeInstanceOf(WriteRuleError);
    expect(await fake.listEvents()).toHaveLength(0);
  });
});

describe("a backfilled EXIT priced by the fare engine (sheet rule 7)", () => {
  async function plannedExit(session: OpenSessionRecord, events: readonly Event[]) {
    return planBackfillExit({
      session,
      paperExitIso: PAPER_EXIT,
      tariffs: [carA],
      mode: "CASH",
      typedAmountPaise: null,
      reasonCode: null,
      note: null,
      method: "CODE",
      entryEventId: entryEventIdFor(events, session.sessionId),
    });
  }

  it("writes EXIT and PAYMENT together, both PAPER_BACKFILL at the paper exit time", async () => {
    const fake = makeFake();
    const deps = makeDeps(fake);
    const { session } = await backfillEntry(fake, deps);
    const plan = await plannedExit(session, await fake.listEvents());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.farePaise).toBe(6000);
    expect(plan.typedAmount).toBe(false);
    expect(plan.bundle.override).toBeUndefined();

    const written = await writeExit(deps, plan.bundle, { paperTimeIso: PAPER_EXIT });
    expect(written.map((e) => e.type)).toEqual(["EXIT", "PAYMENT"]);
    for (const event of written) {
      expect(event.source).toBe("PAPER_BACKFILL");
      expect(event.device_time).toBe(PAPER_EXIT);
      expect(event.recorded_at).toBe(NOW);
    }
    const [exit, payment] = written;
    expect(exit?.type === "EXIT" && exit.payload.fare_paise).toBe(6000);
    expect(exit?.type === "EXIT" && exit.payload.tariff_id).toBe(TARIFF_IDS["CAR-A"]);
    expect(payment?.type === "PAYMENT" && payment.payload.amount_paise).toBe(6000);
    expect(payment?.type === "PAYMENT" && payment.payload.mode).toBe("CASH");
  });

  it("marks a UPI paper payment as guard-attested, as a live UPI payment is", async () => {
    const fake = makeFake();
    const deps = makeDeps(fake);
    const { session } = await backfillEntry(fake, deps);
    const plan = planBackfillExit({
      session,
      paperExitIso: PAPER_EXIT,
      tariffs: [carA],
      mode: "UPI",
      typedAmountPaise: null,
      reasonCode: null,
      note: null,
      method: "LOOKUP",
      entryEventId: entryEventIdFor(await fake.listEvents(), session.sessionId),
    });
    if (!plan.ok) throw new Error("plan");
    const written = await writeExit(deps, plan.bundle, { paperTimeIso: PAPER_EXIT });
    const payment = written.find((e) => e.type === "PAYMENT");
    expect(payment?.type === "PAYMENT" && payment.payload.upi_attested).toBe(true);
  });

  it("will not exit the same session twice, even by paper", async () => {
    const fake = makeFake();
    const deps = makeDeps(fake);
    const { session } = await backfillEntry(fake, deps);
    const plan = await plannedExit(session, await fake.listEvents());
    if (!plan.ok) throw new Error("plan");
    await writeExit(deps, plan.bundle, { paperTimeIso: PAPER_EXIT });
    await expect(writeExit(deps, plan.bundle, { paperTimeIso: PAPER_EXIT })).rejects.toMatchObject({
      reason: "ALREADY_EXITED",
    });
    expect(await fake.listEvents()).toHaveLength(3); // ENTRY, EXIT, PAYMENT: nothing extra
  });

  it("refuses an exit keyed before its entry instead of pricing a zero-minute stay", async () => {
    const fake = makeFake();
    const { session } = await backfillEntry(fake, makeDeps(fake));
    const plan = planBackfillExit({
      session,
      paperExitIso: "2026-11-01T01:00:00.000Z",
      tariffs: [carA],
      mode: "CASH",
      typedAmountPaise: null,
      reasonCode: null,
      note: null,
      method: "CODE",
      entryEventId: null,
    });
    expect(plan).toEqual({ ok: false, issue: "EXIT_BEFORE_ENTRY" });
  });

  it("needs a payment mode", async () => {
    const fake = makeFake();
    const { session } = await backfillEntry(fake, makeDeps(fake));
    const plan = planBackfillExit({
      session,
      paperExitIso: PAPER_EXIT,
      tariffs: [carA],
      mode: null,
      typedAmountPaise: null,
      reasonCode: null,
      note: null,
      method: "CODE",
      entryEventId: null,
    });
    expect(plan).toEqual({ ok: false, issue: "MODE_REQUIRED" });
  });

  it("says so when no tariff covers the vehicle class, instead of inventing a fare", async () => {
    const fake = makeFake();
    const { session } = await backfillEntry(fake, makeDeps(fake));
    const plan = planBackfillExit({
      session: { ...session, vehicleClass: "Helicopter" },
      paperExitIso: PAPER_EXIT,
      tariffs: [carA],
      mode: "CASH",
      typedAmountPaise: null,
      reasonCode: null,
      note: null,
      method: "CODE",
      entryEventId: null,
    });
    expect(plan).toEqual({ ok: false, issue: "NO_TARIFF" });
  });
});

describe("a backfilled EXIT with a typed amount (T-GATE-11-N1)", () => {
  async function typed(
    over: Partial<Parameters<typeof planBackfillExit>[0]>,
    fake = makeFake(),
    deps = makeDeps(fake),
  ) {
    const { session } = await backfillEntry(fake, deps);
    const plan = planBackfillExit({
      session,
      paperExitIso: PAPER_EXIT,
      tariffs: [carA],
      mode: "CASH",
      typedAmountPaise: 4500,
      reasonCode: "MISREAD_NUMBER",
      note: null,
      method: "LOOKUP",
      entryEventId: entryEventIdFor(await fake.listEvents(), session.sessionId),
      ...over,
    });
    return { plan, fake, deps };
  }

  it("needs a reason, and OTHER also needs a note", async () => {
    expect((await typed({ reasonCode: null })).plan).toEqual({
      ok: false,
      issue: "REASON_REQUIRED",
    });
    expect((await typed({ reasonCode: "OTHER", note: "abc" })).plan).toEqual({
      ok: false,
      issue: "NOTE_REQUIRED",
    });
    expect((await typed({ reasonCode: "NOT_A_CODE" })).plan).toEqual({
      ok: false,
      issue: "REASON_REQUIRED",
    });
    expect((await typed({ reasonCode: "OTHER", note: "meter was broken" })).plan.ok).toBe(true);
  });

  it("writes EXIT, OVERRIDE and PAYMENT with the typed amount, all marked PAPER_BACKFILL", async () => {
    const { plan, deps } = await typed({});
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.typedAmount).toBe(true);
    expect(plan.farePaise).toBe(4500);

    const written = await writeExit(deps, plan.bundle, { paperTimeIso: PAPER_EXIT });
    expect(written.map((e) => e.type)).toEqual(["EXIT", "OVERRIDE", "PAYMENT"]);
    for (const event of written) {
      expect(event.source).toBe("PAPER_BACKFILL");
      expect(event.device_time).toBe(PAPER_EXIT);
      expect(event.recorded_at).toBe(NOW);
    }
    const override = written[1];
    expect(override?.type === "OVERRIDE" && override.payload.reason_code).toBe("MISREAD_NUMBER");
    // The reason points at the session's ENTRY event, as a waiver's does.
    const entryId = plan.bundle.override?.target_event_id;
    expect(override?.type === "OVERRIDE" && override.payload.target_event_id).toBe(entryId);
    const payment = written[2];
    expect(payment?.type === "PAYMENT" && payment.payload.amount_paise).toBe(4500);
  });

  it("works without any tariff, since the typed amount replaces the fare", async () => {
    const { plan } = await typed({ tariffs: [] });
    expect(plan.ok).toBe(true);
  });

  it("treats a typed zero as a deliberate charge of nothing, with a reason", async () => {
    const { plan } = await typed({ typedAmountPaise: 0 });
    expect(plan.ok && plan.bundle.payment.amountPaise).toBe(0);
    expect((await typed({ typedAmountPaise: 0, reasonCode: null })).plan).toEqual({
      ok: false,
      issue: "REASON_REQUIRED",
    });
  });

  it("refuses an amount that is not whole paise, and a missing ENTRY event to point at", async () => {
    expect((await typed({ typedAmountPaise: 10.5 })).plan).toEqual({
      ok: false,
      issue: "AMOUNT_INVALID",
    });
    expect((await typed({ entryEventId: null })).plan).toEqual({
      ok: false,
      issue: "ENTRY_EVENT_MISSING",
    });
  });
});

describe("entryEventIdFor and countBackfilled", () => {
  it("finds the ENTRY event of a session, and nothing for an unknown one", async () => {
    const fake = makeFake();
    const { event, plan } = await backfillEntry(fake, makeDeps(fake));
    const events = await fake.listEvents();
    expect(entryEventIdFor(events, plan.sessionId)).toBe(event.id);
    expect(entryEventIdFor(events, "nope")).toBeNull();
  });

  it("counts backfilled entries and exits by keying time within the last 24 hours", async () => {
    const fake = makeFake();
    const deps = makeDeps(fake);
    const { session } = await backfillEntry(fake, deps);
    const plan = planBackfillExit({
      session,
      paperExitIso: PAPER_EXIT,
      tariffs: [carA],
      mode: "CASH",
      typedAmountPaise: null,
      reasonCode: null,
      note: null,
      method: "CODE",
      entryEventId: null,
    });
    if (!plan.ok) throw new Error("plan");
    await writeExit(deps, plan.bundle, { paperTimeIso: PAPER_EXIT });

    // A LIVE entry written the same day must not be counted.
    const live = entryPlan();
    if (!live.ok) throw new Error("plan");
    await writeEvent(deps, { type: "ENTRY", session_id: live.sessionId, payload: live.payload });

    const events = await fake.listEvents();
    expect(countBackfilled(events, NOW)).toEqual({ entries: 1, exits: 1 });
    // Keyed 25 hours ago: outside the daily window. Paper time is irrelevant to the count.
    expect(countBackfilled(events, "2026-11-02T07:00:00.000Z")).toEqual({ entries: 0, exits: 0 });
    // Before it was keyed: nothing yet.
    expect(countBackfilled(events, "2026-11-01T05:00:00.000Z")).toEqual({ entries: 0, exits: 0 });
    expect(countBackfilled(events, "garbage")).toEqual({ entries: 0, exits: 0 });
  });
});
