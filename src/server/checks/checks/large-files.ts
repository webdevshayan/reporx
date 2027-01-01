import "server-only";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckResult } from "../types";

/**
 * large_files (docs/checks.md §10): repo-weight hygiene. Rows from tree
 * sizes; severity per file; cap 10 rows + aggregated remainder.
 */
const THRESHOLD_BYTES = 500 * 1024;
const ROW_CAP = 10;

function severityFor(bytes: number): "high" | "medium" | "low" {
  if (bytes > 10 * 1024 * 1024) return "high";
  if (bytes > 2 * 1024 * 1024) return "medium";
  return "low";
}

export async function runLargeFiles(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  const rows = ctx.trees
    .filter((t) => t.type === "blob" && (t.size ?? 0) > THRESHOLD_BYTES)
    .sort((a, b) => (b.size ?? 0) - (a.size ?? 0));

  const metrics = {
    count: rows.length,
    largest_bytes: rows[0]?.size ?? 0,
  };

  const issues: CheckResult["issues"] = [];
  const visible = rows.slice(0, ROW_CAP);
  for (const row of visible) {
    const size = row.size ?? 0;
    issues.push({
      severity: severityFor(size),
      code: "LARGE_FILE",
      subject: row.path,
      message: `File is ${(size / 1024).toFixed(0)} KB — exceeds the 500 KB hygiene threshold.`,
    });
  }
  if (rows.length > ROW_CAP) {
    issues.push({
      severity: "low",
      code: "LARGE_FILE",
      subject: `${rows.length - ROW_CAP} more files`,
      message: `${rows.length - ROW_CAP} additional large files not individually listed.`,
    });
  }

  const status =
    issues.some((i) => i.severity === "high") ? "fail" : issues.length > 0 ? "warn" : "pass";

  return {
    check_id: "large_files",
    status,
    score: computeCheckScore(
      "large_files",
      issues.map((i) => ({ high: 10, medium: 5, low: 2 })[i.severity as "high" | "medium" | "low"]),
    ),
    metrics,
    issues,
    notes: [],
    duration_ms: Date.now() - started,
  };
}
