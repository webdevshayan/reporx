import "server-only";
import { desc, eq, sql } from "drizzle-orm";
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
}

export interface DashboardOrg {
  id: string;
  name: string;
  plan: "free" | "org";
  repoLimit: number;
  repos: DashboardRepo[];
  deadJobs: number;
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

  const result: DashboardOrg[] = [];
  for (const orgRow of orgRows) {
    const orgId = orgRow.id;
    const repoRows = await db
      .select({
        id: repos.id,
        ghOwner: repos.ghOwner,
        ghName: repos.ghName,
        defaultBranch: repos.defaultBranch,
        isPrivate: repos.isPrivate,
        removedAt: repos.removedAt,
      })
      .from(repos)
      .where(eq(repos.orgId, orgId))
      .orderBy(repos.addedAt);

    const dashRepos: DashboardRepo[] = [];
    for (const repo of repoRows) {
      const latestRows = await db
        .select({
          id: reports.id,
          periodStart: reports.periodStart,
          periodEnd: reports.periodEnd,
          healthScore: reports.healthScore,
          pdfStatus: reports.pdfStatus,
          emailStatus: reports.emailStatus,
          createdAt: reports.createdAt,
        })
        .from(reports)
        .where(eq(reports.repoId, repo.id))
        .orderBy(desc(reports.createdAt))
        .limit(1);
      const countRows = await db
        .select({ count: sql<number>`count(*)` })
        .from(reports)
        .where(eq(reports.repoId, repo.id));
      const latest = latestRows[0];
      dashRepos.push({
        id: repo.id,
        ghOwner: repo.ghOwner,
        ghName: repo.ghName,
        defaultBranch: repo.defaultBranch,
        isPrivate: repo.isPrivate === 1,
        removed: repo.removedAt !== null,
        latestReport: latest
          ? {
              id: latest.id,
              periodStart: latest.periodStart,
              periodEnd: latest.periodEnd,
              healthScore: latest.healthScore,
              pdfStatus: latest.pdfStatus,
              emailStatus: latest.emailStatus,
              createdAt: latest.createdAt,
            }
          : null,
        reportCount: Number(countRows[0]?.count ?? 0),
      });
    }

    result.push({
      id: orgId,
      name: orgRow.name,
      plan: orgRow.plan,
      repoLimit: PLAN_LIMITS[orgRow.plan],
      repos: dashRepos,
      deadJobs: await countDeadJobsForOrg(orgId),
    });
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
