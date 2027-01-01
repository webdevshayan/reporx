import "server-only";
import { z } from "zod";
import { eq, and, desc, lt } from "drizzle-orm";
import { ensureDb, getDb } from "@/db";
import { orgs, reports, repos } from "@/db/schema";
import { CHECK_LABELS } from "@/lib/scoring";
import { parseMarkdown, type MarkdownNode } from "@/lib/markdown";
import type { CheckId, CheckStatus, Severity } from "@/server/checks/types";

/**
 * ONE source of truth for the dashboard report page, the PDF, and the email
 * text (docs/pdf.md §1). The loader performs the org-membership check
 * itself; callers cannot bypass it. NotFound is returned for BOTH "does not
 * exist" and "exists but not yours" — no existence oracle (security.md §6.1).
 */

export const checksOutputSchema = z.object({
  checks: z.array(
    z.object({
      check_id: z.string(),
      status: z.enum(["pass", "warn", "fail", "error", "skipped"]),
      score: z.number(),
      metrics: z.record(z.string(), z.union([z.number(), z.boolean(), z.string(), z.null(), z.record(z.string(), z.number())])),
      issues: z.array(
        z.object({
          severity: z.enum(["critical", "high", "medium", "low"]),
          code: z.string(),
          subject: z.string(),
          message: z.string(),
        }),
      ),
      notes: z.array(z.string()),
      duration_ms: z.number(),
    }),
  ),
  health_score: z.number(),
  run_at: z.string(),
  durations: z.record(z.string(), z.number()),
  tarball_status: z.enum(["ok", "too_large", "truncated", "absent"]),
  engine_version: z.string(),
});

export type ChecksOutput = z.infer<typeof checksOutputSchema>;

export const topIssuesSchema = z.array(
  z.object({
    title: z.string(),
    detail: z.string(),
    severity: z.enum(["critical", "high", "medium", "low"]),
    check_id: z.string(),
  }),
);

export const topWinsSchema = z.array(
  z.object({
    title: z.string(),
    detail: z.string(),
  }),
);

export interface ReportCheckRow {
  checkId: string;
  label: string;
  status: CheckStatus;
  score: number;
  headlineMetric: string;
}

export interface ReportData {
  reportId: string;
  repo: { owner: string; name: string; isPrivate: boolean };
  repoUrl: string;
  org: { name: string; plan: "free" | "org" };
  period: { start: string; end: string };
  healthScore: number;
  checks: ReportCheckRow[]; // 9 rows — dashboard table == PDF table
  topIssues: Array<{ title: string; detail: string; severity: Severity; checkId: string }>;
  topWins: Array<{ title: string; detail: string }>;
  summary: MarkdownNode[];
  trend: Array<{ periodStart: string; score: number }>; // ≤ 8 prior reports
  generatedAt: string;
  pdfUrl: string | null;
  pdfStatus: "pending" | "stored" | "skipped" | "failed";
  emailStatus: "pending" | "sent" | "dry-run" | "failed" | "skipped";
}

export type LoadReportResult = ReportData | "not_found";

export interface Viewer {
  accountId: number;
}

export interface SystemViewer {
  system: true;
}

/** The single link target allowed in any rendered output (pdf.md §4.1). */
export function constructRepoUrl(owner: string, name: string): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Headline metric per check row (dashboard table == PDF table). */
export function computeHeadlineMetric(
  checkId: string,
  metrics: Record<string, number | boolean | string | null | Record<string, number>>,
): string {
  switch (checkId as CheckId) {
    case "dependency_audit": {
      const advisories = (metrics.advisories as Record<string, number> | null) ?? {};
      const total = num(advisories.critical) + num(advisories.high) + num(advisories.moderate) + num(advisories.low);
      const source = metrics.source === "live" ? "live audit" : "bundled list";
      return total > 0 ? `${total} advisories (${source})` : `no advisories (${source})`;
    }
    case "outdated_deps":
      return `${num(metrics.outdated_major)} major / ${num(metrics.outdated_minor)} minor behind`;
    case "todo_fixme":
      return `${num(metrics.total)} TODO/FIXME markers`;
    case "test_signals":
      return `${num(metrics.test_files)} test files · runners: ${typeof metrics.runners === "string" ? metrics.runners : "none"}`;
    case "license_validity":
      return typeof metrics.spdx === "string" ? `license: ${metrics.spdx}` : "no recognizable license";
    case "commit_freshness":
      return `${num(metrics.last_commit_days)}d since last commit`;
    case "secret_scan":
      return `${num(metrics.findings)} findings`;
    case "large_files":
      return `${num(metrics.count)} files > 500 KB`;
    case "dependency_count":
      return `${num(metrics.direct)}+${num(metrics.dev_direct)} direct · ${num(metrics.transitive)} total`;
    default:
      return "";
  }
}

type ParsedCheckRow = z.infer<typeof checksOutputSchema>["checks"][number];

function toCheckRows(checks: ParsedCheckRow[]): ReportCheckRow[] {
  return checks.map((check) => ({
    checkId: check.check_id,
    label: CHECK_LABELS[check.check_id as CheckId] ?? check.check_id,
    status: check.status,
    score: check.score,
    headlineMetric: computeHeadlineMetric(check.check_id, check.metrics),
  }));
}

