import { beforeEach, describe, expect, it, vi } from "vitest";

// Server actions run against a recording fake of the Supabase client and a fixed session (review of #51: the facility
// must come from the session, and an update that changed nothing must be reported as such).
const state = vi.hoisted(() => ({
  session: null as unknown,
  calls: [] as unknown[][],
  result: { data: null as unknown, error: null as unknown },
  rpc: { data: null as unknown, error: null as unknown },
  single: { data: null as unknown, error: null as unknown },
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../src/lib/data/session", () => ({ getConsoleSession: vi.fn(async () => state.session) }));
vi.mock("../src/lib/supabase/server", () => ({
  // The client itself must not be awaitable (it is awaited once); only the query builder is.
  createSupabaseServerClient: vi.fn(async () => {
    const q: Record<string, unknown> = {};
    for (const m of ["update", "insert", "select", "eq", "is"]) {
      q[m] = (...args: unknown[]) => {
        state.calls.push([m, ...args]);
        return q;
      };
    }
    q.maybeSingle = async () => {
      state.calls.push(["maybeSingle"]);
      return state.single;
    };
    q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
      Promise.resolve(state.result).then(ok, bad);
    return {
      rpc: async (fn: string, args: unknown) => {
        state.calls.push(["rpc", fn, args]);
        return state.rpc;
      },
      from: (table: string) => {
        state.calls.push(["from", table]);
        return q;
      },
    };
  }),
}));

import { revalidatePath } from "next/cache";
import { resolveConflict } from "../app/conflicts/actions";
import { deactivateGuard, revokeDevice, setGuardPin } from "../app/devices/actions";
import { ACTION_IDLE, credentialUpdateError, nothingChanged } from "../src/lib/credentialActions";

const SESSION_FACILITY = "0190f0f0-0000-7000-8000-0000000000f1";
const OTHER_FACILITY = "0190f0f0-0000-7000-8000-0000000000f2";
const STAFF = "0190f0f0-0000-7000-8000-0000000000a1";
const DEVICE = "0190f0f0-0000-7000-8000-0000000000d1";
const CONFLICT = "0190f0f0-0000-7000-8000-0000000000c1";

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const eqCalls = () => state.calls.filter((c) => c[0] === "eq");

beforeEach(() => {
  state.session = {
    kind: "ok",
    userId: "user-1",
    email: "owner@demo.pmp.test",
    role: "owner",
    facilities: [],
    facility: {
      id: SESSION_FACILITY,
      orgId: "o1",
      name: "Demo",
      timezone: "Asia/Kolkata",
      slotCount: 10,
    },
  };
  state.calls = [];
  state.result = { data: [{ id: "x" }], error: null };
  state.single = { data: { id: CONFLICT, type: "DUPLICATE_EXIT", status: "OPEN" }, error: null };
  state.rpc = { data: { id: "r1" }, error: null };
  vi.mocked(revalidatePath).mockClear();
});

describe("deactivateGuard", () => {
  it("scopes the update to the session's facility, never to one sent in the form", async () => {
    const r = await deactivateGuard(
      ACTION_IDLE,
      form({ staff_id: STAFF, facility_id: OTHER_FACILITY }),
    );
    expect(r.ok).toBe(true);
    expect(state.calls).toContainEqual(["from", "staff"]);
    expect(state.calls).toContainEqual(["update", { active: false }]);
    expect(eqCalls()).toContainEqual(["eq", "facility_id", SESSION_FACILITY]);
    expect(JSON.stringify(state.calls)).not.toContain(OTHER_FACILITY);
    expect(revalidatePath).toHaveBeenCalledWith("/devices");
  });

  it("reports an update that changed no row, and does not refresh the page", async () => {
    state.result = { data: [], error: null };
    const r = await deactivateGuard(ACTION_IDLE, form({ staff_id: STAFF }));
    expect(r).toEqual({ ok: false, message: nothingChanged("guard") });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("maps a database refusal without echoing it", async () => {
    state.result = {
      data: null,
      error: { code: "42501", message: "permission denied for table staff" },
    };
    const r = await deactivateGuard(ACTION_IDLE, form({ staff_id: STAFF }));
    expect(r).toEqual({ ok: false, message: credentialUpdateError("42501") });
  });

  it("does not touch the database for a malformed id or without a session", async () => {
    expect((await deactivateGuard(ACTION_IDLE, form({ staff_id: "nope" }))).ok).toBe(false);
    state.session = { kind: "signed-out" };
    expect((await deactivateGuard(ACTION_IDLE, form({ staff_id: STAFF }))).ok).toBe(false);
    expect(state.calls).toEqual([]);
  });
});

describe("revokeDevice", () => {
  it("revokes only a not-yet-revoked phone of the session's facility", async () => {
    const r = await revokeDevice(
      ACTION_IDLE,
      form({ device_id: DEVICE, facility_id: OTHER_FACILITY }),
    );
    expect(r.ok).toBe(true);
    const update = state.calls.find((c) => c[0] === "update");
    expect(Object.keys(update?.[1] as object)).toEqual(["revoked_at"]);
    expect(eqCalls()).toContainEqual(["eq", "facility_id", SESSION_FACILITY]);
    expect(state.calls).toContainEqual(["is", "revoked_at", null]);
    expect(JSON.stringify(state.calls)).not.toContain(OTHER_FACILITY);
  });

  it("reports a phone that was already revoked", async () => {
    state.result = { data: [], error: null };
    expect(await revokeDevice(ACTION_IDLE, form({ device_id: DEVICE }))).toEqual({
      ok: false,
      message: nothingChanged("phone"),
    });
  });
});

describe("resolveConflict", () => {
  it("records a note with resolve_conflict after checking the conflict is in the session's facility", async () => {
    const r = await resolveConflict(
      ACTION_IDLE,
      form({ conflict_id: CONFLICT, action: "ADD_NOTE", note: " Checked " }),
    );
    expect(r).toEqual({ ok: true, message: "Note added. The conflict stays open." });
    expect(eqCalls()).toContainEqual(["eq", "facility_id", SESSION_FACILITY]);
    expect(state.calls).toContainEqual([
      "rpc",
      "resolve_conflict",
      { p_conflict_id: CONFLICT, p_action: "ADD_NOTE", p_note: "Checked" },
    ]);
    // Direct inserts into conflict_resolutions are no longer permitted (0013).
    expect(state.calls.some((c) => c[0] === "insert")).toBe(false);
  });

  it("refuses a conflict of another facility without calling the function", async () => {
    state.single = { data: null, error: null };
    const r = await resolveConflict(
      ACTION_IDLE,
      form({ conflict_id: CONFLICT, action: "ADD_NOTE", note: "x" }),
    );
    expect(r).toEqual({ ok: false, message: "This conflict is not in the selected facility." });
    expect(state.calls.some((c) => c[0] === "rpc")).toBe(false);
  });

  it("closes the conflict with the submitted action; the optional note goes as null when blank", async () => {
    const r = await resolveConflict(
      ACTION_IDLE,
      form({ conflict_id: CONFLICT, action: "KEEP_FIRST", note: "" }),
    );
    expect(r).toEqual({ ok: true, message: "Decision recorded. The conflict is resolved." });
    expect(state.calls).toContainEqual([
      "rpc",
      "resolve_conflict",
      { p_conflict_id: CONFLICT, p_action: "KEEP_FIRST", p_note: null },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/conflicts");
    expect(revalidatePath).toHaveBeenCalledWith("/");
  });

  it("does not offer a note-only save the dashboard refresh (a note leaves the conflict open)", async () => {
    await resolveConflict(
      ACTION_IDLE,
      form({ conflict_id: CONFLICT, action: "ADD_NOTE", note: "Called the guard" }),
    );
    expect(revalidatePath).toHaveBeenCalledWith("/conflicts");
    expect(revalidatePath).not.toHaveBeenCalledWith("/");
  });

  it("refuses an action the conflict type does not allow, mapping resolve_conflict's own refusal", async () => {
    state.rpc = { data: null, error: { code: "22023", message: "action not allowed" } };
    const r = await resolveConflict(
      ACTION_IDLE,
      form({ conflict_id: CONFLICT, action: "KEEP_FIRST" }),
    );
    expect(r).toEqual({
      ok: false,
      message: "That action is not allowed for this kind of conflict.",
    });
    expect(state.calls).toContainEqual([
      "rpc",
      "resolve_conflict",
      { p_conflict_id: CONFLICT, p_action: "KEEP_FIRST", p_note: null },
    ]);
  });

  it("refuses a closing action on a conflict that is already resolved, mapping resolve_conflict's own refusal", async () => {
    state.rpc = { data: null, error: { code: "55000", message: "conflict already resolved" } };
    const r = await resolveConflict(
      ACTION_IDLE,
      form({ conflict_id: CONFLICT, action: "KEEP_SECOND" }),
    );
    expect(r).toEqual({
      ok: false,
      message: "Another owner or manager has already resolved this conflict. Reload the page.",
    });
  });

  it("ignores a facility sent in the form and maps a database refusal without echoing it", async () => {
    state.rpc = { data: null, error: { code: "55000", message: "conflict already resolved" } };
    const r = await resolveConflict(
      ACTION_IDLE,
      form({ conflict_id: CONFLICT, action: "KEEP_FIRST", facility_id: OTHER_FACILITY }),
    );
    expect(r.ok).toBe(false);
    expect(r.message).toContain("already resolved");
    expect(JSON.stringify(state.calls)).not.toContain(OTHER_FACILITY);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("does not touch the database for an unknown action or without a session", async () => {
    expect(
      (await resolveConflict(ACTION_IDLE, form({ conflict_id: CONFLICT, action: "DROP" }))).ok,
    ).toBe(false);
    state.session = { kind: "signed-out" };
    expect(
      (await resolveConflict(ACTION_IDLE, form({ conflict_id: CONFLICT, action: "KEEP_FIRST" })))
        .ok,
    ).toBe(false);
    expect(state.calls.some((c) => c[0] === "rpc")).toBe(false);
  });
});

describe("setGuardPin", () => {
  const pinForm = (o: Record<string, string> = {}) =>
    form({ staff_id: STAFF, pin: "4826", mode: "reset", ...o });

  it("checks the guard is in the session's facility, then sets the PIN through set_staff_pin", async () => {
    const r = await setGuardPin(ACTION_IDLE, pinForm());
    expect(r.ok).toBe(true);
    expect(eqCalls()).toContainEqual(["eq", "facility_id", SESSION_FACILITY]);
    expect(state.calls).toContainEqual([
      "rpc",
      "set_staff_pin",
      { p_staff_id: STAFF, p_pin: "4826" },
    ]);
    expect(state.calls.some((c) => c[0] === "update")).toBe(false);
    expect(revalidatePath).toHaveBeenCalledWith("/devices");
  });

  it("reactivates only after the PIN was saved", async () => {
    const r = await setGuardPin(ACTION_IDLE, pinForm({ mode: "reactivate" }));
    expect(r.ok).toBe(true);
    const order = state.calls.map((c) => c[0]);
    expect(order.indexOf("rpc")).toBeLessThan(order.indexOf("update"));
    expect(state.calls).toContainEqual(["update", { active: true }]);
  });

  it("does not reactivate when the PIN was refused, and never echoes the database message", async () => {
    state.rpc = { data: null, error: { code: "22023", message: "PIN cannot repeat one digit" } };
    const r = await setGuardPin(ACTION_IDLE, pinForm({ mode: "reactivate" }));
    expect(r.ok).toBe(false);
    expect(r.message).not.toContain("repeat one digit");
    expect(state.calls.some((c) => c[0] === "update")).toBe(false);
  });

  it("rejects a weak PIN before any database call, and a guard of another facility", async () => {
    expect((await setGuardPin(ACTION_IDLE, pinForm({ pin: "1234" }))).ok).toBe(false);
    expect(state.calls.length).toBe(0);
    state.result = { data: [], error: null };
    expect((await setGuardPin(ACTION_IDLE, pinForm())).ok).toBe(false);
    expect(state.calls.some((c) => c[0] === "rpc")).toBe(false);
  });

  it("does not report success when the reactivation matched no row, but still audits the PIN change", async () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    // The staff lookup (first query) finds the guard; the reactivation update then matches nothing.
    let n = 0;
    Object.defineProperty(state, "result", {
      configurable: true,
      get: () => (++n === 1 ? { data: [{ id: STAFF }], error: null } : { data: [], error: null }),
      set: () => {},
    });
    const r = await setGuardPin(ACTION_IDLE, pinForm({ mode: "reactivate" }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain("could not be reactivated");
    expect(state.calls).toContainEqual([
      "rpc",
      "set_staff_pin",
      { p_staff_id: STAFF, p_pin: "4826" },
    ]);
    const events = spy.mock.calls.map((c) => JSON.parse(c[0] as string).event);
    expect(events).toEqual(["pin.reset"]);
    expect(revalidatePath).toHaveBeenCalledWith("/devices");
    spy.mockRestore();
  });

  it("audits the PIN change when the reactivation update errors, and reactivation separately on success", async () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    let n = 0;
    Object.defineProperty(state, "result", {
      configurable: true,
      get: () =>
        ++n === 1
          ? { data: [{ id: STAFF }], error: null }
          : { data: null, error: { code: "42501", message: "denied" } },
      set: () => {},
    });
    const failed = await setGuardPin(ACTION_IDLE, pinForm({ mode: "reactivate" }));
    expect(failed.ok).toBe(false);
    expect(spy.mock.calls.map((c) => JSON.parse(c[0] as string).event)).toEqual(["pin.reset"]);

    spy.mockClear();
    Object.defineProperty(state, "result", {
      configurable: true,
      writable: true,
      value: { data: [{ id: "x" }], error: null },
    });
    expect((await setGuardPin(ACTION_IDLE, pinForm({ mode: "reactivate" }))).ok).toBe(true);
    expect(spy.mock.calls.map((c) => JSON.parse(c[0] as string).event)).toEqual([
      "pin.reset",
      "staff.reactivated",
    ]);
    spy.mockRestore();
  });

  it("keeps the PIN out of the audit log", async () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    await setGuardPin(ACTION_IDLE, pinForm());
    expect(JSON.stringify(spy.mock.calls)).not.toContain("4826");
    spy.mockRestore();
  });
});
