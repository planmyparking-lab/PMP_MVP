import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { pbkdf2Sync } from "node:crypto";
import { generate, STAFF_PINS, PIN_ITERATIONS } from "./generate.mjs";

// Independently reimplements what set_staff_pin() (SQL) and the Gate app's pinAuth.ts both do: hex-decode the
// stored salt to raw bytes before deriving. This is deliberately NOT a call into generate.mjs's own hashing code --
// reusing that would let a bug in how generate.mjs encodes the salt pass silently, which is exactly the class of
// bug this test exists to catch (a demo PIN that looks seeded correctly but never verifies against either verifier).
function verifiesAgainstPin(pin, pinSalt, pinHash) {
  const derived = pbkdf2Sync(
    pin,
    Buffer.from(pinSalt, "hex"),
    PIN_ITERATIONS,
    32,
    "sha256",
  ).toString("hex");
  return derived === pinHash;
}

test("every seeded staff row's pin_hash verifies against its documented demo PIN", () => {
  const data = generate();
  const failures = [];
  for (const facility of data.facilities) {
    facility.staff.forEach((s, i) => {
      const pin = STAFF_PINS[i];
      if (!verifiesAgainstPin(pin, s.pinSalt, s.pinHash)) {
        failures.push(`${facility.spec.name} / ${s.name} (PIN ${pin})`);
      }
    });
  }
  assert.deepEqual(failures, [], `rows that do not verify: ${failures.join(", ")}`);
});

test("pin_hash and pin_salt are stored as bare hex, with no algorithm prefix", () => {
  const data = generate();
  for (const facility of data.facilities) {
    for (const s of facility.staff) {
      assert.match(s.pinHash, /^[0-9a-f]{64}$/, `${s.name}'s pin_hash is not bare 32-byte hex`);
      assert.match(s.pinSalt, /^[0-9a-f]+$/, `${s.name}'s pin_salt is not hex`);
    }
  }
});
