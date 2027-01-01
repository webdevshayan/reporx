import "server-only";
import { loadManifest } from "../manifest";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckResult } from "../types";

/**
 * dependency_count (docs/checks.md §11): tree size visibility.
 */
const HEAVY_TREE_THRESHOLD = 800;

export async function runDependencyCount(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  const { pkg, lock } = await loadManifest(ctx);
  const direct = Object.keys(pkg.deps).length;
  const devDirect = Object.keys(pkg.devDeps).length;
  const transitive = lock.packageCount;

  const metrics = {
    direct,
    dev_direct: devDirect,
    transitive,
    lockfile_type: lock.type,
  };

  const issues: CheckResult["issues"] = [];
  if (transitive > HEAVY_TREE_THRESHOLD) {
    issues.push({
      severity: "low",
      code: "HEAVY_TREE",
      subject: `${transitive} packages`,
      message: `Dependency tree has ${transitive} lockfile-resolved packages (threshold ${HEAVY_TREE_THRESHOLD}).`,
    });
  }

  return {
    check_id: "dependency_count",
    status: issues.length > 0 ? "warn" : "pass",
    score: computeCheckScore(
      "dependency_count",
      issues.map(() => 2),
    ),
    metrics,
    issues,
    notes: [],
    duration_ms: Date.now() - started,
  };
}
