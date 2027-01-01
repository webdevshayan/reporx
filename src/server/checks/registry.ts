import "server-only";
import type { CheckId, CheckStatus, Severity } from "./types";

/**
 * Registry table (docs/checks.md §12): stable check ids ↔ issue codes. The
 * schema test and the LLM-payload canary test assert every emitted issue
 * code appears here; unknown codes fail CI.
 */
export const CHECK_ISSUE_CODES: Record<CheckId, readonly string[]> = {
  dependency_audit: ["ADVISORY", "ADVISORY_MORE", "ECOSYSTEM_DETECTED"],
  outdated_deps: ["DEPS_MAJORS_AHEAD", "DEPS_MINORS_AHEAD", "DEPS_PATCH_LAG", "DEPS_STALE_LOCK"],
  todo_fixme: ["TODO_DENSITY"],
  test_signals: ["NO_TESTS", "NO_RUNNER_CONFIG"],
  license_validity: ["LICENSE_MISSING", "LICENSE_UNRECOGNIZED"],
  commit_freshness: ["REPO_DORMANT", "COMMIT_LAG"],
  secret_scan: ["SECRET_FOUND", "SECRET_FOUND_MORE"],
  large_files: ["LARGE_FILE"],
  dependency_count: ["HEAVY_TREE"],
};

export const ALL_CHECK_IDS: readonly CheckId[] = [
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

export const CHECK_STATUSES: readonly CheckStatus[] = [
  "pass",
  "warn",
  "fail",
  "error",
  "skipped",
];

export const ISSUE_SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];

export function isKnownIssueCode(checkId: string, code: string): boolean {
  const codes = CHECK_ISSUE_CODES[checkId as CheckId];
  return codes?.includes(code) ?? false;
}