interface ReportRowSource {
  reportId: string;
  checksJson: string;
  summaryMd: string;
  topIssuesJson: string;
  topWinsJson: string;
  healthScore: number;
  periodStart: string;
  periodEnd: string;
  createdAt: number;
  repoOwner: string;
  repoName: string;
  repoIsPrivate: boolean;
  orgName: string;
  orgPlan: "free" | "org";
  pdfUrl: string | null;
  pdfStatus: "pending" | "stored" | "skipped" | "failed";
  emailStatus: "pending" | "sent" | "dry-run" | "failed" | "skipped";
}

/**
 * Core assembler — the ONLY path that turns stored/in-flight report fields
 * into ReportData. loadReportData and the pipeline share this function so
 * the dashboard and PDF can never diverge (pdf.md §1 parity guarantee).
 */
export function buildReportData(
  source: ReportRowSource,
  trend: Array<{ periodStart: string; score: number }>,
): ReportData | "corrupt" {
  let checks: ChecksOutput;
  try {
    const parsed = checksOutputSchema.safeParse(JSON.parse(source.checksJson));
    if (!parsed.success) return "corrupt";
    checks = parsed.data;
  } catch {
    return "corrupt";
  }
  const parsedIssues = topIssuesSchema.catch([]).parse(JSON.parse(source.topIssuesJson || "[]"));
  const topIssues = parsedIssues.map((i) => ({
    title: i.title,
    detail: i.detail,
    severity: i.severity,
    checkId: i.check_id,
  }));
  const topWins = topWinsSchema.catch([]).parse(JSON.parse(source.topWinsJson || "[]"));

  return {
    reportId: source.reportId,
    repo: { owner: source.repoOwner, name: source.repoName, isPrivate: source.repoIsPrivate },
    repoUrl: constructRepoUrl(source.repoOwner, source.repoName),
    org: { name: source.orgName, plan: source.orgPlan },
    period: { start: source.periodStart, end: source.periodEnd },
    healthScore: source.healthScore,
    checks: toCheckRows(checks.checks),
    topIssues,
    topWins,
    summary: parseMarkdown(source.summaryMd),
    trend,
    generatedAt: new Date(source.createdAt).toISOString(),
    pdfUrl: source.pdfUrl,
    pdfStatus: source.pdfStatus,
    emailStatus: source.emailStatus,
  };
}

/**
 * Load one report for a viewer (org-scoped). Returns "not_found" for both
 * missing and foreign reports (no existence oracle).
 */
export async function loadReportData(
  reportId: string,
  viewer: Viewer | SystemViewer,
): Promise<LoadReportResult> {
  await ensureDb();
  const db = getDb();
  const rows = await db
    .select({
      reportId: reports.id,
      checksJson: reports.checksJson,
      summaryMd: reports.summaryMd,
      topIssuesJson: reports.topIssuesJson,
      topWinsJson: reports.topWinsJson,
      healthScore: reports.healthScore,
      periodStart: reports.periodStart,
      periodEnd: reports.periodEnd,
      createdAt: reports.createdAt,
      repoOwner: repos.ghOwner,
      repoName: repos.ghName,
      repoIsPrivate: repos.isPrivate,
      orgName: orgs.name,
      orgPlan: orgs.plan,
      orgOwner: orgs.ownerAccountId,
      pdfUrl: reports.pdfUrl,
      pdfStatus: reports.pdfStatus,
      emailStatus: reports.emailStatus,
      repoId: reports.repoId,
    })
    .from(reports)
    .innerJoin(repos, eq(reports.repoId, repos.id))
    .innerJoin(orgs, eq(repos.orgId, orgs.id))
    .where(eq(reports.id, reportId))
    .limit(1);

  const row = rows[0];
  if (!row) return "not_found";

  // Org-scoped gate: owner-only membership in v0.x (security.md §6.1).
  if (!("system" in viewer) && row.orgOwner !== viewer.accountId) {
    return "not_found";
  }

  const trend = await loadTrend(row.repoId, row.periodStart);
  const data = buildReportData(
    {
      reportId: row.reportId,
      checksJson: row.checksJson,
      summaryMd: row.summaryMd,
      topIssuesJson: row.topIssuesJson,
      topWinsJson: row.topWinsJson,
      healthScore: row.healthScore,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      createdAt: row.createdAt,
      repoOwner: row.repoOwner,
      repoName: row.repoName,
      repoIsPrivate: row.repoIsPrivate === 1,
      orgName: row.orgName,
      orgPlan: row.orgPlan,
      pdfUrl: row.pdfUrl,
      pdfStatus: row.pdfStatus,
      emailStatus: row.emailStatus,
    },
    trend,
  );
  return data === "corrupt" ? "not_found" : data;
}

/** Last ≤ 8 prior weekly scores for the trend chart (security.md §6.5). */
export async function loadTrend(
  repoId: string,
  beforePeriodStart: string,
): Promise<Array<{ periodStart: string; score: number }>> {
  const db = getDb();
  const rows = await db
    .select({ periodStart: reports.periodStart, score: reports.healthScore, createdAt: reports.createdAt })
    .from(reports)
    .where(and(eq(reports.repoId, repoId), lt(reports.periodStart, beforePeriodStart)))
    .orderBy(desc(reports.createdAt))
    .limit(8);
  return rows
    .map((r) => ({ periodStart: r.periodStart, score: r.score }))
    .reverse();
}
