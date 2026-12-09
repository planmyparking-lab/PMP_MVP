import { describe, expect, it } from "vitest";
import {
  CONFIG_PARSERS,
  CONFIG_TABLES,
  parseFacilities,
  parseOpenSessions,
  parsePasses,
  parseStaff,
  parseTariffs,
  parseZones,
} from "../src";

const facility = {
  id: "018f0000-0000-7000-8000-000000000001",
  org_id: "018f0000-0000-7000-8000-00000000000f",
  name: "Demo Mall",
  timezone: "Asia/Kolkata",
  slot_count: 100,
  updated_at: "2026-10-01T00:00:00.000Z",
};

describe("config row parsers", () => {
  it("accepts a well-formed row of each kind", () => {
    expect(parseFacilities([facility])).toEqual({ ok: true, value: [facility] });
    const zone = { ...facility, facility_id: facility.id, capacity: 10, vehicle_class: "car" };
    delete (zone as Record<string, unknown>).org_id;
    delete (zone as Record<string, unknown>).slot_count;
    delete (zone as Record<string, unknown>).timezone;
    expect(parseZones([zone]).ok).toBe(true);
    expect(
      parseTariffs([
        {
          id: facility.id,
          facility_id: facility.id,
          vehicle_class: "car",
          rule_json: { grace_minutes: 10 },
          effective_from: "2026-01-01",
          updated_at: facility.updated_at,
        },
      ]).ok,
    ).toBe(true);
    expect(
      parsePasses([
        {
          id: facility.id,
          facility_id: facility.id,
          vehicle_no: "KA01AB1234",
          valid_to: "2026-12-31",
          dues: 0,
          updated_at: facility.updated_at,
        },
      ]).ok,
    ).toBe(true);
    expect(
      parseStaff([
        {
          id: facility.id,
          name: "Guard",
          pin_hash: "ab",
          pin_salt: "cd",
          active: true,
          updated_at: facility.updated_at,
        },
      ]).ok,
    ).toBe(true);
    expect(
      parseOpenSessions([
        {
          session_id: facility.id,
          facility_id: facility.id,
          entry_event_id: facility.id,
          zone_id: facility.id,
          vehicle_class: "car",
          short_code: "A1",
          vehicle_no: null,
          pass_id: null,
          entry_time: facility.updated_at,
        },
      ]).ok,
    ).toBe(true);
  });

  it("rejects a non-array payload, naming it rather than crashing", () => {
    expect(parseFacilities({ not: "an array" })).toEqual({
      ok: false,
      issues: [{ path: [], message: "expected an array of rows" }],
    });
  });

  it("rejects a malformed row, naming its index and field rather than discarding the whole batch silently", () => {
    const bad = { ...facility, slot_count: -1 };
    const result = parseFacilities([facility, bad]);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]!.path).toEqual([1, "slot_count"]);
  });

  it("never returns a partially valid batch: one bad row fails the whole call", () => {
    const result = parseFacilities([facility, { ...facility, id: 7 }]);
    expect(result.ok).toBe(false);
  });

  it("CONFIG_PARSERS has exactly one entry per CONFIG_TABLES name", () => {
    expect(Object.keys(CONFIG_PARSERS).sort()).toEqual([...CONFIG_TABLES].sort());
  });

  it("rejects an unparseable updated_at on every row kind, by name (Akanksha's review on #96)", () => {
    // "garbage" passed z.string() before this fix, then made stableCursor()'s `Date.parse(...) > floorMs` compare
    // NaN against a number (always false), silently treating it as "old enough" and storing it as the next cursor.
    const bad = parseFacilities([{ ...facility, updated_at: "garbage" }]);
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error("expected failure");
    expect(bad.issues[0]!.path).toEqual([0, "updated_at"]);
    expect(bad.issues[0]!.message).toMatch(/parseable timestamp/);
  });
});
