#!/usr/bin/env node
// CLD-01 / CLD-10 post-deploy health check. Usage:
//   node scripts/check-health.mjs --url https://console.example.com
//   node scripts/check-health.mjs --url https://console.example.com --attempts 5 --delay-ms 10000 --timeout-ms 8000
// Calls the Console health route (apps/console/app/api/health/route.ts; contract in apps/console/src/lib/health.ts):
// healthy is exactly HTTP 200 with {"status":"ok"}. HTTP 503 with "unconfigured" or "unavailable", any other status
// code, a redirect (never followed), a body that is not that JSON, a timeout or a connection error is unhealthy. It
// retries up to --attempts times, because a fresh deploy can take a moment to answer, and exits 0 only if one attempt
// is healthy.
// It sends no credentials and no cookies, refuses a URL that carries credentials, and refuses plain http except for
// localhost. It prints the origin, the HTTP status and a short lowercase status word from the body, never the body
// itself. Exit codes: 0 healthy, 1 unhealthy after all attempts, 2 usage error.
// Manual/operator tool with retries (for example after a production deploy). deploy-staging.yml still runs its own
// single curl against $CONSOLE_URL/api/health; this script is not wired into any workflow.
import { Buffer } from "node:buffer";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_PATH = "/api/health";
export const DEFAULTS = { attempts: 3, delayMs: 5000, timeoutMs: 10000 };
export const LIMITS = { maxAttempts: 10, maxDelayMs: 60000, maxTimeoutMs: 60000 };
const MAX_BODY_BYTES = 4096;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Usage text for an argument error. */
export const USAGE =
  "Usage: node scripts/check-health.mjs --url <https://host> [--path /api/health] [--attempts 1-10] [--delay-ms N] [--timeout-ms N]";

function wholeNumber(text, min, max) {
  if (typeof text !== "string" || !/^\d{1,9}$/.test(text)) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

/** Parses argv (without node and script). Returns { args } or { error } with a message that never echoes the URL. */
export function parseArgs(argv) {
  const out = { url: null, path: DEFAULT_PATH, ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) return { error: `missing value for ${flag}` };
    if (flag === "--url") out.url = value;
    else if (flag === "--path") out.path = value;
    else if (flag === "--attempts") {
      const n = wholeNumber(value, 1, LIMITS.maxAttempts);
      if (n === null)
        return { error: `--attempts must be a whole number from 1 to ${LIMITS.maxAttempts}` };
      out.attempts = n;
    } else if (flag === "--delay-ms") {
      const n = wholeNumber(value, 0, LIMITS.maxDelayMs);
      if (n === null)
        return { error: `--delay-ms must be a whole number from 0 to ${LIMITS.maxDelayMs}` };
      out.delayMs = n;
    } else if (flag === "--timeout-ms") {
      const n = wholeNumber(value, 1, LIMITS.maxTimeoutMs);
      if (n === null)
        return { error: `--timeout-ms must be a whole number from 1 to ${LIMITS.maxTimeoutMs}` };
      out.timeoutMs = n;
    } else return { error: `unknown option ${flag}` };
  }
  if (!out.url) return { error: "--url is required" };
  return { args: out };
}

/**
 * Validates the base URL and path and returns the URL to call, or an error string. Never includes the input in the
 * message, because a URL can carry a token.
 */
export function buildTarget(baseUrl, path = DEFAULT_PATH) {
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return { error: "the URL is not valid" };
  }
  if (base.protocol !== "https:" && base.protocol !== "http:")
    return { error: "only http and https URLs are supported" };
  if (base.username !== "" || base.password !== "")
    return { error: "the URL must not carry credentials" };
  if (base.protocol === "http:" && !LOCAL_HOSTS.has(base.hostname))
    return { error: "plain http is only allowed for localhost; use https" };
  if (base.search !== "" || base.hash !== "")
    return { error: "the URL must not carry a query string or fragment" };
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//"))
    return { error: "the path must start with a single /" };
  const target = new URL(path, base);
  if (target.origin !== base.origin) return { error: "the path must stay on the same host" };
  return { target };
}

/** Real HTTP request: GET, no redirects, no credentials, a size limit on the body and a hard timeout. */
export function requestOnce(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = target.protocol === "https:" ? https : http;
    const req = client.request(
      target,
      { method: "GET", headers: { accept: "application/json", "user-agent": "pmp-check-health" } },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size <= MAX_BODY_BYTES) chunks.push(chunk);
          else res.destroy();
        });
        res.on("close", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
}

/** A short lowercase word from the body's `status` field, or "unreadable". Nothing else of the body is kept. */
export function statusWord(body) {
  try {
    const parsed = JSON.parse(body);
    const word = parsed && typeof parsed === "object" ? parsed.status : undefined;
    return typeof word === "string" && /^[a-z_]{1,24}$/.test(word) ? word : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Healthy only for HTTP 200 and {"status":"ok"}. */
export function classify({ status, body }) {
  const word = statusWord(body);
  if (status === 200 && word === "ok") return { healthy: true, reason: "HTTP 200, status ok" };
  return { healthy: false, reason: `HTTP ${status}, status ${JSON.stringify(word)}` };
}

/**
 * Runs up to `attempts` probes with `delayMs` between them (none after the last). `request` and `wait` are injectable
 * so tests need no real clock. Returns { ok, attempts, reason } and calls `log` once per attempt.
 */
export async function checkHealth(
  { target, attempts, delayMs, timeoutMs },
  { request = requestOnce, wait = sleep, log = () => {} } = {},
) {
  let reason = "no attempt was made";
  for (let n = 1; n <= attempts; n += 1) {
    try {
      const result = classify(await request(target, timeoutMs));
      reason = result.reason;
      log(`attempt ${n}/${attempts}: ${result.healthy ? "healthy" : "unhealthy"} (${reason})`);
      if (result.healthy) return { ok: true, attempts: n, reason };
    } catch (err) {
      reason = err instanceof Error && err.message === "timeout" ? "timeout" : "connection error";
      log(`attempt ${n}/${attempts}: unhealthy (${reason})`);
    }
    if (n < attempts) await wait(delayMs);
  }
  return { ok: false, attempts, reason };
}

if (process.argv[1] && process.argv[1].endsWith("check-health.mjs")) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`ERROR: ${parsed.error}\n${USAGE}`);
    process.exit(2);
  }
  const built = buildTarget(parsed.args.url, parsed.args.path);
  if (built.error) {
    console.error(`ERROR: ${built.error}\n${USAGE}`);
    process.exit(2);
  }
  const where = `${built.target.origin}${built.target.pathname}`;
  const result = await checkHealth(
    { target: built.target, ...parsed.args },
    { log: (line) => console.log(`check-health: ${line}`) },
  );
  if (!result.ok) {
    console.error(
      `check-health: FAILED for ${where} after ${result.attempts} attempt(s): ${result.reason}`,
    );
    process.exit(1);
  }
  console.log(`check-health: OK for ${where} (attempt ${result.attempts})`);
}
