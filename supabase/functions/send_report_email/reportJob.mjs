// CLD-06: the report job, as plain JavaScript with every outside effect passed in, so Node tests it and Deno
// (the Edge runtime) runs the same file. No Deno API, no network call and no clock is used directly in here.
//
// One call handles one facility and one period (a job_runs row that run_report_job started):
//   1. fetch the PDF and the Excel file from the Console report route (IC-08), retrying a failed fetch up to 3 times;
//   2. store both in the private `reports` bucket (replacing an earlier file for the same period);
//   3. sign 7-day links;
//   4. email each recipient separately (they never see each other), with an idempotency key so a retry cannot send twice;
//   5. finish the job_runs row.
// Only reasons, counts and stage names are written to job_runs and the log: never an email address, a link, a secret or a
// message text from a service.
//
// TWO RACES, both guarded: (a) a crash between a successful send and the final finish() write must not lose that
// delivery -- recordDelivery() persists each one right after it happens, not only in finish()'s summary, so a retry
// never re-emails someone already sent to even if this invocation never reaches its own finish(); (b) an older,
// still-running attempt must not act, or write, after a retry has already started a newer one for the same run --
// the attempt number is checked against the row's current value before doing anything, and finish()'s own UPDATE is
// conditioned on that same attempt number so a late write from a superseded attempt cannot overwrite a newer one.

export const SIGNED_URL_SECONDS = 7 * 24 * 60 * 60; // exactly 7 days (sheet CLD-06)
export const FETCH_ATTEMPTS = 3;
export const FORMATS = ["pdf", "xlsx"];
const CONTENT_TYPE = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CADENCES = ["daily", "weekly", "monthly"];

/** Returns the payload when it is well formed, or null. */
export function parsePayload(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const { job_run_id, cadence, facility_id, period_start, period_end, attempt = 1 } = body;
  if (typeof job_run_id !== "string" || !UUID.test(job_run_id)) return null;
  if (typeof facility_id !== "string" || !UUID.test(facility_id)) return null;
  if (!CADENCES.includes(cadence)) return null;
  if (typeof period_start !== "string" || !DATE.test(period_start)) return null;
  if (typeof period_end !== "string" || !DATE.test(period_end)) return null;
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 1000) return null;
  return {
    jobRunId: job_run_id,
    cadence,
    facilityId: facility_id,
    periodStart: period_start,
    periodEnd: period_end,
    attempt,
  };
}

const escapeHtml = (s) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

export function buildEmail({ facilityName, cadence, periodStart, periodEnd, links }) {
  const period = periodStart === periodEnd ? periodStart : `${periodStart} to ${periodEnd}`;
  const subject = `${facilityName}: ${cadence} parking report, ${period}`;
  const text =
    `Your ${cadence} parking report for ${facilityName} (${period}) is ready.\n\n` +
    `PDF: ${links.pdf}\nExcel: ${links.xlsx}\n\nThe links work for 7 days.`;
  const html =
    `<p>Your ${cadence} parking report for <strong>${escapeHtml(facilityName)}</strong> (${period}) is ready.</p>` +
    `<p><a href="${escapeHtml(links.pdf)}">Download the PDF</a><br>` +
    `<a href="${escapeHtml(links.xlsx)}">Download the Excel file</a></p>` +
    `<p>The links work for 7 days.</p>`;
  return { subject, text, html };
}

async function fetchReport(deps, payload, format) {
  const { consoleUrl, routeSecret } = deps.config;
  const url =
    `${consoleUrl.replace(/\/+$/, "")}/api/reports/${payload.cadence}` +
    `?facility=${payload.facilityId}&date=${payload.periodStart}&format=${format}`;
  let lastStatus = 0;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const res = await deps.fetch(url, { headers: { "x-report-secret": routeSecret } });
      lastStatus = res.status;
      if (res.status === 200) return new Uint8Array(await res.arrayBuffer());
      // 4xx other than 429 cannot succeed on a retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
    } catch {
      lastStatus = 0;
    }
    if (attempt < FETCH_ATTEMPTS) await deps.sleep(1000 * 2 ** (attempt - 1));
  }
  const error = new Error("route fetch failed");
  error.stage = "route";
  error.code = lastStatus;
  throw error;
}

/**
 * A per-run, one-way tag for a recipient: the first 16 hex digits of SHA-256("<run id>:<email>"). job_runs.detail keeps
 * these (never the address) so a retry can skip the people who were already emailed.
 */
