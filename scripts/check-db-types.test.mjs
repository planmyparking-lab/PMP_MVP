import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync } from "node:fs";
import { checkDbTypes } from "./check-db-types.mjs";

const scratchPath = "./check-db-types.fixture.ts";

function withFixture(contents, fn) {
  writeFileSync(scratchPath, contents, "utf8");
  return fn().finally(() => unlinkSync(scratchPath));
}

test("passes when every live table, view and function has an entry", () =>
  withFixture(
    `export type Database = {\n  public: {\n    Tables: { staff: { Row: {} } };\n    Functions: { resolve_conflict: { Args: {} } };\n  };\n};\n`,
    async () => {
      const rows = "table|staff\nfunction|resolve_conflict\n";
      await checkDbTypes(() => Promise.resolve(rows), scratchPath);
    },
  ));

test("throws naming every live object with no entry in the file", () =>
  withFixture(`export type Database = { public: { Tables: {} } };\n`, async () => {
    const rows = "table|staff\nfunction|resolve_conflict\n";
    await assert.rejects(
      () => checkDbTypes(() => Promise.resolve(rows), scratchPath),
      /Tables\.staff, Functions\.resolve_conflict/,
    );
  }));

test("a name that is a prefix of another entry does not count as present", () =>
  withFixture(
    `export type Database = { public: { Functions: { is_org_member: { Args: {} } } } };\n`,
    async () => {
      const rows = "function|is_member\n";
      await assert.rejects(
        () => checkDbTypes(() => Promise.resolve(rows), scratchPath),
        /Functions\.is_member/,
      );
    },
  ));
