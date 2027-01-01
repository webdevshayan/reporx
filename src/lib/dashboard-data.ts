import "server-only";
import { desc, eq, inArray, sql } from "drizzle-orm";
import { ensureDb, getDb, getClient } from "@/db";
import { orgs, reports, repos, subscriptions } from "@/db/schema";
import { PLAN_LIMITS } from "@/server/stripe/adapter";

/**
 * Dashboard loaders (docs/api.md §2 /dashboard): RSC bodies call these;
 * components never import the DB layer directly. All queries scope on the
 * session's account id (owner-only membership, security.md §6.1).
 */

export interface DashboardRepo {
  id: string;
  ghOwner: string;
  ghName: string;
  defaultBranch: string;
  isPrivate: boolean;
  removed: boolean;
  latestReport: {
    id: string;
    periodStart: string;
    periodEnd: string;
    healthScore: number;
    pdfStatus: "pending" | "stored" | "skipped" | "failed";
    emailStatus: string;
    createdAt: number;
  } | null;
  reportCount: number;
  /** A report job is pending/running for this repo — drive polling refresh. */
  activeJob: boolean;
}

export interface DashboardOrg {
  id: string;
  name: string;
  plan: "free" | "org";
  repoLimit: number;
  repos: DashboardRepo[];
  deadJobs: number;
  /** Stable failure code of the latest dead job (UI maps to fixed copy). */
  deadJobError: string | null;
}

export interface DashboardData {
  accountId: number;
  login: string;
  orgs: DashboardOrg[];
}

/** Dead-letter jobs surfaced on the org card (architecture.md §4.3). */
export async function countDeadJobsForOrg(orgId: string): Promise<number> {
  const client = getClient();
  const rows = await client.execute({
    sql: `SELECT count(*) AS c FROM report_jobs WHERE org_id = ? AND status = 'dead'`,
    args: [orgId],
  });
  return Number(rows.rows[0]?.c ?? 0);
}

/** Stable failure code of the latest dead job — the UI maps it to fixed copy. */
export async function latestDeadJobError(orgId: string): Promise<string | null> {
  const client = getClient();
  const rows = await client.execute({
    sql: `SELECT last_error FROM report_jobs
          WHERE org_id = ? AND status = 'dead' AND last_error IS NOT NULL
          ORDER BY run_at DESC LIMIT 1`,
    args: [orgId],
  });
  const code = rows.rows[0]?.last_error;
  return code ? String(code) : null;
}

/** Fixed UI copy for the stable failure taxonomy (fixer round). */
export const FAILURE_COPY: Record<string, string> = {
  github_auth_missing:
    "No GitHub token is available for this workspace — sign in again to register one.",
  github_auth_failed:
    "GitHub rejected the stored token — sign in again to refresh it, then run the report.",
  repo_not_accessible:
    "The repository is not accessible with the stored token (missing, renamed, or private).",
  plan_gate_over_limit:
    "This workspace exceeds its plan's repository limit — upgrade or remove a repo.",
  pipeline_error: "The report pipeline hit an unexpected error — it will retry automatically.",
};

