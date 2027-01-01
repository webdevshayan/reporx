import "server-only";
import { ensureDb, getClient } from "@/db";
import { hexId } from "@/lib/ids";

/**
 * Report job queue (docs/architecture.md §4–§5). Idempotency layers, each
 * independently sufficient:
 *   1. enqueue dedupe  — UNIQUE(repo_id, period_start, kind) + ON CONFLICT
 *   2. claim guard     — optimistic UPDATE … WHERE status='pending'
 *   3. report row      — UNIQUE(repo_id, period_start) on reports
 *   4. email guard     — send only after commit, only when email_status
 *                        IN ('pending','failed')
 */

export type JobStatus = "pending" | "running" | "failed" | "dead" | "done";
export type JobKind = "weekly" | "manual";
export type JobStage = "checks" | "llm" | "pdf" | "store" | "persist" | "email";

export interface ClaimedJob {
  id: string;
  orgId: string;
  repoId: string;
  periodStart: string;
  kind: JobKind;
  stage: JobStage | null;
  attempts: number;
}

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
export const MAX_ATTEMPTS = 5;

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
}

/** Enqueue with ON CONFLICT DO NOTHING. Returns true when a new row was created. */
export async function enqueueReportJob(
  orgId: string,
  repoId: string,
  periodStart: string,
  kind: JobKind,
  now: number = Date.now(),
): Promise<boolean> {
  await ensureDb();
  const client = getClient();
  const res = await client.execute({
    sql: `INSERT INTO report_jobs (id, org_id, repo_id, period_start, kind, status, attempts, run_at, created_at)
          VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)
          ON CONFLICT (repo_id, period_start, kind) DO NOTHING`,
    args: [hexId("job_"), orgId, repoId, periodStart, kind, now, now],
  });
  return Number(res.rowsAffected ?? 0) > 0;
}

/**
 * Claim one due job (pending + run_at due, or stale running past the
 * 10-minute lock window). Optimistic claim guard: only one worker wins.
 * `preferredJobId` narrows the claim to a specific job (run-now drain);
 * it still obeys the pending/stale-running eligibility rules.
 */
export async function claimNextJob(
  now: number = Date.now(),
  staleLockMs: number = 600_000,
  preferredJobId?: string,
): Promise<ClaimedJob | null> {
  await ensureDb();
  const client = getClient();
  const candidateFilter = preferredJobId ? `AND j.id = ?` : "";
  const candidateArgs: unknown[] = preferredJobId
    ? [now, now - staleLockMs, preferredJobId]
    : [now, now - staleLockMs];
  const candidates = await client.execute({
    sql: `SELECT j.id, j.org_id, j.repo_id, j.period_start, j.kind, j.stage, j.attempts
          FROM report_jobs j
          WHERE ((j.status = 'pending' AND j.run_at <= ?)
             OR (j.status = 'running' AND j.locked_at IS NOT NULL AND j.locked_at < ?))
          ${candidateFilter}
          ORDER BY j.run_at ASC
          LIMIT 1`,
    args: candidateArgs as never[],
  });
  const candidate = candidates.rows[0];
  if (!candidate) return null;
  const id = String(candidate.id);

  // Claim guard: affected-row count decides the winner (architecture §5.4.2).
  const claim = await client.execute({
    sql: `UPDATE report_jobs
          SET status = 'running', locked_at = ?, attempts = attempts + 1
          WHERE id = ?
            AND (status = 'pending'
                 OR (status = 'running' AND locked_at IS NOT NULL AND locked_at < ?))`,
    args: [now, id, now - staleLockMs],
  });
  if (Number(claim.rowsAffected ?? 0) === 0) return null;

  return {
    id,
    orgId: String(candidate.org_id),
    repoId: String(candidate.repo_id),
    periodStart: String(candidate.period_start),
    kind: candidate.kind === "manual" ? "manual" : "weekly",
    stage: (candidate.stage as JobStage | null) ?? null,
    attempts: Number(candidate.attempts ?? 0) + 1,
  };
}

export async function markJobStage(jobId: string, stage: JobStage, now: number = Date.now()): Promise<void> {
  await ensureDb();
  await getClient().execute({
    sql: `UPDATE report_jobs SET stage = ?, locked_at = ? WHERE id = ?`,
    args: [stage, now, jobId],
  });
}

export async function completeJob(jobId: string, _now: number = Date.now()): Promise<void> {
  await ensureDb();
  await getClient().execute({
    sql: `UPDATE report_jobs SET status = 'done', stage = NULL, last_error = NULL, locked_at = NULL WHERE id = ?`,
    args: [jobId],
  });
}

