// Tests for scripts/check-health.mjs. Every request goes to an in-process server on 127.0.0.1 (nothing leaves the
// machine), and waits between attempts are injected, so the tests are deterministic and fast.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { URL, fileURLToPath } from "node:url";
import {
  buildTarget,
  checkHealth,
  classify,
  parseArgs,
  requestOnce,
  statusWord,
} from "./check-health.mjs";

const SCRIPT = fileURLToPath(new URL("./check-health.mjs", import.meta.url));

/** Runs the script as a child process without blocking this process's event loop (the test servers live here). */
function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** Starts a server whose handler is replaced per test; returns its base URL, a request counter and a closer. */
async function serve(handler) {
  const state = { requests: 0, handler };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    state.handler(req, res, state.requests);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

const json = (status, body) => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

async function run(srv, overrides = {}) {
  const built = buildTarget(srv.base);
  assert.ok(built.target, built.error);
  const lines = [];
  const waits = [];
  const result = await checkHealth(
    { target: built.target, attempts: 3, delayMs: 7, timeoutMs: 1000, ...overrides },
    { log: (l) => lines.push(l), wait: async (ms) => waits.push(ms) },
  );
  return { result, lines, waits };
}

test("healthy: HTTP 200 with status ok passes on the first attempt, with no wait", async () => {
  const srv = await serve(json(200, { status: "ok" }));
  try {
    const { result, waits } = await run(srv);
    assert.deepEqual(result, { ok: true, attempts: 1, reason: "HTTP 200, status ok" });
    assert.deepEqual(waits, []);
    assert.equal(srv.state.requests, 1);
  } finally {
    await srv.close();
  }
});

test("503 unavailable fails after every attempt, waiting between them but not after the last", async () => {
  const srv = await serve(json(503, { status: "unavailable" }));
  try {
    const { result, lines, waits } = await run(srv, { attempts: 3, delayMs: 7 });
    assert.equal(result.ok, false);
    assert.equal(result.attempts, 3);
    assert.equal(result.reason, 'HTTP 503, status "unavailable"');
    assert.deepEqual(waits, [7, 7]);
    assert.equal(srv.state.requests, 3);
    assert.equal(lines.length, 3);
  } finally {
    await srv.close();
  }
});

test("503 unconfigured is reported as such, so a missing Supabase setting is not mistaken for an outage", async () => {
  const srv = await serve(json(503, { status: "unconfigured" }));
  try {
    const { result } = await run(srv, { attempts: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'HTTP 503, status "unconfigured"');
  } finally {
    await srv.close();
  }
});

test("a 200 alone is not enough: the body must say ok", async () => {
  for (const body of [{ status: "degraded" }, "<html>Welcome</html>", "", { ok: true }]) {
    const srv = await serve(json(200, body));
    try {
      const { result } = await run(srv, { attempts: 1 });
      assert.equal(result.ok, false, JSON.stringify(body));
    } finally {
      await srv.close();
    }
  }
});

test("a flaky start recovers: two 503s then 200 passes on attempt 3", async () => {
  const srv = await serve((req, res, n) =>
    n < 3 ? json(503, { status: "unavailable" })(req, res) : json(200, { status: "ok" })(req, res),
  );
  try {
    const { result, waits } = await run(srv, { attempts: 5 });
    assert.deepEqual(result, { ok: true, attempts: 3, reason: "HTTP 200, status ok" });
    assert.deepEqual(waits, [7, 7]);
    assert.equal(srv.state.requests, 3);
  } finally {
    await srv.close();
  }
});

test("a redirect is not followed and counts as unhealthy", async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
    res.end();
  });
  try {
    const { result } = await run(srv, { attempts: 1 });
    assert.equal(result.ok, false);
    assert.match(result.reason, /^HTTP 302/);
    assert.equal(srv.state.requests, 1);
  } finally {
    await srv.close();
  }
});

