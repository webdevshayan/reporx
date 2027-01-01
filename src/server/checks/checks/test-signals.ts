import "server-only";
import { loadManifest } from "../manifest";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckResult } from "../types";

/**
 * test_signals (docs/checks.md §6): does the repo have tests and a runner at
 * all (presence signal, not coverage numbers).
 */
const TEST_PATH_RE = /(^|\/)(test|tests|__tests__)(\/|$)|\.test\.[a-z]+$|\.spec\.[a-z]+$/i;
const VENDOR_RE = /(^|\/)(node_modules|dist|build|vendor)(\/|$)/;

const RUNNER_CONFIG_FILES = [
  "jest.config.js",
  "jest.config.ts",
  "jest.config.mjs",
  "jest.config.cjs",
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mts",
  "playwright.config.ts",
  "playwright.config.js",
  "pytest.ini",
  "pyproject.toml",
  "phpunit.xml",
  "go.mod",
  "Cargo.toml",
];

function detectRunnerFromConfig(path: string, content: string): string | null {
  if (/jest\.config/.test(path)) return "jest";
  if (/vitest\.config/.test(path)) return "vitest";
  if (/playwright\.config/.test(path)) return "playwright";
  if (/pytest\.ini/.test(path)) return "pytest";
  if (/phpunit\.xml/.test(path)) return "phpunit";
  if (path === "go.mod") {
    return /module\s+/.test(content) ? "go" : null;
  }
  if (path === "Cargo.toml") {
    return /\[dev-dependencies\]/.test(content) ? "cargo" : null;
  }
  if (path === "pyproject.toml") {
    return /\[tool\.pytest\]|\[tool\.pytest\./.test(content) ? "pytest" : null;
  }
  return null;
}

export async function runTestSignals(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  const issues: CheckResult["issues"] = [];
  const notes: string[] = [];
  const runners = new Set<string>();

  // 1. Test files from trees.
  const testFiles = ctx.trees.filter(
    (t) => t.type === "blob" && TEST_PATH_RE.test(t.path) && !VENDOR_RE.test(t.path),
  ).length;
  const goTestFiles = ctx.trees.filter(
    (t) => t.type === "blob" && /_test\.go$/.test(t.path) && !VENDOR_RE.test(t.path),
  ).length;

  // 2. Runner configs (fetch ≤5 files, checks.md §6.2).
  let fetched = 0;
  for (const path of RUNNER_CONFIG_FILES) {
    if (fetched >= 5) {
      notes.push("runner_config_fetch_cap");
      break;
    }
    // Skip configs not present in the tree (when a tree exists).
    const inTree =
      ctx.trees.length === 0 ||
      ctx.trees.some((t) => t.path === path || t.path.endsWith(`/${path}`));
    if (!inTree) continue;
    const { readRootFile } = await import("../manifest");
    const content = await readRootFile(ctx, path);
    if (content === null) continue;
    fetched += 1;
    const runner = detectRunnerFromConfig(path, content);
    if (runner) runners.add(runner);
  }
  if (goTestFiles > 0) runners.add("go");

  // 3. Coverage config (checks.md §6.3) — note only, never scored.
  const { pkg } = await loadManifest(ctx);
  const devDepKeys = Object.keys(pkg.devDeps);
  const coverageDevDep = devDepKeys.some((d) =>
    /^(nyc|istanbul|c8|@vitest\/coverage-.+|@istanbuljs)$/.test(d),
  );
  const codecov = ctx.trees.some((t) => /(^|\/)\.codecov\.ya?ml$/.test(t.path));
  const coverageScript = typeof pkg.raw?.scripts === "object" &&
    (pkg.raw.scripts as Record<string, string>)?.coverage !== undefined;
  const coverageConfigured = coverageDevDep || codecov || coverageScript;
  if (coverageConfigured) notes.push("coverage_configured");

  const metrics = {
    test_files: testFiles + goTestFiles,
    runners: [...runners].sort().join(",") || "none",
    coverage_configured: coverageConfigured,
  };

  if (metrics.test_files === 0 && runners.size === 0) {
    issues.push({
      severity: "high",
      code: "NO_TESTS",
      subject: "no tests found",
      message: "No test files or runner configuration detected.",
    });
    return {
      check_id: "test_signals",
      status: "fail",
      score: computeCheckScore("test_signals", [10]),
      metrics,
      issues,
      notes,
      duration_ms: Date.now() - started,
    };
  }

  if (runners.size === 0) {
    issues.push({
      severity: "medium",
      code: "NO_RUNNER_CONFIG",
      subject: "no runner config",
      message: "Test files exist but no test runner configuration was found.",
    });
    return {
      check_id: "test_signals",
      status: "warn",
      score: computeCheckScore("test_signals", [5]),
      metrics,
      issues,
      notes,
      duration_ms: Date.now() - started,
    };
  }

  return {
    check_id: "test_signals",
    status: "pass",
    score: 100,
    metrics,
    issues,
    notes,
    duration_ms: Date.now() - started,
  };
}
