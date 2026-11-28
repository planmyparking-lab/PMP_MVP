#!/usr/bin/env node
// CLD-01 secrets inventory check. Usage: node scripts/check-secrets-inventory.mjs
// Keeps three things in step, so "inventory complete" (CLD-01 acceptance) stays true:
//   1. every variable named in .env.example is listed in ops/secrets-inventory.md;
//   2. every `secrets.X` and `vars.X` a workflow reads is listed in ops/secrets-inventory.md;
//   3. neither the inventory nor .env.example contains a real value: .env.example values must be placeholders, and
//      the inventory must hold no JWT, key-shaped token or private key.
// It prints variable NAMES and file names only, never a value. Exit codes: 0 consistent, 1 problems found.
import { readdirSync, readFileSync } from "node:fs";
import { URL, fileURLToPath } from "node:url";

const root = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

const NAME = /[A-Z][A-Z0-9_]*[A-Z0-9]/;

/** Names that appear in backticks in the first column of any table row of the inventory. */
export function parseInventoryNames(text) {
  const names = new Set();
  for (const line of text.split("\n")) {
    if (!line.startsWith("|") || /^\|\s*-/.test(line)) continue;
    const firstCell = line.split("|")[1] ?? "";
    for (const m of firstCell.matchAll(/`([A-Z][A-Z0-9_]*[A-Z0-9])`/g)) names.add(m[1]);
  }
  return names;
}

/** Variable assignments in .env.example, as [name, value] pairs. Comments and blank lines are ignored. */
export function parseEnvExample(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.match(new RegExp(`^(${NAME.source})=(.*)$`));
    if (m) out.push([m[1], m[2].trim()]);
  }
  return out;
}

/** Names of `secrets.X` and `vars.X` read by a workflow. `github.*` contexts are not ours and are ignored. */
export function parseWorkflowRefs(text) {
  const names = new Set();
  for (const m of text.matchAll(/\b(?:secrets|vars)\.([A-Z][A-Z0-9_]*)\b/g)) names.add(m[1]);
  return names;
}

// Values a placeholder may have. Anything else in .env.example is treated as a possibly real value.
const PLACEHOLDER =
  /^(|replace-me|true|false|https:\/\/your-[a-z-]+\.supabase\.co|your-[a-z-]+-ref)$/;

// Shapes of real credentials. Deliberately narrow: this is a guard for the inventory, not a second scanner.
const VALUE_SHAPES = [
  ["a JSON Web Token", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["a Supabase secret key", /\bsb_secret_[A-Za-z0-9_-]{8,}/],
  ["an AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["a private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

/** Descriptions (never the text) of credential-shaped values in `text`. */
export function findValueShapes(text) {
  return VALUE_SHAPES.filter(([, re]) => re.test(text)).map(([label]) => label);
}

/**
 * Returns a list of problem strings, empty when consistent. `workflows` is an array of { file, text }.
 * Problems name variables and files, never values.
 */
export function checkInventory({ inventory, envExample, workflows }) {
  const problems = [];
  const listed = parseInventoryNames(inventory);

  const envPairs = parseEnvExample(envExample);
  for (const [name] of envPairs) {
    if (!listed.has(name))
      problems.push(`.env.example: ${name} is not in ops/secrets-inventory.md`);
  }
  for (const [name, value] of envPairs) {
    if (!PLACEHOLDER.test(value))
      problems.push(`.env.example: ${name} has a value that is not a placeholder`);
  }
  for (const { file, text } of workflows) {
    for (const name of parseWorkflowRefs(text)) {
      if (!listed.has(name)) problems.push(`${file}: ${name} is not in ops/secrets-inventory.md`);
    }
  }
  for (const label of findValueShapes(inventory))
    problems.push(`ops/secrets-inventory.md: contains ${label}`);
  for (const label of findValueShapes(envExample)) problems.push(`.env.example: contains ${label}`);
  return problems;
}

/** Reads the real files. */
export function readRepo() {
  const dir = root(".github/workflows");
  const workflows = readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => ({ file: `.github/workflows/${f}`, text: readFileSync(`${dir}/${f}`, "utf8") }));
  return {
    inventory: readFileSync(root("ops/secrets-inventory.md"), "utf8"),
    envExample: readFileSync(root(".env.example"), "utf8"),
    workflows,
  };
}

if (process.argv[1] && process.argv[1].endsWith("check-secrets-inventory.mjs")) {
  const problems = checkInventory(readRepo());
  if (problems.length > 0) {
    console.error(problems.map((p) => `ERROR: ${p}`).join("\n"));
    process.exit(1);
  }
  console.log("check-secrets-inventory: OK");
}