export async function loadDashboardData(viewer: { accountId: number; login: string }): Promise<DashboardData> {
  await ensureDb();
  const db = getDb();

  const orgRows = await db
    .select({
      id: orgs.id,
      name: orgs.name,
      plan: orgs.plan,
    })
    .from(orgs)
    .where(eq(orgs.ownerAccountId, viewer.accountId))
    .orderBy(orgs.createdAt);

  // ── Batched reads (perf review fix): the previous implementation issued
  // 2 queries per org + 3 queries per repo; with an Org plan (25 repos) that
  // was 77 round-trips against a remote Turso. Everything below is a flat
  // 6 queries regardless of repo count.
  const orgIds = orgRows.map((o) => o.id);
  const result: DashboardOrg[] = [];

  if (orgIds.length > 0) {
    const orgPlaceholders = orgIds.map(() => "?").join(", ");
    const orgIdArgs = orgIds as never[];

    const repoRows = await db
      .select({
        id: repos.id,
        orgId: repos.orgId,
        ghOwner: repos.ghOwner,
        ghName: repos.ghName,
        defaultBranch: repos.defaultBranch,
        isPrivate: repos.isPrivate,
        removedAt: repos.removedAt,
        addedAt: repos.addedAt,
      })
      .from(repos)
      .where(inArray(repos.orgId, orgIds))
      .orderBy(repos.addedAt);
    const repoIds = repoRows.map((r) => r.id);
    const repoPlaceholders = repoIds.map(() => "?").join(", ");
    const repoIdArgs = repoIds as never[];

    // Latest report row per repo: one ordered scan, first hit wins in JS.
    const latestByRepo = new Map<string, { id: string; periodStart: string; periodEnd: string; healthScore: number; pdfStatus: "pending" | "stored" | "skipped" | "failed"; emailStatus: string; createdAt: number }>();
    const countByRepo = new Map<string, number>();
    if (repoIds.length > 0) {
      const allReports = await db
        .select({
          id: reports.id,
          repoId: reports.repoId,
          periodStart: reports.periodStart,
          periodEnd: reports.periodEnd,
          healthScore: reports.healthScore,
          pdfStatus: reports.pdfStatus,
          emailStatus: reports.emailStatus,
          createdAt: reports.createdAt,
        })
        .from(reports)
        .where(inArray(reports.repoId, repoIds))
        .orderBy(desc(reports.createdAt));
      for (const row of allReports) {
        if (!latestByRepo.has(row.repoId)) {
          latestByRepo.set(row.repoId, {
            id: row.id,
            periodStart: row.periodStart,
            periodEnd: row.periodEnd,
            healthScore: row.healthScore,
            pdfStatus: row.pdfStatus,
            emailStatus: row.emailStatus,
            createdAt: row.createdAt,
          });
        }
        countByRepo.set(row.repoId, (countByRepo.get(row.repoId) ?? 0) + 1);
      }

      // Latest job status per repo drives the polling-refresh UX (fixer round).
      // SQLite bare-column + MAX(): non-aggregated columns come from the
      // max(created_at) row, giving the newest job's status per repo.
      const jobRows = await getClient().execute({
        sql: `SELECT repo_id, status, MAX(created_at) AS m FROM report_jobs
              WHERE repo_id IN (${repoPlaceholders}) GROUP BY repo_id`,
        args: repoIdArgs,
      });
      const statusByRepo = new Map<string, string>();
      for (const row of jobRows.rows) {
        statusByRepo.set(String(row.repo_id), String(row.status));
      }

      // Dead-letter jobs + latest stable failure code per org (one query each).
      const deadRows = await getClient().execute({
        sql: `SELECT org_id, count(*) AS c FROM report_jobs
              WHERE org_id IN (${orgPlaceholders}) AND status = 'dead' GROUP BY org_id`,
        args: orgIdArgs,
      });
      const deadByOrg = new Map<string, number>();
      for (const row of deadRows.rows) {
        deadByOrg.set(String(row.org_id), Number(row.c ?? 0));
      }
      const deadErrRows = await getClient().execute({
        sql: `SELECT org_id, last_error, MAX(run_at) AS m FROM report_jobs
              WHERE org_id IN (${orgPlaceholders}) AND status = 'dead' AND last_error IS NOT NULL
              GROUP BY org_id`,
        args: orgIdArgs,
      });
      const deadErrByOrg = new Map<string, string>();
      for (const row of deadErrRows.rows) {
        deadErrByOrg.set(String(row.org_id), String(row.last_error));
      }

      for (const orgRow of orgRows) {
        const orgRepos = repoRows.filter((r) => r.orgId === orgRow.id);
        const dashRepos: DashboardRepo[] = orgRepos.map((repo) => {
          const latest = latestByRepo.get(repo.id) ?? null;
          const jobStatus = statusByRepo.get(repo.id) ?? null;
          return {
            id: repo.id,
            ghOwner: repo.ghOwner,
            ghName: repo.ghName,
            defaultBranch: repo.defaultBranch,
            isPrivate: repo.isPrivate === 1,
            removed: repo.removedAt !== null,
            latestReport: latest,
            reportCount: countByRepo.get(repo.id) ?? 0,
            activeJob: jobStatus === "pending" || jobStatus === "running",
          };
        });
        result.push({
          id: orgRow.id,
          name: orgRow.name,
          plan: orgRow.plan,
          repoLimit: PLAN_LIMITS[orgRow.plan],
          repos: dashRepos,
          deadJobs: deadByOrg.get(orgRow.id) ?? 0,
          deadJobError: deadErrByOrg.get(orgRow.id) ?? null,
        });
      }
    } else {
      // Orgs with no repos at all.
      for (const orgRow of orgRows) {
        result.push({
          id: orgRow.id,
          name: orgRow.name,
          plan: orgRow.plan,
          repoLimit: PLAN_LIMITS[orgRow.plan],
          repos: [],
          deadJobs: 0,
          deadJobError: null,
        });
      }
    }
  }

  return { accountId: viewer.accountId, login: viewer.login, orgs: result };
}

/** Billing page loader: plan status + usage (docs/api.md §2 /dashboard/billing). */
export async function loadBillingData(viewer: { accountId: number }): Promise<
  Array<{ orgId: string; name: string; plan: "free" | "org"; status: string; periodEnd: number | null; provider: string; reposUsed: number; repoLimit: number }>
> {
  await ensureDb();
  const db = getDb();
  const rows = await db
    .select({
      orgId: orgs.id,
      name: orgs.name,
      plan: orgs.plan,
      subPlan: subscriptions.plan,
      status: subscriptions.status,
      periodEnd: subscriptions.periodEnd,
      provider: subscriptions.provider,
    })
    .from(orgs)
    .leftJoin(subscriptions, eq(subscriptions.orgId, orgs.id))
    .where(eq(orgs.ownerAccountId, viewer.accountId))
    .orderBy(orgs.createdAt);

  const result = [];
  for (const row of rows) {
    const countRows = await db
      .select({ count: sql<number>`count(*)` })
      .from(repos)
      .where(sql`org_id = ${row.orgId} AND removed_at IS NULL`);
    const used = Number(countRows[0]?.count ?? 0);
    result.push({
      orgId: row.orgId,
      name: row.name,
      plan: row.plan,
      status: row.status ?? "none",
      periodEnd: row.periodEnd ?? null,
      provider: row.provider ?? "none",
      reposUsed: used,
      repoLimit: PLAN_LIMITS[row.plan],
    });
  }
  return result;
}
