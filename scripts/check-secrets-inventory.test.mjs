// Tests for scripts/check-secrets-inventory.mjs. Strings shaped like credentials are assembled at run time, so this file
// itself contains nothing the repository's secret scan would flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkInventory,
  findValueShapes,
  parseEnvExample,
  parseInventoryNames,
  parseWorkflowRefs,
  readRepo,
} from "./check-secrets-inventory.mjs";

const fakeJwt = [
  "eyJ",
  "hbGciOiJIUzI1NiJ9",
  ".",
  "eyJyb2xlIjoiZmFrZSJ9",
  ".",
  "c2lnbmF0dXJlMTIzNDU2",
].join("");
const fakeAwsKey = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
const fakeSbKey = ["sb", "_secret_", "abcdefghijklmnop"].join("");
const fakePrivateKey = ["-----BEGIN ", "RSA PRIVATE KEY", "-----"].join("");

const INVENTORY = [
  "| Name | Purpose |",
  "| --- | --- |",
  "| `SUPABASE_ACCESS_TOKEN` | CLI |",
  "| `SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL` | endpoints |",
  "| `DEPLOY_ENABLED` | switch |",
  "| Supabase project JWT signing secret (name to confirm) | signs |",
].join("\n");
const ENV = [
  "# comment SOME_NAME=ignored",
  "SUPABASE_URL=https://your-dev-project.supabase.co",
  "NEXT_PUBLIC_SUPABASE_URL=https://your-dev-project.supabase.co",
  "SUPABASE_ACCESS_TOKEN=replace-me",
  "",
].join("\n");
const WORKFLOW = {
  file: ".github/workflows/x.yml",
  text: "if: vars.DEPLOY_ENABLED == 'true'\nenv:\n  T: ${{ secrets.SUPABASE_ACCESS_TOKEN }}\n  S: ${{ github.sha }}\n",
};

test("inventory names come only from backticked names in the first column", () => {
  assert.deepEqual([...parseInventoryNames(INVENTORY)].sort(), [
    "DEPLOY_ENABLED",
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_ACCESS_TOKEN",
    "SUPABASE_URL",
  ]);
  const other = "| Name | Purpose |\n| --- | --- |\n| thing | uses `NOT_A_ROW_NAME` here |";
  assert.equal(parseInventoryNames(other).size, 0, "a name in another column does not count");
});

test(".env.example parsing ignores comments and blank lines", () => {
  assert.deepEqual(
    parseEnvExample(ENV).map(([n]) => n),
    ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ACCESS_TOKEN"],
  );
});

test("workflow references: secrets and vars count, github contexts do not", () => {
  assert.deepEqual([...parseWorkflowRefs(WORKFLOW.text)].sort(), [
    "DEPLOY_ENABLED",
    "SUPABASE_ACCESS_TOKEN",
  ]);
});

test("a consistent set of files has no problems", () => {
  assert.deepEqual(
    checkInventory({ inventory: INVENTORY, envExample: ENV, workflows: [WORKFLOW] }),
    [],
  );
});

test("a variable missing from the inventory is reported by name and file", () => {
  const env = `${ENV}EXPO_PUBLIC_GATE_DEV_CONTROLS=true\n`;
  const wf = { file: ".github/workflows/y.yml", text: "${{ secrets.NEW_TOKEN }}" };
  const problems = checkInventory({
    inventory: INVENTORY,
    envExample: env,
    workflows: [WORKFLOW, wf],
  });
  assert.deepEqual(problems, [
    ".env.example: EXPO_PUBLIC_GATE_DEV_CONTROLS is not in ops/secrets-inventory.md",
    ".github/workflows/y.yml: NEW_TOKEN is not in ops/secrets-inventory.md",
  ]);
});

test(".env.example values must be placeholders, and the value is never printed", () => {
  const env = ENV.replace("replace-me", "abc123realvalue456");
  const problems = checkInventory({ inventory: INVENTORY, envExample: env, workflows: [] });
  assert.deepEqual(problems, [
    ".env.example: SUPABASE_ACCESS_TOKEN has a value that is not a placeholder",
  ]);
  assert.doesNotMatch(problems.join("\n"), /abc123realvalue456/);
});

test("credential-shaped text in the inventory or .env.example is reported without echoing it", () => {
  for (const [secret, label] of [
    [fakeJwt, "a JSON Web Token"],
    [fakeAwsKey, "an AWS access key id"],
    [fakeSbKey, "a Supabase secret key"],
    [fakePrivateKey, "a private key block"],
  ]) {
    assert.deepEqual(findValueShapes(`some text ${secret} more`), [label]);
    const problems = checkInventory({
      inventory: `${INVENTORY}\nnote ${secret}`,
      envExample: `${ENV}# ${secret}\n`,
      workflows: [],
    });
    assert.deepEqual(problems, [
      `ops/secrets-inventory.md: contains ${label}`,
      `.env.example: contains ${label}`,
    ]);
    assert.doesNotMatch(problems.join("\n"), new RegExp(secret.slice(0, 12).replace(/[-+]/g, ".")));
  }
  assert.deepEqual(
    findValueShapes("a normal sentence about SUPABASE_SERVICE_ROLE_KEY and service_role"),
    [],
  );
});

test("the real inventory, .env.example and workflows are consistent", () => {
  const repo = readRepo();
  assert.ok(repo.workflows.length >= 3, "found the workflow files");
  assert.deepEqual(checkInventory(repo), []);
});
