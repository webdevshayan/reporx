import "server-only";
import { CAPS } from "./caps";
import { computeHealthScore } from "@/lib/scoring";
import type { CheckContext, CheckId, CheckResult } from "./types";
import { runDependencyAudit } from "./checks/dependency-audit";
import { runOutdatedDeps } from "./checks/outdated-deps";
import { runTodoFixme } from "./checks/todo-fixme";
import { runTestSignals } from "./checks/test-signals";
import { runLicenseValidity } from "./checks/license-validity";
import { runCommitFreshness } from "./checks/commit-freshness";
import { runSecretScan } from "./checks/secret-scan";
import { runLargeFiles } from "./checks/large-files";
import { runDependencyCount } from "./checks/dependency-count";

/**
 * Check runner (docs/checks.md §1): executes the 9 checks within the wall
 * budget; on breach, remaining checks error with note `budget_exceeded`.
 * Individual check failures become status='error' with a message-only note —
 * infrastructure failures are excluded from scoring.
 */
export const CHECK_ORDER: CheckId[] = [
  "dependency_audit",
  "outdated_deps",
  "todo_fixme",
  "test_signals",
  "license_validity",
  "commit_freshness",
  "secret_scan",
  "large_files",
  "dependency_count",
];

type CheckFn = (ctx: CheckContext) => Promise<CheckResult>;

const CHECKS: Record<CheckId, CheckFn> = {
  dependency_audit: runDependencyAudit,
  outdated_deps: runOutdatedDeps,
  todo_fixme: runTodoFixme,
  test_signals: runTestSignals,
  license_validity: runLicenseValidity,
  commit_freshness: runCommitFreshness,
  secret_scan: runSecretScan,
  large_files: runLargeFiles,
  dependency_count: runDependencyCount,
};

export interface ChecksOutput {
  checks: CheckResult[];
  health_score: number;
  run_at: string;
  durations: Record<string, number>;
  tarball_status: "ok" | "too_large" | "truncated" | "absent";
  engine_version: "1";
}

export async function runChecks(ctx: CheckContext): Promise<ChecksOutput> {
  const runStart = Date.now();
  const checks: CheckResult[] = [];
  const durations: Record<string, number> = {};
  let budgetBreached = false;

  for (const checkId of CHECK_ORDER) {
    if (budgetBreached) {
      checks.push({
        check_id: checkId,
        status: "error",
        score: 100,
        metrics: {},
        issues: [],
        notes: ["budget_exceeded"],
        duration_ms: 0,
      });
      continue;
    }
    const checkStart = Date.now();
    try {
      const result = await CHECKS[checkId](ctx);
      checks.push(result);
      durations[checkId] = result.duration_ms;
    } catch (error) {
      checks.push({
        check_id: checkId,
        status: "error",
        score: 100,
        metrics: {},
        issues: [],
        notes: ["check_failed"], // message only — no payloads/secrets (security.md §2.4)
        duration_ms: Date.now() - checkStart,
      });
      void error;
    }
    durations[checkId] = Date.now() - checkStart;
    if (Date.now() - runStart > CAPS.checkBudgetMs) {
      budgetBreached = true;
    }
  }

  const tarballStatus: ChecksOutput["tarball_status"] = ctx.tarball
    ? ctx.tarball.status
    : "absent";

  return {
    checks,
    health_score: computeHealthScore(checks),
    run_at: new Date(ctx.now).toISOString(),
    durations,
    tarball_status: tarballStatus,
    engine_version: "1",
  };
}
