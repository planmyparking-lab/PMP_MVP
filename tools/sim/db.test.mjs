import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLocalEnvironment } from "./db.mjs";

// Only the part of checkLocalEnvironment that needs no Docker call at all: a remote DOCKER_HOST/DOCKER_CONTEXT is
// refused before anything else runs (assertLocalEnvironment, reused from scripts/test-db.mjs), so this is testable
// without Docker installed or running. The rest (container identity, image, label) is exercised for real every
// time run.mjs actually runs against the local stack -- see README.md's "Runs so far" table.
test("refuses to run with DOCKER_HOST set, before any Docker call", () => {
  assert.throws(
    () => checkLocalEnvironment(undefined, { DOCKER_HOST: "tcp://remote:2375" }),
    /DOCKER_HOST/,
  );
});

test("refuses to run with DOCKER_CONTEXT set", () => {
  assert.throws(
    () => checkLocalEnvironment(undefined, { DOCKER_CONTEXT: "remote" }),
    /DOCKER_CONTEXT/,
  );
});
