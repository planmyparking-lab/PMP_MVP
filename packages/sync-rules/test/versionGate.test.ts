import { SCHEMA_VERSION } from "@pmp/contracts";
import { describe, expect, it } from "vitest";
import { VersionGate } from "../src";

describe("VersionGate", () => {
  it("is not blocked before any observation", () => {
    expect(new VersionGate().isSyncBlocked()).toBe(false);
  });

  it("stays unblocked when the server's minimum is at or below this build's version", () => {
    const gate = new VersionGate();
    gate.observe(SCHEMA_VERSION);
    expect(gate.isSyncBlocked()).toBe(false);
    gate.observe(SCHEMA_VERSION - 1);
    expect(gate.isSyncBlocked()).toBe(false);
  });

  it("blocks once the server's minimum exceeds this build's version", () => {
    const gate = new VersionGate();
    gate.observe(SCHEMA_VERSION + 1);
    expect(gate.isSyncBlocked()).toBe(true);
  });

  it("a later, lower reading does not un-block: only reset() does", () => {
    const gate = new VersionGate();
    gate.observe(SCHEMA_VERSION + 1);
    gate.observe(SCHEMA_VERSION);
    expect(gate.isSyncBlocked()).toBe(true);
    gate.reset();
    expect(gate.isSyncBlocked()).toBe(false);
  });
});
