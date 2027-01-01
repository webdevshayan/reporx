import "server-only";
import { ensureDb, getClient, getDb } from "@/db";
import { and, desc, eq, lt } from "drizzle-orm";
import { reports } from "@/db/schema";
import { RestGitHubClient } from "@/server/github/client";
import { runChecks, type ChecksOutput as RunnerChecksOutput } from "@/server/checks/runner";
import type { CheckContext, FileFetcher, TarballData, TreeEntry } from "@/server/checks/types";
import { buildLlmPayload, type LlmPayload } from "@/server/llm/payload";
import { OpenRouterClient, type LlmClient } from "@/server/llm/client";
import { buildFallbackSummary, type LlmSummary } from "@/server/llm/summary";
import { renderReportPdf } from "@/server/pdf/render";
import { newPdfToken, putReportPdf } from "@/server/pdf/store";
import { buildReportData } from "@/lib/report-data";
import { completedPeriod, periodFromWeekStart, periodLabel } from "@/lib/period";
import { hexId } from "@/lib/ids";
import { CAPS } from "@/server/checks/caps";
import {
  claimNextJob,
  completeJob,
  enqueueReportJob,
  failJob,
  markJobStage,
  releaseJobToPending,
} from "./queue";
import { getEmailSender, type EmailSender } from "@/server/email";
import { requireEnv } from "@/lib/env";
import { PLAN_LIMITS } from "@/server/stripe/adapter";
import { decryptSecret } from "@/server/auth/crypto";
import { z } from "zod";

/**
 * Pipeline orchestrator (docs/architecture.md §4): stages checkpointed on the
 * job row; each stage writes `stage` when complete. Wall budget 45 s; a
 * breach returns the job to `pending` +1 min and the next heartbeat resumes.
 * The report row is written ONCE, atomically (UNIQUE(repo_id, period_start)
 * ON CONFLICT DO NOTHING); email sends only after commit with the
 * email_status guard.
 */

export interface PipelineDeps {
  /**
   * Test seam: override token resolution entirely. Production never passes
   * this — the job-scoped resolution below is the real path.
   */
  githubToken?: () => Promise<string>;
  /** Drain a specific job id instead of the head of the queue (run-now). */
  claimJobId?: string;
  llm?: LlmClient;
  sender?: EmailSender;
  fetchImpl?: typeof fetch;
  now?: number;
}

/**
 * Job-scoped GitHub token resolution (docs/security.md §3.1, architecture.md
 * "session user token preferred, operator GH_TOKEN fallback"):
 *  1. the org owner's latest unexpired session row → decrypt the stored PAT
 *     (AES-256-GCM, same key derivation as sign-in);
 *  2. fall back to the operator GH_TOKEN only when that yields nothing;
 *  3. empty result → the caller fails the job with `github_auth_missing`.
 * Exported for the security attack-matrix tests (tampered-ciphertext path).
 */
export async function resolveJobGithubToken(ownerAccountId: number): Promise<string> {
  await ensureDb();
  const rows = await getClient().execute({
    sql: `SELECT gh_token_encrypted FROM sessions
          WHERE account_id = ? AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1`,
    args: [ownerAccountId, Date.now()],
  });
  const encrypted = rows.rows[0]?.gh_token_encrypted;
  if (encrypted) {
    try {
      const token = decryptSecret(String(encrypted));
      if (token.length > 0) return token;
    } catch {
      // Corrupt/undecryptable (e.g. rotated SESSION_SECRET) → fall through;
      // ids-only log line, never the token material (security.md §2.4).
      console.error(
        JSON.stringify({ event: "github_token_decrypt_failed", owner_account_id: ownerAccountId }),
      );
    }
  }
  return process.env.GH_TOKEN ?? "";
}

/** Failure taxonomy codes (stable — the dashboard maps them to fixed copy). */
export type JobFailureCode =
  | "github_auth_missing"
  | "github_auth_failed"
  | "repo_not_accessible"
  | "plan_gate_over_limit"
  | "pipeline_error"
  | "injected_failure";

export interface PipelineResult {
  jobId: string;
  status: "done" | "failed" | "released" | "skipped";
  reportId?: string;
  stage?: string;
  durationMs: number;
}

/** Stage cache — best-effort resume support in serverless /tmp. */
interface StageCache {
  checks?: unknown;
  summary?: unknown;
  pdfBase64?: string;
  pdfToken?: string;
}

function stageCachePath(jobId: string): string {
  return `/tmp/reporx-stages/${jobId}.json`;
}

