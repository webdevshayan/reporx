import "server-only";
import { classifyGap } from "../semver";
import { loadManifest } from "../manifest";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckIssue, CheckResult } from "../types";

/**
 * outdated_deps (docs/checks.md §4): how far the lockfile resolution lags
 * published releases. Registry metadata cached per-run by the injected
 * RegistryClient; unreachable registry degrades to lockfile resolution age.
 */
const REGISTRY_PACKAGE_CAP = 120;
const DAY_MS = 86_400_000;

function severityWeight(sev: "high" | "medium" | "low"): number {
  return { high: 10, medium: 5, low: 2 }[sev];
}

export async function runOutdatedDeps(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  const { pkg, lock } = await loadManifest(ctx);
  const issues: CheckIssue[] = [];
  const notes: string[] = [];
  const metrics: Record<string, number | boolean | string | Record<string, number>> = {
    total_direct: 0,
    outdated_major: 0,
    outdated_minor: 0,
    outdated_patch: 0,
    oldest_resolved_age_days: 0,
  };

  const direct = Object.entries(pkg.deps);
  const devDirect = Object.entries(pkg.devDeps);
  const all = [...direct, ...devDirect];
  metrics.total_direct = direct.length;

  if (all.length === 0 || lock.type === "none") {
    return {
      check_id: "outdated_deps",
      status: all.length === 0 ? "skipped" : "pass",
      score: 100,
      metrics,
      issues: [],
      notes: all.length === 0 ? ["no direct dependencies declared"] : ["no lockfile; nothing to measure"],
      duration_ms: Date.now() - started,
    };
  }

  const majorsBehind: string[] = [];
  let minorsBehind = 0;
  let patchOnly = 0;
  let queried = 0;
  let anySuccess = false;
  let oldestAgeDays = 0;

  for (const [name, range] of all) {
    if (queried >= REGISTRY_PACKAGE_CAP) {
      notes.push(`registry_cap_reached:${REGISTRY_PACKAGE_CAP}`);
      break;
    }
    if (!ctx.registry) break;
    const meta = await ctx.registry.meta(name);
    if (meta === null) {
      notes.push(`registry_lookup_failed:${name}`);
      continue;
    }
    queried += 1;
    anySuccess = true;

    const installed = lock.installed.get(name) ?? range.replace(/^[\^~>=<\s]+/, "");
    const gap = classifyGap(installed, meta.latest);
    if (gap === "major") majorsBehind.push(name);
    else if (gap === "minor") minorsBehind += 1;
    else if (gap === "patch") patchOnly += 1;

    // Resolution age from the registry time map when available.
    const resolvedAt = meta.time?.[installed] ?? null;
    if (resolvedAt) {
      const ageDays = Math.floor((ctx.now - Date.parse(resolvedAt)) / DAY_MS);
      if (Number.isFinite(ageDays) && ageDays > oldestAgeDays) oldestAgeDays = ageDays;
    }
  }

  metrics.oldest_resolved_age_days = oldestAgeDays;
  metrics.outdated_major = majorsBehind.length;
  metrics.outdated_minor = minorsBehind;
  metrics.outdated_patch = patchOnly;

  if (!anySuccess && queried === 0) {
    // Registry-unreachable degradation (checks.md §4.3): fall back to the
    // lockfile `time` map when the lockfile bundles one; otherwise the check
    // errors as infrastructure failure and is excluded from scoring.
    if (lock.timeMap && lock.installed.size > 0) {
      let oldest = 0;
      for (const version of lock.installed.values()) {
        const at = lock.timeMap[version];
        if (!at) continue;
        const ageDays = Math.floor((ctx.now - Date.parse(at)) / DAY_MS);
        if (Number.isFinite(ageDays) && ageDays > oldest) oldest = ageDays;
      }
      metrics.oldest_resolved_age_days = oldest;
      notes.push("registry_unreachable:aged_from_lockfile");
      if (oldest > 730) {
        issues.push({
          severity: "medium",
          code: "DEPS_STALE_LOCK",
          subject: "lockfile",
          message: `Lockfile resolution ages exceed ${oldest} days; dependency metadata unavailable to refine.`,
        });
      }
      return {
        check_id: "outdated_deps",
        status: issues.length > 0 ? "warn" : "pass",
        score: computeCheckScore(
          "outdated_deps",
          issues.map((i) => severityWeight(i.severity as "high" | "medium" | "low")),
        ),
        metrics,
        issues,
        notes,
        duration_ms: Date.now() - started,
      };
    }
    return {
      check_id: "outdated_deps",
      status: "error",
      score: 100,
      metrics,
      issues: [],
      notes: ["registry_unreachable"],
      duration_ms: Date.now() - started,
    };
  }

  // Severity mapping (checks.md §4.4).
  if (majorsBehind.length >= 3) {
    issues.push({
      severity: "high",
      code: "DEPS_MAJORS_AHEAD",
      subject: majorsBehind.slice(0, 5).join(", "),
      message: `${majorsBehind.length} dependencies are a major version behind.`,
    });
  } else if (majorsBehind.length >= 1) {
    issues.push({
      severity: "medium",
      code: "DEPS_MAJORS_AHEAD",
      subject: majorsBehind.slice(0, 5).join(", "),
      message: `${majorsBehind.length} dependencies are a major version behind.`,
    });
  }
  if (minorsBehind >= 6) {
    issues.push({
      severity: "medium",
      code: "DEPS_MINORS_AHEAD",
      subject: `${minorsBehind} packages`,
      message: `${minorsBehind} dependencies are at least one minor behind.`,
    });
  }
  if (patchOnly > 0 && majorsBehind.length === 0 && minorsBehind < 6) {
    issues.push({
      severity: "low",
      code: "DEPS_PATCH_LAG",
      subject: `${patchOnly} packages`,
      message: `${patchOnly} dependencies are behind on patch releases only.`,
    });
  }

  const status = issues.some((i) => i.severity === "high")
    ? "fail"
    : issues.length > 0
      ? "warn"
      : "pass";

  return {
    check_id: "outdated_deps",
    status,
    score: computeCheckScore(
      "outdated_deps",
      issues.map((i) => severityWeight(i.severity as "high" | "medium" | "low")),
    ),
    metrics,
    issues,
    notes,
    duration_ms: Date.now() - started,
  };
}
