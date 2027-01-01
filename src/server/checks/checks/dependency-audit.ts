import "server-only";
import advisoriesData from "../data/advisories.json";
import { matchesVulnerableRange } from "../semver";
import { loadManifest } from "../manifest";
import type {
  AdvisorySeverity,
  CheckContext,
  CheckIssue,
  CheckResult,
  Severity,
} from "../types";
import { computeCheckScore } from "@/lib/scoring";

/**
 * dependency_audit (docs/checks.md §3): known-vulnerability signal from the
 * bundled advisory list matched against lockfile-resolved installed versions.
 * The optional live `npm audit` pass runs only when REPORX_LIVE_AUDIT=1 and
 * degrades to the bundled floor on any failure.
 */

const BUNDLED_ADVISORIES = advisoriesData as Array<{
  pkg: string;
  ghsa: string;
  severity: AdvisorySeverity;
  vulnerable: string;
  title: string;
  fix_in: string;
}>;

const SEVERITY_MAP: Record<AdvisorySeverity, Severity> = {
  critical: "critical",
  high: "high",
  moderate: "medium",
  low: "low",
};

const ISSUE_CAP = 25;

export async function runDependencyAudit(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  const { pkg, lock, hasComposer, hasCargo } = await loadManifest(ctx);

  // Non-npm ecosystems: presence checks only in v0.x (checks.md §3.4).
  const ecosystem =
    lock.type !== "none" || Object.keys(pkg.deps).length > 0
      ? "npm"
      : hasComposer
        ? "composer"
        : hasCargo
          ? "cargo"
          : "none";

  const issues: CheckIssue[] = [];
  const notes: string[] = [];
  const advisories: Record<string, number> = { critical: 0, high: 0, moderate: 0, low: 0 };
  let fixAvailable = 0;
  const metrics: Record<string, number | boolean | string | Record<string, number>> = {
    ecosystem,
    advisories,
    fix_available: 0,
    source: "bundled",
  };

  if (ecosystem !== "npm") {
    if (hasComposer || hasCargo) {
      issues.push({
        severity: "low",
        code: "ECOSYSTEM_DETECTED",
        subject: hasComposer ? "composer" : "cargo",
        message: "Composer/Cargo project detected — deep audit is a follow-up.",
      });
    }
    if (ecosystem === "none") {
      return {
        check_id: "dependency_audit",
        status: "skipped",
        score: 100,
        metrics,
        issues: [],
        notes: ["no JS/PHP/Rust manifest found"],
        duration_ms: Date.now() - started,
      };
    }
  }

  // Optional live pass (offline deployments skip it; bundled list is the floor).
  if (process.env.REPORX_LIVE_AUDIT === "1" && lockfileForAudit(ctx) !== null) {
    const live = await liveAudit(ctx);
    if (live) {
      metrics.source = "live";
    } else {
      notes.push("audit_degraded:bundled_only");
    }
  } else if (process.env.REPORX_LIVE_AUDIT === "1") {
    notes.push("audit_degraded:bundled_only");
  }

  for (const advisory of BUNDLED_ADVISORIES) {
    const installed = lock.installed.get(advisory.pkg);
    if (!installed) continue;
    if (!matchesVulnerableRange(installed, advisory.vulnerable)) continue;
    const severity = SEVERITY_MAP[advisory.severity];
    advisories[advisory.severity] = (advisories[advisory.severity] ?? 0) + 1;
    if (advisory.fix_in) fixAvailable += 1;
    issues.push({
      severity,
      code: "ADVISORY",
      subject: `${advisory.pkg}@${installed}`,
      message: `Known advisory affects installed version. Fixed in ${advisory.fix_in}.`,
    });
  }
  metrics.fix_available = fixAvailable;

  // Order critical → low; cap 25 rows, remainder aggregated (checks.md §3).
  issues.sort(
    (a, b) =>
      ({ critical: 0, high: 1, medium: 2, low: 3 })[a.severity] -
      ({ critical: 0, high: 1, medium: 2, low: 3 })[b.severity],
  );
  let visible = issues;
  if (issues.length > ISSUE_CAP) {
    visible = issues.slice(0, ISSUE_CAP);
    const more = issues.length - ISSUE_CAP;
    visible.push({
      severity: "low",
      code: "ADVISORY_MORE",
      subject: `${more} more`,
      message: `${more} additional advisories not individually listed.`,
    });
  }

  const status =
    issues.some((i) => i.severity === "critical" || i.severity === "high")
      ? "fail"
      : issues.length > 0
        ? "warn"
        : "pass";

  return {
    check_id: "dependency_audit",
    status,
    score: computeCheckScore(
      "dependency_audit",
      issues.map((i) => ({ critical: 25, high: 10, medium: 5, low: 2 })[i.severity]),
    ),
    metrics,
    issues: visible,
    notes,
    duration_ms: Date.now() - started,
  };
}

function lockfileForAudit(ctx: CheckContext): string | null {
  if (!ctx.tarball) return null;
  const lock = ctx.tarball.files.find(
    (f) => f.path === "package-lock.json" || f.path.endsWith("/package-lock.json"),
  );
  return lock?.text ?? null;
}

async function liveAudit(ctx: CheckContext): Promise<boolean> {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const lockText = lockfileForAudit(ctx);
  if (!lockText) return false;
  const dir = mkdtempSync(path.join(tmpdir(), "reporx-audit-"));
  try {
    writeFileSync(path.join(dir, "package-lock.json"), lockText);
    const proc = spawn("npm", ["audit", "--package-lock-only", "--json"], {
      cwd: dir,
      timeout: 10_000,
    });
    const { code } = await new Promise<{ code: number | null }>((resolve) => {
      proc.on("close", (c) => resolve({ code: c }));
      proc.on("error", () => resolve({ code: -1 }));
    });
    return code === 0;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
