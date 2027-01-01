import "server-only";
import { ensureDb, getClient } from "@/db";
import { enqueueManualJob } from "./pipeline";
import { runPipelineJob } from "./pipeline";

/**
 * Run-now core (fixer round 2): enqueue a manual job for the in-progress
 * period, then attempt an immediate in-request drain of THAT job (≤ pipeline
 * wall budget of 45 s, inside a 60 s function). On success the caller
 * revalidates the dashboard and the row flips from "no report yet" to the
 * score without a reload. On deadline/failure the job stays queued for the
 * 30-minute heartbeat.
 *
 * Round-2 fix: the manual slot is UNIQUE(repo_id, period_start, kind). A
 * FAILED job from an earlier attempt occupies that slot forever — ON CONFLICT
 * DO NOTHING yields enqueued=false and (before this fix) the action silently
 * did nothing while returning 200. An explicit Run now is a deliberate,
 * rate-limited user action: retryable states (failed/dead/pending-with-backoff)
 * are RESET to pending (attempts cleared, error cleared) and drained now.
 * Only a genuinely terminal 'done' skips the drain.
 */
export interface RunNowResult {
  enqueued: boolean;
  drained: boolean;
  jobId: string | null;
  reportId?: string;
  jobStatus?: "done" | "failed" | "released" | "queued" | "retrying" | "running";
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

  if (existingStatus === "done") {
    // Report already exists for this period — nothing to drain.
    return { enqueued, drained: false, jobId, jobStatus: "done" };
  }
  if (existingStatus === "running") {
    // Already in flight (this or another invocation). The stale-lock window
    // covers crashed runners; do not double-drain.
    return { enqueued, drained: false, jobId, jobStatus: "running" };
  }

  // failed | dead | pending(with future run_at): reset to a claimable state.
  // attempts=0 unblocks the dead-letter terminal state for explicit retries.
  await getClient().execute({
    sql: `UPDATE report_jobs
          SET status = 'pending', run_at = ?, attempts = 0, last_error = NULL, stage = NULL, locked_at = NULL
          WHERE id = ?`,
    args: [now, jobId],
  });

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
  if (result.status === "skipped") {
    // Claim lost (another worker) — the job stays queued for the heartbeat.
    return { enqueued, drained: false, jobId, jobStatus: "queued" };
  }
  return {
    enqueued,
    drained: false,
    jobId,
    reportId: result.reportId,
    jobStatus: result.status === "failed" ? "failed" : "queued",
  };
}
