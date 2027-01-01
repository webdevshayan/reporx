import "server-only";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckResult } from "../types";

/**
 * commit_freshness (docs/checks.md §8): is the project alive. Only the
 * day-count crosses the boundary — no author names/emails/logins (PII rule).
 */
const DAY_MS = 86_400_000;

export async function runCommitFreshness(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  let dateIso: string | null = null;
  try {
    dateIso = await ctx.github.latestCommitDate(
      ctx.repo.ghOwner,
      ctx.repo.ghName,
      ctx.repo.defaultBranch,
    );
  } catch {
    dateIso = null;
  }

  if (!dateIso) {
    return {
      check_id: "commit_freshness",
      status: "error",
      score: 100,
      metrics: { last_commit_days: 0 },
      issues: [],
      notes: ["github_unreachable"],
      duration_ms: Date.now() - started,
    };
  }

  const parsed = Date.parse(dateIso);
  const daysSinceLast = Number.isFinite(parsed)
    ? Math.floor((ctx.now - parsed) / DAY_MS)
    : 0;

  const issues: CheckResult["issues"] = [];
  if (daysSinceLast > 180) {
    issues.push({
      severity: "high",
      code: "REPO_DORMANT",
      subject: `${daysSinceLast} days`,
      message: "No commit in more than 180 days — the repository appears dormant.",
    });
  } else if (daysSinceLast > 90) {
    issues.push({
      severity: "medium",
      code: "REPO_DORMANT",
      subject: `${daysSinceLast} days`,
      message: "No commit in more than 90 days.",
    });
  } else if (daysSinceLast > 30) {
    issues.push({
      severity: "low",
      code: "COMMIT_LAG",
      subject: `${daysSinceLast} days`,
      message: "No commit in more than 30 days.",
    });
  }

  return {
    check_id: "commit_freshness",
    status: issues.length > 0 ? (daysSinceLast > 180 ? "fail" : "warn") : "pass",
    score: computeCheckScore(
      "commit_freshness",
      issues.map((i) => ({ high: 10, medium: 5, low: 2 })[i.severity as "high" | "medium" | "low"]),
    ),
    metrics: { last_commit_days: daysSinceLast },
    issues,
    notes: [],
    duration_ms: Date.now() - started,
  };
}
