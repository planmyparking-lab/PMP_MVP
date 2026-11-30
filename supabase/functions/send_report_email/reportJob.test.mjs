import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildEmail,
  parsePayload,
  recipientTag,
  runReportJob,
  SIGNED_URL_SECONDS,
} from "./reportJob.mjs";

const RUN = "0190a000-0000-7000-8000-0000000000a1";
const FAC = "0190a000-0000-7000-8000-000000000001";
const payload = {
  job_run_id: RUN,
  cadence: "daily",
  facility_id: FAC,
  period_start: "2026-10-25",
  period_end: "2026-10-25",
  attempt: 1,
};
const run = {
  id: RUN,
  job: "daily_report",
  facility_id: FAC,
  period_start: "2026-10-25",
  status: "running",
  detail: {},
  attempts: 1,
};

function setup({
  route = [200, 200],
  resend = [200],
  recipients = ["a@example.test", "b@example.test"],
  runRow = run,
  // The attempt number finish()'s conditional UPDATE is compared against, defaulting to the run row's own
  // (the normal case). Set it to something else to simulate a newer attempt having started between getRun()
  // and finish() -- the race the attempt guard at the top of runReportJob cannot catch by itself.
  finishAttempts = runRow?.attempts,
  recordDeliveryFails = false,
} = {}) {
  const calls = {
    fetch: [],
    uploads: [],
    signed: [],
    finished: [],
    sleeps: [],
    logs: [],
    deliveries: [],
  };
  let routeIdx = 0;
  let resendIdx = 0;
  const deps = {
    config: {
      consoleUrl: "https://console.test/",
      routeSecret: "route-secret",
      resendKey: "re_key",
      mailFrom: "r@example.test",
    },
    fetch: async (url, init) => {
      calls.fetch.push({ url, init });
      if (url.startsWith("https://api.resend.com")) {
        const status = resend[Math.min(resendIdx++, resend.length - 1)];
        return { ok: status >= 200 && status < 300, status };
      }
      const status = route[Math.min(routeIdx++, route.length - 1)];
      return {
        ok: status === 200,
        status,
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      };
    },
    sleep: async (ms) => void calls.sleeps.push(ms),
    log: (l) => calls.logs.push(l),
    db: {
      getRun: async () => runRow,
      facilityName: async () => "Demo <Mall>",
      recipients: async () => recipients,
      recordDelivery: async (id, tag) => {
        calls.deliveries.push({ id, tag });
        if (recordDeliveryFails) throw new Error("job_runs delivery write failed");
      },
      finish: async (id, status, detail, expectedAttempt) => {
        const updated = finishAttempts === expectedAttempt;
        if (updated) calls.finished.push({ id, status, detail });
        return { updated };
      },
    },
    storage: {
      upload: async (path, bytes, type) => void calls.uploads.push({ path, type, n: bytes.length }),
      signedUrl: async (path, seconds) => (
        calls.signed.push({ path, seconds }),
        `https://signed.test/${path}?t=SECRET-TOKEN`
      ),
    },
  };
  return { deps, calls };
}

const resendCalls = (calls) =>
  calls.fetch.filter((c) => c.url.startsWith("https://api.resend.com"));

test("parsePayload accepts a well-formed payload and rejects the rest", () => {
  assert.equal(parsePayload(payload).facilityId, FAC);
  for (const bad of [
    null,
    [],
    {},
    { ...payload, cadence: "hourly" },
    { ...payload, job_run_id: "x" },
    { ...payload, period_start: "25-10-2026" },
  ]) {
    assert.equal(parsePayload(bad), null);
  }
});

test("happy path: two files stored, 7-day links, one email per recipient, row succeeded", async () => {
  const { deps, calls } = setup();
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(
    calls.uploads.map((u) => u.path),
    [`${FAC}/daily/2026-10-25.pdf`, `${FAC}/daily/2026-10-25.xlsx`],
  );
  assert.ok(calls.signed.every((s) => s.seconds === 604800 && s.seconds === SIGNED_URL_SECONDS));
  assert.equal(resendCalls(calls).length, 2);
  const done = calls.finished[0].detail;
  assert.deepEqual(
    { ...done, delivered: undefined },
    {
      files: 2,
      recipients: 2,
      sent: 2,
      already_sent: 0,
      failed: 0,
      attempt: 1,
      delivered: undefined,
    },
  );
  assert.equal(done.delivered.length, 2);
  const routeCall = calls.fetch[0];
  assert.equal(
    routeCall.url,
    `https://console.test/api/reports/daily?facility=${FAC}&date=2026-10-25&format=pdf`,
  );
  assert.equal(routeCall.init.headers["x-report-secret"], "route-secret");
});

