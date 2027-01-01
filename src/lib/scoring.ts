import type { CheckId, CheckResult, Severity } from "@/server/checks/types";

/**
 * Severity weights + per-check deduction caps + health score
 * (docs/checks.md §1.2). Pure functions; the engine and the tests share this
 * single implementation so the golden score assertions cannot drift.
 */

export const SEVERITY_WEIGHTS: Record<Severity, number> = {
  critical: 25,
  high: 10,
  medium: 5,
  low: 2,
};

export const CHECK_CAPS: Record<CheckId, number> = {
  dependency_audit: 40,
  secret_scan: 40,
  outdated_deps: 25,
  todo_fixme: 10,
  test_signals: 15,
  license_validity: 15,
  commit_freshness: 10,
  large_files: 10,
  dependency_count: 5,
};

/** Per-check score: 100 - min(cap, sum of deductions) for this check. */
export function computeCheckScore(checkId: CheckId, deductions: number[]): number {
  const cap = CHECK_CAPS[checkId];
  const raw = deductions.reduce((sum, d) => sum + d, 0);
  return 100 - Math.min(cap, raw);
}

/**
 * health_score = max(0, 100 − Σ_check min(check_cap, Σ_issue severity_weight)).
 * `error` and `skipped` checks are excluded from scoring (checks.md §1.2).
 */
export function computeHealthScore(checks: CheckResult[]): number {
  let total = 0;
  for (const check of checks) {
    if (check.status === "error" || check.status === "skipped") continue;
    const cap = CHECK_CAPS[check.check_id];
    const raw = check.issues.reduce(
      (sum, issue) => sum + (SEVERITY_WEIGHTS[issue.severity] ?? 0),
      0,
    );
    total += Math.min(cap, raw);
  }
  return Math.max(0, 100 - total);
}

export const CHECK_LABELS: Record<CheckId, string> = {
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

/** Severity ordering for issue sorting: critical → low. */
export const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};
