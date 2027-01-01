import "server-only";
import { ensureDb, getClient } from "@/db";
import { enqueueManualJob } from "./pipeline";
import { runPipelineJob } from "./pipeline";

/**
 * Run-now core (fixer round 2027-01-01): enqueue a manual job for the
 * in-progress period, then attempt an immediate in-request drain of THAT job
 * (≤ pipeline wall budget of 45 s, inside a 60 s function). On success the
 * caller revalidates the dashboard and the row flips from "no report yet" to
 * the score without a reload. On deadline/failure the job stays queued for
 * the 30-minute heartbeat (which maps APP_URL + CRON_SECRET in its step env).
 * No cookies/revalidate here — the server action wraps this with those.
 */
export interface RunNowResult {
  enqueued: boolean;
  drained: boolean;
  jobId: string | null;
  reportId?: string;
  jobStatus?: "done" | "failed" | "released" | "queued";
}

export async function enqueueAndDrainNow(
  orgId: string,
  repoId: string,
  opts: {
    now?: number;
    /** Test seams — production never passes these. */
    fetchImpl?: typeof fetch;
    llm?: unknown;
    sender?: unknown;
  } = {},
): Promise<RunNowResult> {
  const now = opts.now ?? Date.now();
  const enqueued = await enqueueManualJob(orgId, repoId, now);

  // Resolve the job row we just enqueued (or the deduped existing one) so the
  // in-request drain targets exactly it — not whichever job happens to head
  // the queue.
  await ensureDb();
  const { inProgressPeriod } = await import("@/lib/period");
  const periodStart = inProgressPeriod(now).start;
  const rows = await getClient().execute({
    sql: `SELECT id, status FROM report_jobs
          WHERE repo_id = ? AND period_start = ? AND kind = 'manual'
          ORDER BY created_at DESC LIMIT 1`,
    args: [repoId, periodStart],
  });
  const jobRow = rows.rows[0];
  if (!jobRow) {
    return { enqueued, drained: false, jobId: null, jobStatus: "queued" };
  }
  const jobId = String(jobRow.id);
  const existingStatus = String(jobRow.status);
  if (existingStatus === "done" || existingStatus === "dead") {
    // Already terminal (deduped rerun) — nothing to drain in-request.
    return { enqueued, drained: false, jobId, jobStatus: existingStatus === "done" ? "done" : "queued" };
  }

  // In-request drain, targeting our job. The pipeline enforces its own 45 s
  // wall budget and releases the job back to pending on breach (heartbeat
  // resumes); a platform cut simply leaves it running → stale-lock re-claim.
  const result = await runPipelineJob({
    claimJobId: jobId,
    now,
    fetchImpl: opts.fetchImpl,
    llm: opts.llm as never,
    sender: opts.sender as never,
  });
  if (result.status === "done") {
    return { enqueued, drained: true, jobId, reportId: result.reportId, jobStatus: "done" };
  }
  if (result.status === "released") {
    return { enqueued, drained: false, jobId, jobStatus: "released" };
  }
  return {
    enqueued,
    drained: false,
    jobId,
    reportId: result.reportId,
    jobStatus: result.status === "failed" ? "failed" : "queued",
  };
}
