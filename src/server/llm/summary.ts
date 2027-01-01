import "server-only";
import { z } from "zod";
import type { CheckResult } from "@/server/checks/types";

/**
 * LLM output contract (docs/checks.md §13): Zod-validated, length-capped.
 * Anything that fails validation never reaches a report row — the pipeline
 * falls back to the deterministic template instead.
 */
export const llmSummarySchema = z.object({
  summary_md: z
    .string()
    .min(1)
    .max(4000)
    .refine((v) => !/<script|<iframe|javascript:/i.test(v), "no active content"),
  top_issues: z
    .array(
      z.object({
        title: z.string().min(1).max(120),
        detail: z.string().max(300),
        severity: z.enum(["critical", "high", "medium", "low"]),
        check_id: z.string(),
      }),
    )
    .max(5),
  top_wins: z
    .array(
      z.object({
        title: z.string().min(1).max(120),
        detail: z.string().max(300),
      }),
    )
    .max(3),
});

export type LlmSummary = z.infer<typeof llmSummarySchema>;

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

const CHECK_LABELS: Record<string, string> = {
  dependency_audit: "Dependency audit",
  outdated_deps: "Outdated dependencies",
  todo_fixme: "TODO/FIXME density",
  test_signals: "Test signals",
  license_validity: "License validity",
  commit_freshness: "Commit freshness",
  secret_scan: "Secret scan",
  large_files: "Large files",
  dependency_count: "Dependency count",
};

/**
 * Deterministic fallback summary (checks.md §13): template-only text
 * assembled from check metrics. NEVER model output that failed validation.
 * `checks_json` and `summary_md` always exist (architecture.md §4.3).
 */
export function buildFallbackSummary(checks: CheckResult[], healthScore: number): LlmSummary {
  const scored = checks.filter((c) => c.status !== "error" && c.status !== "skipped");
  const failing = scored
    .flatMap((c) => c.issues.map((issue) => ({ issue, check: c })))
    .sort((a, b) => SEVERITY_ORDER[a.issue.severity] - SEVERITY_ORDER[b.issue.severity]);

  const topIssues = failing.slice(0, 5).map(({ issue, check }) => ({
    title: issue.subject.slice(0, 120),
    detail: `${CHECK_LABELS[check.check_id] ?? check.check_id}: ${issue.message}`.slice(0, 300),
    severity: issue.severity,
    check_id: check.check_id,
  }));

  const topWins = scored
    .filter((c) => c.status === "pass")
    .slice(0, 3)
    .map((c) => ({
      title: `${CHECK_LABELS[c.check_id] ?? c.check_id} passed`,
      detail: `No issues detected in this weekly run (score ${c.score}/100).`.slice(0, 300),
    }));

  const worst =
    topIssues.length > 0
      ? `Top concern: ${topIssues[0]?.title}.`
      : "No blocking issues were detected this week.";
  const failingCount = scored.filter((c) => c.status === "fail").length;
  const warnCount = scored.filter((c) => c.status === "warn").length;

  const lines = [
    `## Weekly health: ${healthScore}/100`,
    "",
    `The check engine ran ${scored.length} checks this period. ${failingCount} failed, ${warnCount} warned.`,
    worst,
    "",
    "## Notable findings",
    ...(topIssues.length > 0
      ? topIssues.map((i) => `- **[${i.severity}]** ${i.title}`)
      : ["- No notable findings this week."]),
    "",
    topWins.length > 0 ? "## Wins" : "",
    ...topWins.map((w) => `- ${w.title}`),
  ];

  return {
    summary_md: lines.filter((l) => l !== "").join("\n").slice(0, 4000),
    top_issues: topIssues,
    top_wins: topWins,
  };
}