async function loadStageCache(jobId: string): Promise<StageCache> {
  try {
    const fs = await import("node:fs");
    return JSON.parse(fs.readFileSync(stageCachePath(jobId), "utf8")) as StageCache;
  } catch {
    return {};
  }
}

async function saveStageCache(jobId: string, cache: StageCache): Promise<void> {
  try {
    const fs = await import("node:fs");
    fs.mkdirSync("/tmp/reporx-stages", { recursive: true });
    fs.writeFileSync(stageCachePath(jobId), JSON.stringify(cache));
  } catch {
    // cache is best-effort; pipeline correctness never depends on it
  }
}

const ghUserSchema = z.object({
  email: z.string().nullable(),
  login: z.string(),
});

/** Owner's report-recipient address at send time (security.md §5, data-model §4). */
async function fetchOwnerEmail(token: string, accountId: number, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(`https://api.github.com/users/${accountId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "reporx-pipeline",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const user = ghUserSchema.parse(await res.json());
    return user.email;
  } catch {
    return null;
  }
}

async function defaultLlmClient(): Promise<LlmClient | null> {
  try {
    return new OpenRouterClient({
      baseUrl: requireEnv("LLM_BASE_URL"),
      apiKey: requireEnv("LLM_API_KEY"),
      model: requireEnv("LLM_MODEL"),
    });
  } catch {
    return null; // LLM absent → deterministic fallback summary path
  }
}

/** One drain invocation = one job (architecture.md §7). */
export async function runPipelineJob(deps: PipelineDeps = {}): Promise<PipelineResult> {
  const startedAt = deps.now ?? Date.now();
  const job = await claimNextJob(startedAt, 600_000, deps.claimJobId);
  if (!job) {
    return { jobId: "", status: "skipped", durationMs: 0 };
  }

  const finish = async (result: Omit<PipelineResult, "jobId" | "durationMs">): Promise<PipelineResult> => {
    // Reset lock on completion so staleness logic never re-claims a finished job.
    return { ...result, jobId: job.id, durationMs: Date.now() - startedAt };
  };

  const wallExceeded = () => Date.now() - startedAt > CAPS.drainWallBudgetMs;

  await ensureDb();
  const client = getClient();

  try {
    // Load job context (org + repo). Missing repo → orphan job, complete it.
    const contextRows = await client.execute({
      sql: `SELECT r.gh_owner, r.gh_name, r.default_branch, r.is_private, o.id AS org_id, o.name AS org_name, o.plan, o.owner_account_id
            FROM report_jobs j
            INNER JOIN repos r ON r.id = j.repo_id
            INNER JOIN orgs o ON o.id = j.org_id
            WHERE j.id = ?`,
      args: [job.id],
    });
    const ctx = contextRows.rows[0];
    if (!ctx) {
      await completeJob(job.id, Date.now());
      return finish({ status: "skipped", stage: job.stage ?? undefined });
    }

    const ghOwner = String(ctx.gh_owner);
    const ghName = String(ctx.gh_name);
    const orgId = String(ctx.org_id);
    const orgName = String(ctx.org_name);
    const orgPlan = ctx.plan === "org" ? "org" : "free";
    const ownerAccountId = Number(ctx.owner_account_id);
    // Real production path: org owner's stored (encrypted) session PAT first,
    // operator GH_TOKEN fallback. `deps.githubToken` is a test-only override.
    const token = deps.githubToken
      ? await deps.githubToken()
      : await resolveJobGithubToken(ownerAccountId);
    const github = new RestGitHubClient(token, deps.fetchImpl ?? fetch);
    const now = deps.now ?? Date.now();

    if (token.length === 0) {
      // No usable credential anywhere — stable taxonomy code, fixed UI copy.
      await failJob(job.id, "github_auth_missing", job.attempts, Date.now());
      return finish({ status: "failed", stage: "checks" });
    }

    // Plan gate re-check in the runner (security.md §6.8, defense in depth):
    // a forged job row for an over-plan org is skipped, never run.
    const planRows = await client.execute({
      sql: `SELECT
              (SELECT plan FROM subscriptions WHERE org_id = ? LIMIT 1) AS plan,
              (SELECT count(*) FROM repos WHERE org_id = ? AND removed_at IS NULL) AS repo_count`,
      args: [orgId, orgId],
    });
    const effectivePlan = (planRows.rows[0]?.plan as string | undefined) ?? "free";
    const repoCount = Number(planRows.rows[0]?.repo_count ?? 0);
    if (repoCount > PLAN_LIMITS[effectivePlan === "org" ? "org" : "free"]) {
      await client.execute({
        sql: `UPDATE report_jobs SET status = 'dead', last_error = 'plan_gate_over_limit', locked_at = NULL WHERE id = ?`,
        args: [job.id],
      });
      return finish({ status: "skipped", stage: "checks" });
    }

    // Period from the job row: weekly jobs target completed periods, manual
    // jobs target the in-progress week. period_start is always a Monday.
    const period = periodFromWeekStart(Date.parse(`${job.periodStart}T00:00:00.000Z`));

    const cache = await loadStageCache(job.id);
    const llm = deps.llm ?? (await defaultLlmClient()) ?? undefined;
    const sender = deps.sender ?? getEmailSender();

    // ── Stage 1–4: checks ────────────────────────────────────────────────
    let checksOutput: RunnerChecksOutput;
    if (job.stage && cache.checks) {
      checksOutput = cache.checks as RunnerChecksOutput;
    } else {
      const meta = await github.repoMeta(ghOwner, ghName);
      if (!meta.exists) {
        // 401/403 = credential failure (distinct taxonomy from a missing repo).
        const failureCode: JobFailureCode =
          meta.authStatus === "unauthorized" || meta.authStatus === "forbidden"
            ? "github_auth_failed"
            : "repo_not_accessible";
        await failJob(job.id, failureCode, job.attempts, Date.now());
        return finish({ status: "failed", stage: "checks" });
      }
      // Refresh default branch + visibility per run (docs/api.md addRepo note).
      await client.execute({
        sql: `UPDATE repos SET default_branch = ?, is_private = ? WHERE id = ?`,
        args: [meta.defaultBranch, meta.isPrivate ? 1 : 0, job.repoId],
      });
      const trees: TreeEntry[] = await github.trees(ghOwner, ghName, meta.defaultBranch);
      const tarball: TarballData | null = await github.tarball(ghOwner, ghName, meta.defaultBranch);

      // Simple file fetcher against the archive (≤50 fetches/run) — the
      // tarball already carries root files; fetches are the fallback path.
      const fetchesUsed = { count: 0 };
      const files: FileFetcher = {
        async fetch(path: string): Promise<string | null> {
          if (fetchesUsed.count >= CAPS.apiFileFetches) return null;
          if (tarball) {
            const inTar = tarball.files.find((f) => f.path === path || f.path.endsWith(`/${path}`));
            if (inTar) return inTar.text;
          }
          fetchesUsed.count += 1;
          return null; // contents API fetch is a follow-up; tarball covers v0.x
        },
        fetchCount(): number {
          return fetchesUsed.count;
        },
      };

      const checkCtx: CheckContext = {
        repo: {
          ghOwner,
          ghName,
          defaultBranch: meta.defaultBranch,
          isPrivate: meta.isPrivate,
        },
        github,
        trees,
        tarball,
        files,
        now,
        registry: null, // registry metadata is a live refinement (follow-up)
      };
      checksOutput = await runChecks(checkCtx);
      cache.checks = checksOutput;
      await saveStageCache(job.id, cache);
      await markJobStage(job.id, "checks", Date.now());
    }

    if (wallExceeded()) {
      await releaseJobToPending(job.id, Date.now());
      return finish({ status: "released", stage: "checks" });
    }

    // ── Stage 5: LLM summary (never a hard dependency, §4.3) ─────────────
    let summary: LlmSummary;
    if (job.stage && cache.summary) {
      summary = cache.summary as LlmSummary;
    } else {
      const payload: LlmPayload = buildLlmPayload(
        checksOutput.checks,
        { name: `${ghOwner}/${ghName}`, isPrivate: Number(ctx.is_private) === 1 },
        { start: period.start, end: period.end },
      );
      const fromLlm = llm ? await llm.summarize(payload) : null;
      summary = fromLlm ?? buildFallbackSummary(checksOutput.checks, checksOutput.health_score);
      cache.summary = summary;
      await saveStageCache(job.id, cache);
      await markJobStage(job.id, "llm", Date.now());
    }

    if (wallExceeded()) {
      await releaseJobToPending(job.id, Date.now());
      return finish({ status: "released", stage: "llm" });
    }

    // ── Stage 6–7: PDF render + blob store (skip honestly without creds) ─
    // Report id is generated before rendering so the Blob pathname
    // reports/{reportId}/{token}.pdf is stable across resumes. Sub-step
    // failures are logged per phase (fixer round 3) — pdf_status='failed'
    // is honest, and the CAUSE is visible in production logs.
    const generatedReportId = hexId("rpt_");
    let pdfBase64: string | null = null;
    let pdfUrl: string | null = null;
    let pdfToken: string | null = null;
    let pdfStatus: "pending" | "stored" | "skipped" | "failed" = "pending";

    const logPdfPhase = (phase: "trend" | "render" | "upload", error: unknown): void => {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error(
        JSON.stringify({
          event: "pdf_stage_failed",
          job_id: job.id,
          report_id: generatedReportId,
          phase,
          message: message.slice(0, 500).replace(/[\r\n]+/g, " "),
        }),
      );
    };

    if (job.stage && cache.pdfBase64 !== undefined) {
      pdfBase64 = cache.pdfBase64 || null;
      pdfToken = cache.pdfToken ?? null;
      pdfStatus = pdfBase64 ? "stored" : "skipped";
    } else {
      // Phase 1: trend (empty for a first report — MUST NOT throw).
      let trend: Array<{ periodStart: string; score: number }> = [];
      try {
        const db = getDb();
        const trendRows = await db
          .select({ periodStart: reports.periodStart, score: reports.healthScore })
          .from(reports)
          .where(and(eq(reports.repoId, job.repoId), lt(reports.periodStart, period.start)))
          .orderBy(desc(reports.createdAt))
          .limit(8);
        trend = trendRows.reverse().map((r) => ({ periodStart: r.periodStart, score: r.score }));
      } catch (error) {
        logPdfPhase("trend", error); // render proceeds with an empty trend
      }

      // Phase 2: render (≤10 s budget, CPU-only, built-in fonts).
      let buffer: Buffer | null = null;
      try {
        const data = buildReportData(
          {
            reportId: generatedReportId,
            checksJson: JSON.stringify(checksOutput),
            summaryMd: summary.summary_md,
            topIssuesJson: JSON.stringify(summary.top_issues),
            topWinsJson: JSON.stringify(summary.top_wins),
            healthScore: checksOutput.health_score,
            periodStart: period.start,
            periodEnd: period.end,
            createdAt: now,
            repoOwner: ghOwner,
            repoName: ghName,
            repoIsPrivate: Number(ctx.is_private) === 1,
            orgName,
            orgPlan,
            pdfUrl: null,
            pdfStatus: "pending",
            emailStatus: "pending",
          },
          trend,
        );
        if (data === "corrupt") throw new Error("report_data_corrupt");
        buffer = await renderReportPdf(data);
      } catch (error) {
        // Render failure keeps the report valuable: checks/summary still
        // persist below with pdf_status='failed' (the coordinator-observed
        // contract); the cause is now visible in the logs.
        logPdfPhase("render", error);
        pdfStatus = "failed";
        pdfBase64 = null;
        pdfToken = null;
      }

      // Phase 3: upload (OIDC+store id for platform-connected stores).
      if (buffer === null) {
        // Render failed — skip upload; the report persists with pdf_status failed.
      } else {
        try {
          pdfBase64 = buffer.toString("base64");
          pdfToken = newPdfToken();
          const stored = await putReportPdf(generatedReportId, buffer, pdfToken);
          if (stored) {
            pdfUrl = stored.url;
            pdfStatus = "stored";
          } else {
            pdfStatus = "skipped";
          }
          cache.pdfBase64 = pdfBase64;
          cache.pdfToken = pdfToken;
          await saveStageCache(job.id, cache);
          await markJobStage(job.id, "pdf", Date.now());
        } catch (error) {
          logPdfPhase("upload", error);
          pdfStatus = "failed";
          pdfBase64 = null;
          pdfToken = null;
        }
      }
    }

    if (wallExceeded()) {
      await releaseJobToPending(job.id, Date.now());
      return finish({ status: "released", stage: "pdf" });
    }

    // ── Stage 8: persist — once, atomically (idempotency keystone) ────────
    let finalReportId = generatedReportId;
    let emailPending = true; // email only when a row ends up pending/failed

    const existingRow = await client.execute({
      sql: `SELECT id, email_status, pdf_status, pdf_url FROM reports WHERE repo_id = ? AND period_start = ? LIMIT 1`,
      args: [job.repoId, period.start],
    });
    const existing = existingRow.rows[0];

    if (existing) {
      // Crash-resume (or a concurrent winner): the row already exists. Its
      // id wins; email proceeds only under the email_status guard.
      finalReportId = String(existing.id);
      // PDF repair (fixer round 3): when the stored row's PDF failed or is
      // missing and THIS run produced a stored one, upgrade the row instead
      // of discarding the fresh upload — Run now becomes a real repair path.
      const rowPdfStatus = String(existing.pdf_status);
      const rowPdfUrl = existing.pdf_url === null ? null : String(existing.pdf_url);
      if (pdfStatus === "stored" && pdfUrl !== null && (rowPdfUrl === null || rowPdfStatus === "failed")) {
        await client.execute({
          sql: `UPDATE reports SET pdf_url = ?, pdf_token = ?, pdf_status = 'stored' WHERE id = ?`,
          args: [pdfUrl, pdfToken, finalReportId],
        });
        console.log(
          JSON.stringify({
            event: "pdf_repaired",
            report_id: finalReportId,
            previous_status: rowPdfStatus,
          }),
        );
      }
      const rowEmailStatus = String(existing.email_status);
      if (rowEmailStatus === "pending" || rowEmailStatus === "failed") {
        emailPending = true;
      } else {
        emailPending = false;
      }
    } else {
      const insert = await client.execute({
        sql: `INSERT INTO reports
              (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json,
               health_score, pdf_url, pdf_token, pdf_status, email_status, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
              ON CONFLICT (repo_id, period_start) DO NOTHING`,
        args: [
          finalReportId,
          job.repoId,
          period.start,
          period.end,
          JSON.stringify(checksOutput),
          summary.summary_md,
          JSON.stringify(summary.top_issues),
          JSON.stringify(summary.top_wins),
          checksOutput.health_score,
          pdfUrl,
          pdfToken,
          pdfStatus,
          now,
        ],
      });
      if (Number(insert.rowsAffected ?? 0) === 0) {
        // Concurrent worker committed between our check and insert.
        const winnerRows = await client.execute({
          sql: `SELECT id FROM reports WHERE repo_id = ? AND period_start = ? LIMIT 1`,
          args: [job.repoId, period.start],
        });
        finalReportId = winnerRows.rows[0] ? String(winnerRows.rows[0].id) : finalReportId;
        emailPending = false;
      }
    }
    await markJobStage(job.id, "persist", Date.now());

    // ── Stage 9: email — only after commit, with the email_status guard ──
    // Contract (docs/api.md §5): DryRunSender active (RESEND_API_KEY unset)
    // ALWAYS records email_status='dry-run' with one structured log line —
    // even when the owner has no public email (a non-routable placeholder
    // recipient keeps the log PII-free). 'skipped' is reserved for the live
    // sender with no configured recipient.
    let emailStatus: "pending" | "sent" | "dry-run" | "failed" | "skipped" = "pending";
    if (emailPending) {
      await markJobStage(job.id, "email", Date.now());
      try {
        const realTo = await fetchOwnerEmail(token, ownerAccountId, deps.fetchImpl ?? fetch);
        const dryRun = sender.name === "dry-run";
        const to = realTo ?? (dryRun ? "reports@reporx.invalid" : null);
        if (!to) {
          emailStatus = "skipped";
        } else {
          const senderResult = await sender.send({
            to,
            repoName: `${ghOwner}/${ghName}`,
            periodLabel: periodLabel(period),
            healthScore: checksOutput.health_score,
            topIssues: summary.top_issues.map((i) => ({ title: i.title })),
            pdfAttachment: pdfBase64
              ? { name: `reporx-${period.start}.pdf`, base64: pdfBase64 }
              : null,
            reportUrl: `/dashboard/reports/${finalReportId}`,
          });
          emailStatus =
            senderResult.status === "sent" ? "sent" : senderResult.status === "dry-run" ? "dry-run" : "failed";
        }
      } catch {
        emailStatus = "failed";
      }
      await client.execute({
        sql: `UPDATE reports SET email_status = ? WHERE id = ?`,
        args: [emailStatus, finalReportId],
      });
    } else {
      const currentRows = await client.execute({
        sql: `SELECT email_status FROM reports WHERE id = ? LIMIT 1`,
        args: [finalReportId],
      });
      const current = currentRows.rows[0] ? String(currentRows.rows[0].email_status) : "pending";
      emailStatus = current as typeof emailStatus;
    }

    await completeJob(job.id, Date.now());
    return finish({ status: "done", reportId: finalReportId, stage: "email" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "pipeline_error";
    const outcome = await failJob(job.id, message, job.attempts, Date.now());
    return finish({ status: outcome === "dead" ? "failed" : "failed", stage: job.stage ?? "checks" });
  }
}

/** Convenience used by runReportNow (manual jobs target the in-progress period). */
export async function enqueueManualJob(orgId: string, repoId: string, now: number = Date.now()): Promise<boolean> {
  const { inProgressPeriod } = await import("@/lib/period");
  return enqueueReportJob(orgId, repoId, inProgressPeriod(now).start, "manual", now);
}

// Re-export for route handlers.
export { completedPeriod };