export async function recipientTag(jobRunId, email) {
  const bytes = new globalThis.TextEncoder().encode(`${jobRunId}:${email}`);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * deps = {
 *   config: { consoleUrl, routeSecret, resendKey, mailFrom },
 *   fetch, sleep,
 *   db: { getRun(id), facilityName(id), recipients(facilityId, cadence), recordDelivery(id, tag),
 *         finish(id, status, detail, expectedAttempt) },
 *   storage: { upload(path, bytes, contentType), signedUrl(path, seconds) },
 *   log(line)
 * }
 * Returns { status } and never throws: a failure is written to job_runs and returned.
 */
export async function runReportJob(rawPayload, deps) {
  const payload = parsePayload(rawPayload);
  if (!payload) return { status: "rejected" };

  const run = await deps.db.getRun(payload.jobRunId);
  // A call for a row that does not exist, or is not running, or names another facility or period, does nothing:
  // this is what stops a forged or repeated call from sending anything. The attempt check additionally stops a
  // dispatch that arrives late, after a retry has already moved the row to a newer attempt (run_report_job
  // increments attempts on every dispatch, including a retry) -- this call is for an attempt that is no longer
  // the current one, so it must not touch anything a newer attempt might already be doing.
  if (
    !run ||
    run.status !== "running" ||
    run.facility_id !== payload.facilityId ||
    run.period_start !== payload.periodStart ||
    run.job !== `${payload.cadence}_report` ||
    run.attempts !== payload.attempt
  ) {
    return { status: "ignored" };
  }

  // Recipients already emailed by an earlier attempt of this run (tags, never addresses).
  const alreadyDelivered = new Set(
    Array.isArray(run.detail?.delivered) ? run.detail.delivered : [],
  );

  const finish = async (status, detail) => {
    let outcome;
    try {
      outcome = await deps.db.finish(payload.jobRunId, status, detail, payload.attempt);
    } catch {
      // The row stays 'running'; run_report_job treats it as stale and tries again. Say so in the log.
      deps.log({
        event: "report.finish_failed",
        job: run.job,
        facility: payload.facilityId,
        status,
      });
      return { status: "finish_failed" };
    }
    // A newer attempt already superseded this one between the start-of-run check above and this write (the
    // race the attempt guard above cannot catch by itself, since it only looks once, at the start): the
    // conditional UPDATE (id AND attempts = payload.attempt) touched no row, so this attempt's result must not
    // overwrite whatever the newer attempt is doing or has already recorded.
    if (outcome?.updated === false) {
      deps.log({
        event: "report.finish_superseded",
        job: run.job,
        facility: payload.facilityId,
        attempt: payload.attempt,
      });
      return { status: "superseded" };
    }
    deps.log({
      event: "report.job",
      job: run.job,
      facility: payload.facilityId,
      status,
      ...detail,
      // The delivered tags are bookkeeping, not log material.
      delivered: undefined,
    });
    return { status };
  };

  let stage = "start";
  try {
    stage = "recipients";
    const recipients = await deps.db.recipients(payload.facilityId, payload.cadence);
    if (recipients.length === 0) return finish("skipped", { reason: "no_recipients" });

    const tags = new Map();
    for (const email of recipients) tags.set(email, await recipientTag(payload.jobRunId, email));
    const pending = recipients.filter((email) => !alreadyDelivered.has(tags.get(email)));
    const delivered = new Set([...alreadyDelivered]);
    if (pending.length === 0) {
      return finish("succeeded", {
        files: FORMATS.length,
        recipients: recipients.length,
        sent: 0,
        already_sent: recipients.length,
        failed: 0,
        attempt: payload.attempt,
        delivered: [...delivered],
      });
    }

    // The pdf and xlsx fetches are fully independent (two separate requests to the report route, IC-08), and pdf
    // rendering cold-launches a full headless Chromium per call (apps/console/src/lib/reports/pdf.ts's own
    // comment calls Vercel cold-start time "an open risk"), so running them one after another would add that
    // entire launch+render time to every job for no reason. The route itself still derives each format's
    // ReportData independently -- that duplication is a deeper, route-level change, not fixed here.
    stage = "route";
    const files = {};
    await Promise.all(
      FORMATS.map(async (format) => {
        files[format] = await fetchReport(deps, payload, format);
      }),
    );

    // Same reasoning: the upload and the sign-url call for each format are independent of the other format.
    stage = "storage";
    const links = {};
    await Promise.all(
      FORMATS.map(async (format) => {
        const path = `${payload.facilityId}/${payload.cadence}/${payload.periodStart}.${format}`;
        await deps.storage.upload(path, files[format], CONTENT_TYPE[format]);
        links[format] = await deps.storage.signedUrl(path, SIGNED_URL_SECONDS);
      }),
    );

    stage = "email";
    const facilityName = (await deps.db.facilityName(payload.facilityId)) ?? "Parking facility";
    const mail = buildEmail({
      facilityName,
      cadence: payload.cadence,
      periodStart: payload.periodStart,
      periodEnd: payload.periodEnd,
      links,
    });
    let sent = 0;
    let failed = 0;
    for (const email of pending) {
      try {
        const res = await deps.fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${deps.config.resendKey}`,
            "Content-Type": "application/json",
            // Resend answers 409 when a key is reused with a different body, and the signed links in the body change on
            // every attempt. So the key names the attempt too: one attempt cannot send twice, and a retry is not refused.
            // The people already emailed are skipped above, not left to this key.
            "Idempotency-Key": `${payload.jobRunId}:${payload.attempt}:${email}`,
          },
          body: JSON.stringify({ from: deps.config.mailFrom, to: [email], ...mail }),
        });
        if (res.ok) {
          sent++;
          delivered.add(tags.get(email));
          // Persisted now, not only in the final finish() write: if the isolate dies right after this send (the
          // exact case the stale-run recovery exists for), a retry must still know this recipient was already
          // emailed. A failure to persist is logged, not thrown -- the email is already sent either way, and
          // refusing to continue the loop over a bookkeeping write would make things worse, not safer.
          try {
            await deps.db.recordDelivery(payload.jobRunId, tags.get(email));
          } catch {
            deps.log({
              event: "report.record_delivery_failed",
              job: run.job,
              facility: payload.facilityId,
            });
          }
        } else failed++;
      } catch {
        failed++;
      }
    }
    const detail = {
      files: FORMATS.length,
      recipients: recipients.length,
      sent,
      already_sent: alreadyDelivered.size,
      failed,
      attempt: payload.attempt,
      delivered: [...delivered],
    };
    return finish(
      failed === 0 ? "succeeded" : "failed",
      failed === 0 ? detail : { ...detail, reason: "email_failed" },
    );
  } catch (error) {
    const detail = { reason: `${error?.stage ?? stage}_failed`, delivered: [...alreadyDelivered] };
    if (typeof error?.code === "number" && error.code > 0) detail.http_status = error.code;
    return finish("failed", detail);
  }
}