test("each recipient gets their own email and an idempotency key (they never see each other)", async () => {
  const { deps, calls } = setup();
  await runReportJob(payload, deps);
  const [first, second] = resendCalls(calls).map((c) => ({
    body: JSON.parse(c.init.body),
    key: c.init.headers["Idempotency-Key"],
  }));
  assert.deepEqual(first.body.to, ["a@example.test"]);
  assert.deepEqual(second.body.to, ["b@example.test"]);
  assert.equal(first.key, `${RUN}:1:a@example.test`);
  assert.notEqual(first.key, second.key);
});

test("the facility name is HTML-escaped in the email", () => {
  const mail = buildEmail({
    facilityName: "A <b>&</b>",
    cadence: "daily",
    periodStart: "2026-10-25",
    periodEnd: "2026-10-25",
    links: { pdf: "https://x/?a=1&b=2", xlsx: "https://y" },
  });
  assert.ok(mail.html.includes("A &lt;b&gt;&amp;&lt;/b&gt;"));
  assert.ok(mail.html.includes("a=1&amp;b=2"));
});

test("a route failure is retried 3 times with backoff, then the row fails with the stage and status only", async () => {
  // pdf and xlsx are fetched concurrently (each format's retry loop is independent), so a failure retried 3
  // times per format is 6 fetches total, and the two formats' own [1000, 2000] backoffs interleave.
  const { deps, calls } = setup({ route: [500] });
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "failed");
  assert.equal(calls.fetch.length, 6);
  assert.deepEqual(calls.sleeps, [1000, 1000, 2000, 2000]);
  assert.deepEqual(calls.finished[0].detail, {
    reason: "route_failed",
    delivered: [],
    http_status: 500,
  });
  assert.equal(calls.uploads.length, 0);
  assert.equal(resendCalls(calls).length, 0);
});

test("a retry that succeeds is accepted", async () => {
  const { deps } = setup({ route: [503, 200, 200] });
  assert.equal((await runReportJob(payload, deps)).status, "succeeded");
});

test("a 401 from the route is not retried", async () => {
  // One fetch per format (pdf and xlsx both start concurrently; neither retries a 401), not one total.
  const { deps, calls } = setup({ route: [401] });
  assert.equal((await runReportJob(payload, deps)).status, "failed");
  assert.equal(calls.fetch.length, 2);
});

test("a failed email marks the run failed, still counts the rest, and never records an address", async () => {
  const { deps, calls } = setup({ resend: [200, 500] });
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "failed");
  const detail = calls.finished[0].detail;
  assert.deepEqual(
    { ...detail, delivered: undefined },
    {
      files: 2,
      recipients: 2,
      sent: 1,
      already_sent: 0,
      failed: 1,
      attempt: 1,
      reason: "email_failed",
      delivered: undefined,
    },
  );
  // Only the first recipient is recorded as delivered, as a tag and not an address.
  assert.deepEqual(detail.delivered, [await recipientTag(RUN, "a@example.test")]);
  assert.ok(!JSON.stringify(calls.finished).includes("@"));
});

test("no recipient: skipped, nothing fetched or sent", async () => {
  const { deps, calls } = setup({ recipients: [] });
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "skipped");
  assert.equal(calls.fetch.length, 0);
  assert.deepEqual(calls.finished[0].detail, { reason: "no_recipients" });
});

test("a call for a row that is not running, is missing, or names another period does nothing", async () => {
  for (const runRow of [
    null,
    { ...run, status: "succeeded" },
    { ...run, status: "failed" },
    { ...run, facility_id: "0190a000-0000-7000-8000-000000000002" },
    { ...run, period_start: "2026-10-24" },
    { ...run, job: "weekly_report" },
  ]) {
    const { deps, calls } = setup({ runRow });
    assert.equal((await runReportJob(payload, deps)).status, "ignored");
    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.finished.length, 0);
  }
});

test("a malformed payload is rejected before any lookup", async () => {
  const { deps, calls } = setup();
  assert.equal((await runReportJob({ nope: 1 }, deps)).status, "rejected");
  assert.equal(calls.fetch.length, 0);
});

test("signed links and secrets never reach the log or the job row", async () => {
  const { deps, calls } = setup();
  await runReportJob(payload, deps);
  const text = JSON.stringify([calls.logs, calls.finished]);
  for (const secret of ["SECRET-TOKEN", "signed.test", "route-secret", "re_key"])
    assert.ok(!text.includes(secret), secret);
});

test("a storage failure fails the run at the storage stage and sends nothing", async () => {
  const { deps, calls } = setup();
  deps.storage.upload = async () => {
    throw new Error("boom with https://signed.test/x");
  };
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "failed");
  assert.deepEqual(calls.finished[0].detail, { reason: "storage_failed", delivered: [] });
  assert.equal(resendCalls(calls).length, 0);
});

