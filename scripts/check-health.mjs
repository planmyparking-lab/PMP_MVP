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
// itself. Each attempt has one overall deadline of --timeout-ms (not an idle timeout), so a server that trickles
// bytes cannot hold it open. A 404 is permanent (a wrong --path or a route that does not exist), so it is reported at
// once instead of being retried. The delay between attempts is fixed on purpose: this is a small manual tool.
// Exit codes: 0 healthy, 1 unhealthy after all attempts, 2 usage error.
// Manual/operator tool with retries (for example after a production deploy). deploy-staging.yml still runs its own
// single curl against $CONSOLE_URL/api/health; this script is not wired into any workflow.
import { Buffer } from "node:buffer";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_PATH = "/api/health";
export const DEFAULTS = { attempts: 3, delayMs: 5000, timeoutMs: 10000 };
export const LIMITS = { maxAttempts: 10, maxDelayMs: 60000, maxTimeoutMs: 60000 };
const MAX_BODY_BYTES = 4096;
const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * True only for a loopback host: `localhost` (with or without a trailing dot), any 127.0.0.0/8 address, or [::1].
 * `new URL` has already lower-cased the name and turned forms such as 127.1 or 0x7f.1 into dotted decimal. A name that
 * merely contains these words (127.0.0.1.example.com, localhost.example.com, x.localhost) is not loopback: it
 * resolves through DNS and could point anywhere, so it must use https.
 */
export function isLoopbackHost(hostname) {
  const host = typeof hostname === "string" ? hostname.toLowerCase() : "";
  if (host === "localhost" || host === "localhost." || host === "[::1]") return true;
  return LOOPBACK_V4.test(host) && host.split(".").every((octet) => Number(octet) <= 255);
}

/** Usage text for an argument error. */
export const USAGE =
  "Usage: node scripts/check-health.mjs --url <https://host> [--path /api/health] [--attempts 1-10] [--delay-ms N] [--timeout-ms N]";

function wholeNumber(text, min, max) {
  if (typeof text !== "string" || !/^\d{1,9}$/.test(text)) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

const NUMERIC_FLAGS = {
  "--attempts": { key: "attempts", min: 1, max: LIMITS.maxAttempts },
  "--delay-ms": { key: "delayMs", min: 0, max: LIMITS.maxDelayMs },
  "--timeout-ms": { key: "timeoutMs", min: 1, max: LIMITS.maxTimeoutMs },
};

/** Parses argv (without node and script). Returns { args } or { error } with a message that never echoes the URL. */
export function parseArgs(argv) {
  const out = { url: null, path: DEFAULT_PATH, ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) return { error: `missing value for ${flag}` };
    const numeric = Object.hasOwn(NUMERIC_FLAGS, flag) ? NUMERIC_FLAGS[flag] : null;
    if (flag === "--url") out.url = value;
    else if (flag === "--path") out.path = value;
    else if (numeric) {
      const n = wholeNumber(value, numeric.min, numeric.max);
      if (n === null)
        return { error: `${flag} must be a whole number from ${numeric.min} to ${numeric.max}` };
      out[numeric.key] = n;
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
  if (base.protocol === "http:" && !isLoopbackHost(base.hostname))
    return { error: "plain http is only allowed for localhost; use https" };
  if (base.search !== "" || base.hash !== "")
    return { error: "the URL must not carry a query string or fragment" };
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//"))
    return { error: "the path must start with a single /" };
  const target = new URL(path, base);
  if (target.origin !== base.origin) return { error: "the path must stay on the same host" };
  return { target };
}

/**
 * Real HTTP request: GET, no redirects, no credentials, a size limit on the body and ONE overall deadline of
 * `timeoutMs` for the whole attempt (connect, headers and body), however slowly bytes arrive. When it expires the
 * request is destroyed and the promise rejects with Error("timeout"). Resolves with { status, word } only: the body is
 * read (up to MAX_BODY_BYTES) to find the short status word and is never returned.
 */
export function requestOnce(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = target.protocol === "https:" ? https : http;
    let timer = null;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(value);
    };
    const req = client.request(
      target,
      { method: "GET", headers: { accept: "application/json", "user-agent": "pmp-check-health" } },
      (res) => {
        const chunks = [];
        let size = 0;
        // Close and error both end the response: report what was read so far, never a partial body.
        const done = () =>
          finish(resolve, {
            status: res.statusCode ?? 0,
            word: statusWord(Buffer.concat(chunks).toString("utf8")),
          });
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size <= MAX_BODY_BYTES) chunks.push(chunk);
          else res.destroy();
        });
        res.on("close", done);
        res.on("error", done);
      },
    );
    timer = setTimeout(() => {
      finish(reject, new Error("timeout"));
      req.destroy();
    }, timeoutMs);
    req.on("error", (err) => finish(reject, err));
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

/** Healthy only for HTTP 200 and {"status":"ok"}. Takes { status, word } as returned by requestOnce. */
export function classify({ status, word }) {
  if (status === 200 && word === "ok") return { healthy: true, reason: "HTTP 200, status ok" };
  return {
    healthy: false,
    // A 404 will not fix itself on a retry (wrong --path, or the route is not deployed).
    permanent: status === 404,
    reason: `HTTP ${status}, status ${JSON.stringify(word)}`,
  };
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
      if (result.permanent) return { ok: false, attempts: n, reason: `${reason}; not retried` };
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