test("a server that never answers is reported as a timeout", async () => {
  const srv = await serve(() => {
    /* never respond */
  });
  try {
    const { result } = await run(srv, { attempts: 1, timeoutMs: 150 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "timeout");
  } finally {
    await srv.close();
  }
});

test("a refused connection is a connection error, not a crash", async () => {
  const srv = await serve(json(200, { status: "ok" }));
  const base = srv.base;
  await srv.close();
  const built = buildTarget(base);
  const result = await checkHealth(
    { target: built.target, attempts: 2, delayMs: 0, timeoutMs: 500 },
    { wait: async () => {} },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "connection error");
});

test("the body is never echoed: only a short lowercase status word is kept", async () => {
  assert.equal(statusWord('{"status":"ok"}'), "ok");
  assert.equal(statusWord('{"status":"ok-SECRET-KEY"}'), "unreadable");
  assert.equal(statusWord('{"status":"' + "a".repeat(40) + '"}'), "unreadable");
  assert.equal(statusWord("not json"), "unreadable");
  assert.equal(statusWord("null"), "unreadable");
  const srv = await serve(json(503, { status: "unavailable", detail: "password=hunter2" }));
  try {
    const { result, lines } = await run(srv, { attempts: 1 });
    assert.doesNotMatch(JSON.stringify([result, lines]), /hunter2|password/);
  } finally {
    await srv.close();
  }
});

test("an oversized body is cut off rather than buffered", async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"status":"ok","pad":"${"x".repeat(200000)}"}`);
  });
  try {
    const out = await requestOnce(new URL(srv.base), 1000);
    assert.equal(out.status, 200);
    assert.ok(out.body.length <= 4096);
    assert.equal(
      classify(out).healthy,
      false,
      "a truncated body is not valid JSON, so not healthy",
    );
  } finally {
    await srv.close();
  }
});

test("the request carries no credentials or cookies", async () => {
  let seen;
  const srv = await serve((req, res) => {
    seen = req.headers;
    json(200, { status: "ok" })(req, res);
  });
  try {
    await run(srv, { attempts: 1 });
    assert.equal(seen.authorization, undefined);
    assert.equal(seen.cookie, undefined);
    assert.equal(seen.apikey, undefined);
  } finally {
    await srv.close();
  }
});

test("buildTarget accepts https hosts and localhost over http, and builds the default path", () => {
  assert.equal(
    buildTarget("https://console.example.com").target.href,
    "https://console.example.com/api/health",
  );
  assert.equal(
    buildTarget("https://console.example.com/", "/api/health").target.pathname,
    "/api/health",
  );
  assert.equal(
    buildTarget("http://localhost:3000").target.href,
    "http://localhost:3000/api/health",
  );
  assert.equal(buildTarget("http://127.0.0.1:3000").target.hostname, "127.0.0.1");
});

test("buildTarget refuses anything unsafe, without echoing the input", () => {
  const cases = [
    ["http://console.example.com", "plain http"],
    ["ftp://console.example.com", "only http"],
    ["https://user:hunter2@console.example.com", "credentials"],
    ["https://console.example.com/?token=hunter2", "query"],
    ["https://console.example.com/#hunter2", "fragment"],
    ["not a url hunter2", "not valid"],
  ];
  for (const [url, expected] of cases) {
    const out = buildTarget(url);
    assert.ok(out.error, url);
    assert.match(out.error, new RegExp(expected));
    assert.doesNotMatch(out.error, /hunter2|console\.example\.com/);
  }
  for (const path of ["api/health", "//evil.example.com/x", "", 5]) {
    assert.ok(buildTarget("https://console.example.com", path).error, String(path));
  }
});

test("parseArgs applies defaults and validates every number", () => {
  assert.deepEqual(parseArgs(["--url", "https://a.example"]).args, {
    url: "https://a.example",
    path: "/api/health",
    attempts: 3,
    delayMs: 5000,
    timeoutMs: 10000,
  });
  const ok = parseArgs([
    "--url",
    "https://a.example",
    "--attempts",
    "5",
    "--delay-ms",
    "0",
    "--timeout-ms",
    "250",
  ]);
  assert.equal(ok.args.attempts, 5);
  assert.equal(ok.args.delayMs, 0);
  assert.equal(ok.args.timeoutMs, 250);
  for (const bad of [
    [],
    ["--url"],
    ["--url", "https://a.example", "--attempts", "0"],
    ["--url", "https://a.example", "--attempts", "11"],
    ["--url", "https://a.example", "--attempts", "2.5"],
    ["--url", "https://a.example", "--attempts", "-1"],
    ["--url", "https://a.example", "--delay-ms", "60001"],
    ["--url", "https://a.example", "--timeout-ms", "0"],
    ["--url", "https://a.example", "--nope", "1"],
  ]) {
    assert.ok(parseArgs(bad).error, JSON.stringify(bad));
  }
});

test("command line: exit 0 when healthy, 1 when unhealthy, 2 on a usage error", async () => {
  const healthy = await serve(json(200, { status: "ok" }));
  const down = await serve(json(503, { status: "unavailable" }));
  try {
    const okRun = await runCli(["--url", healthy.base, "--attempts", "1", "--timeout-ms", "2000"]);
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /check-health: OK/);

    const badRun = await runCli([
      "--url",
      down.base,
      "--attempts",
      "2",
      "--delay-ms",
      "0",
      "--timeout-ms",
      "2000",
    ]);
    assert.equal(badRun.status, 1);
    assert.match(badRun.stderr, /FAILED .* after 2 attempt\(s\): HTTP 503, status "unavailable"/);
    assert.equal(down.state.requests, 2);

    const usage = await runCli(["--url", "http://console.example.com"]);
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /plain http/);
    assert.doesNotMatch(usage.stderr, /console\.example\.com\//);
  } finally {
    await healthy.close();
    await down.close();
  }
});