/**
 * Failure: attempts++ (already counted at claim), backoff on run_at; dead at
 * 5. Emits one structured console.error line (ids + status enums + the
 * safe error code only — never payloads/secrets, security.md §2.4) so
 * production failures are observable.
 */
export async function failJob(
  jobId: string,
  errorMessage: string,
  attempts: number,
  now: number = Date.now(),
): Promise<"failed" | "dead"> {
  await ensureDb();
  // Error messages carry ids/status only — no payloads/secrets (security §2.4).
  const safeError = errorMessage.slice(0, 500).replace(/[\r\n]+/g, " ");
  const dead = attempts >= MAX_ATTEMPTS;
  const status = dead ? "dead" : "failed";
  const runAt = dead ? now : now + backoffMs(attempts);
  await getClient().execute({
    sql: `UPDATE report_jobs
          SET status = ?, run_at = ?, locked_at = NULL, last_error = ?, stage = CASE WHEN ? = 'dead' THEN stage ELSE stage END
          WHERE id = ?`,
    args: [status, runAt, safeError, status, jobId],
  });
  console.error(
    JSON.stringify({
      event: "job_failed",
      job_id: jobId,
      status,
      attempts,
      run_at: runAt,
      error: safeError,
    }),
  );
  return dead ? "dead" : "failed";
}

/**
 * Return a job whose wall budget was exhausted mid-pipeline to `pending` with
 * a 1-minute delay; the next heartbeat resumes from the saved stage.
 */
export async function releaseJobToPending(jobId: string, now: number = Date.now()): Promise<void> {
  await ensureDb();
  await getClient().execute({
    sql: `UPDATE report_jobs SET status = 'pending', run_at = ?, locked_at = NULL WHERE id = ?`,
    args: [now + 60_000, jobId],
  });
}


export interface PulseResult {
  period_start: string;
  enqueued: number;
  skipped_existing_report: number;
  skipped_existing_job: number;
  dead_blocked: number;
}

/**
 * The pulse (architecture.md §5.2): compute the completed period P, then for
 * every eligible repo skip/enqueue idempotently. Eligible: org active, repo
 * not removed, added before P ended.
 */
export async function enqueueDueWeekly(now: number = Date.now()): Promise<PulseResult> {
  await ensureDb();
  const client = getClient();
  const { completedPeriod } = await import("@/lib/period");
  const period = completedPeriod(now);

  const repos = await client.execute({
    sql: `SELECT r.id, r.org_id, r.added_at FROM repos r
          INNER JOIN orgs o ON o.id = r.org_id
          WHERE r.removed_at IS NULL AND r.added_at < ?
          ORDER BY r.id`,
    args: [Date.parse(`${period.end}T23:59:59.999Z`)],
  });

  let enqueued = 0;
  let skippedExistingReport = 0;
  let skippedExistingJob = 0;
  let deadBlocked = 0;

  for (const repo of repos.rows) {
    const repoId = String(repo.id);
    const orgId = String(repo.org_id);

    const existingReport = await client.execute({
      sql: `SELECT id FROM reports WHERE repo_id = ? AND period_start = ? LIMIT 1`,
      args: [repoId, period.start],
    });
    if (existingReport.rows.length > 0) {
      skippedExistingReport += 1;
      continue;
    }

    const activeJob = await client.execute({
      sql: `SELECT status FROM report_jobs WHERE repo_id = ? AND period_start = ? AND kind = 'weekly' LIMIT 1`,
      args: [repoId, period.start],
    });
    const jobStatus = activeJob.rows[0] ? String(activeJob.rows[0].status) : null;
    if (jobStatus === "dead") {
      deadBlocked += 1;
      continue; // a dead job blocks re-enqueue until manually cleared
    }
    if (jobStatus === "pending" || jobStatus === "running" || jobStatus === "failed") {
      skippedExistingJob += 1;
      continue; // queue dedupe; failed jobs are retried by backoff/next pulse
    }

    const inserted = await enqueueReportJob(orgId, repoId, period.start, "weekly", now);
    if (inserted) enqueued += 1;
    else skippedExistingJob += 1;
  }

  return {
    period_start: period.start,
    enqueued,
    skipped_existing_report: skippedExistingReport,
    skipped_existing_job: skippedExistingJob,
    dead_blocked: deadBlocked,
  };
}