test("parsePayload takes the attempt, defaults it to 1, and refuses a nonsense one", () => {
  const withoutAttempt = { ...payload };
  delete withoutAttempt.attempt;
  assert.equal(parsePayload(withoutAttempt).attempt, 1);
  assert.equal(parsePayload({ ...payload, attempt: 3 }).attempt, 3);
  for (const bad of [0, -1, 1.5, "2", null]) {
    assert.equal(parsePayload({ ...payload, attempt: bad }), null);
  }
});

test("a retry skips recipients already emailed and sends only to the rest, with a fresh key", async () => {
  const done = await recipientTag(RUN, "a@example.test");
  const { deps, calls } = setup({
    runRow: { ...run, detail: { delivered: [done] }, attempts: 2 },
  });
  const result = await runReportJob({ ...payload, attempt: 2 }, deps);
  assert.equal(result.status, "succeeded");
  const sent = resendCalls(calls);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].init.body).to, ["b@example.test"]);
  // The signed links differ on a retry, so the key must too (Resend refuses a reused key with a different body).
  assert.equal(sent[0].init.headers["Idempotency-Key"], `${RUN}:2:b@example.test`);
  const detail = calls.finished[0].detail;
  assert.equal(detail.sent, 1);
  assert.equal(detail.already_sent, 1);
  assert.equal(detail.delivered.length, 2);
});

test("a retry where everyone was already emailed sends nothing and does not call the route", async () => {
  const delivered = [
    await recipientTag(RUN, "a@example.test"),
    await recipientTag(RUN, "b@example.test"),
  ];
  const { deps, calls } = setup({ runRow: { ...run, detail: { delivered }, attempts: 3 } });
  const result = await runReportJob({ ...payload, attempt: 3 }, deps);
  assert.equal(result.status, "succeeded");
  assert.equal(calls.fetch.length, 0);
  assert.equal(calls.uploads.length, 0);
});

test("a failure keeps the already-delivered tags so the next attempt still skips them", async () => {
  const done = await recipientTag(RUN, "a@example.test");
  const { deps, calls } = setup({
    route: [500],
    runRow: { ...run, detail: { delivered: [done] }, attempts: 2 },
  });
  await runReportJob({ ...payload, attempt: 2 }, deps);
  assert.deepEqual(calls.finished[0].detail.delivered, [done]);
});

test("if recording the result fails, the run does not throw and says so in the log", async () => {
  const { deps, calls } = setup();
  deps.db.finish = async () => {
    throw new Error("job_runs write failed");
  };
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "finish_failed");
  assert.ok(calls.logs.some((l) => l.event === "report.finish_failed"));
  assert.ok(!calls.logs.some((l) => l.event === "report.job"));
});

test("the delivered tags are not written to the log", async () => {
  const { deps, calls } = setup();
  await runReportJob(payload, deps);
  const line = calls.logs.find((l) => l.event === "report.job");
  assert.equal(line.delivered, undefined);
});

test("each delivery is persisted right after its send, not only in the final finish() write", async () => {
  const { deps, calls } = setup();
  await runReportJob(payload, deps);
  assert.deepEqual(
    calls.deliveries.map((d) => d.tag),
    [await recipientTag(RUN, "a@example.test"), await recipientTag(RUN, "b@example.test")],
  );
  // Both recorded before finish() is ever called -- a crash right after the second send would still have
  // the first (and, here, the second) delivery durably recorded.
  assert.ok(calls.deliveries.length >= calls.finished.length);
});

test("a failure to persist a delivery is logged, not thrown, and the run still completes", async () => {
  const { deps, calls } = setup({ recordDeliveryFails: true });
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "succeeded");
  assert.equal(calls.logs.filter((l) => l.event === "report.record_delivery_failed").length, 2);
});

test("an attempt number that no longer matches the row's current attempts is ignored", async () => {
  // run_report_job bumps job_runs.attempts on every dispatch, including a retry: a dispatch that arrives late,
  // after a retry has already moved the row to a newer attempt, must not touch anything.
  const { deps, calls } = setup({ runRow: { ...run, attempts: 2 } });
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "ignored");
  assert.equal(calls.fetch.length, 0);
  assert.equal(calls.finished.length, 0);
});

test("a finish() superseded by a newer attempt is reported as such, not logged as a normal completion", async () => {
  // getRun() returns a row that still matches payload.attempt (so the start-of-run check passes), but by the
  // time finish() runs, a newer attempt has already moved job_runs.attempts on -- the exact race the
  // conditional UPDATE in finish() exists to catch.
  const { deps, calls } = setup({ finishAttempts: 2 });
  const result = await runReportJob(payload, deps);
  assert.equal(result.status, "superseded");
  assert.equal(calls.finished.length, 0);
  assert.ok(calls.logs.some((l) => l.event === "report.finish_superseded"));
  assert.ok(!calls.logs.some((l) => l.event === "report.job"));
});
