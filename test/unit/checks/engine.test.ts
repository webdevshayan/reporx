import { describe, it, expect } from "vitest";
import { runChecks } from "@/server/checks/runner";
import { runTodoFixme } from "@/server/checks/checks/todo-fixme";
import { runTestSignals } from "@/server/checks/checks/test-signals";
import { runLicenseValidity } from "@/server/checks/checks/license-validity";
import { runCommitFreshness } from "@/server/checks/checks/commit-freshness";
import { runLargeFiles } from "@/server/checks/checks/large-files";
import { runOutdatedDeps } from "@/server/checks/checks/outdated-deps";
import { computeHealthScore, CHECK_CAPS } from "@/lib/scoring";
import { buildCheckContext, textTarball } from "../../helpers/mock-github";
import type { CheckResult } from "@/server/checks/types";

/**
 * Engine behavior tests (release-plan M2.5, M2.6): health score formula on a
 * constructed worst-case fixture; offline degradation; per-check semantics.
 */

const NOW = Date.UTC(2026, 11, 28, 6, 0, 0);

describe("health score formula (checks.md §1.2)", () => {
  it("matches the formula for a constructed worst-case fixture", async () => {
    // Worst case: every scorable check emits max-deduction issues.
    const worst: CheckResult[] = [
      {
        check_id: "dependency_audit",
        status: "fail",
        score: 60,
        metrics: {},
        issues: [
          { severity: "critical", code: "ADVISORY", subject: "a@1", message: "" },
          { severity: "critical", code: "ADVISORY", subject: "b@1", message: "" },
        ],
        notes: [],
        duration_ms: 1,
      },
      {
        check_id: "secret_scan",
        status: "fail",
        score: 60,
        metrics: {},
        issues: [{ severity: "critical", code: "SECRET_FOUND", subject: "k @ p", message: "" }],
        notes: [],
        duration_ms: 1,
      },
      {
        check_id: "outdated_deps",
        status: "fail",
        score: 75,
        metrics: {},
        issues: [{ severity: "high", code: "DEPS_MAJORS_AHEAD", subject: "x", message: "" }],
        notes: [],
        duration_ms: 1,
      },
      { check_id: "todo_fixme", status: "pass", score: 100, metrics: {}, issues: [], notes: [], duration_ms: 1 },
      {
        check_id: "test_signals",
        status: "fail",
        score: 85,
        metrics: {},
        issues: [{ severity: "high", code: "NO_TESTS", subject: "none", message: "" }],
        notes: [],
        duration_ms: 1,
      },
      {
        check_id: "license_validity",
        status: "fail",
        score: 85,
        metrics: {},
        issues: [{ severity: "high", code: "LICENSE_MISSING", subject: "none", message: "" }],
        notes: [],
        duration_ms: 1,
      },
      {
        check_id: "commit_freshness",
        status: "fail",
        score: 90,
        metrics: {},
        issues: [{ severity: "high", code: "REPO_DORMANT", subject: "200d", message: "" }],
        notes: [],
        duration_ms: 1,
      },
      {
        check_id: "large_files",
        status: "fail",
        score: 90,
        metrics: {},
        issues: [{ severity: "high", code: "LARGE_FILE", subject: "big.bin", message: "" }],
        notes: [],
        duration_ms: 1,
      },
      {
        check_id: "dependency_count",
        status: "warn",
        score: 95,
        metrics: {},
        issues: [{ severity: "low", code: "HEAVY_TREE", subject: "900", message: "" }],
        notes: [],
        duration_ms: 1,
      },
    ];
    const expectedDeductions =
      Math.min(CHECK_CAPS.dependency_audit, 50) + // 40 (capped)
      Math.min(CHECK_CAPS.secret_scan, 25) + // 25
      Math.min(CHECK_CAPS.outdated_deps, 10) + // 10
      Math.min(CHECK_CAPS.test_signals, 10) + // 10
      Math.min(CHECK_CAPS.license_validity, 10) + // 10
      Math.min(CHECK_CAPS.commit_freshness, 10) + // 10
      Math.min(CHECK_CAPS.large_files, 10) + // 10
      Math.min(CHECK_CAPS.dependency_count, 2); // 2
    expect(computeHealthScore(worst)).toBe(Math.max(0, 100 - expectedDeductions));
    // Sanity: the caps bind exactly where expected.
    expect(expectedDeductions).toBe(117);
    expect(computeHealthScore(worst)).toBe(0); // floored at zero
  });

  it("excludes error and skipped checks from scoring", () => {
    const checks: CheckResult[] = [
      { check_id: "dependency_audit", status: "error", score: 100, metrics: {}, issues: [{ severity: "critical", code: "ADVISORY", subject: "x", message: "" }], notes: [], duration_ms: 1 },
      { check_id: "todo_fixme", status: "skipped", score: 100, metrics: {}, issues: [{ severity: "high", code: "TODO_DENSITY", subject: "x", message: "" }], notes: [], duration_ms: 1 },
      { check_id: "commit_freshness", status: "pass", score: 100, metrics: {}, issues: [], notes: [], duration_ms: 1 },
    ];
    expect(computeHealthScore(checks)).toBe(100);
  });
});

describe("offline degradation (M2.6)", () => {
  it("completes offline with no registry and no commit data — notes present", async () => {
    const tarball = textTarball({
      "package.json": JSON.stringify({ name: "x", license: "MIT", dependencies: { react: "^18.0.0" } }),
      "package-lock.json": JSON.stringify({ packages: { "node_modules/react": { version: "18.2.0" } } }),
      "src/index.ts": "export {}\n",
    });
    const ctx = buildCheckContext({
      trees: [{ path: "src/index.ts", type: "blob" as const }],
      tarball,
      latestCommitDate: null,
      // registry: null (absent) — outdated_deps degrades
    });
    const out = await runChecks(ctx);
    expect(out.checks).toHaveLength(9);
    const outdated = out.checks.find((c) => c.check_id === "outdated_deps");
    expect(outdated?.status).toBe("error");
    expect(outdated?.notes).toContain("registry_unreachable");
    const freshness = out.checks.find((c) => c.check_id === "commit_freshness");
    expect(freshness?.status).toBe("error");
    expect(freshness?.notes).toContain("github_unreachable");
    // Error checks don't sink the score — the only real deduction is
    // NO_TESTS (no test files in this minimal fixture).
    expect(out.health_score).toBe(90);
  });

  it("uses the lockfile time map fallback when the registry is unreachable", async () => {
    const tarball = textTarball({
      "package.json": JSON.stringify({ name: "x", license: "MIT", dependencies: { react: "^18.0.0" } }),
      "package-lock.json": JSON.stringify({
        packages: { "node_modules/react": { version: "18.0.0" } },
        time: { "18.0.0": "2022-06-01T00:00:00.000Z" },
      }),
    });
    const ctx = buildCheckContext({
      trees: [{ path: "package.json", type: "blob" as const }],
      tarball,
    });
    const result = await runOutdatedDeps(ctx);
    expect(result.status).toBe("warn");
    expect(result.notes).toContain("registry_unreachable:aged_from_lockfile");
    expect(result.issues[0]?.code).toBe("DEPS_STALE_LOCK");
  });
});

describe("check semantics", () => {
  it("todo_fixme counts by marker and aggregates only (no paths/lines)", async () => {
    const tarball = textTarball({
      "src/a.ts": "// TODO: fix\nconst x = 1; // FIXME: urgent\n",
      "src/b.go": "// HACK: temporary\n// XXX: review\n// TODO: also\n",
    });
    const result = await runTodoFixme(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.total).toBe(5);
    expect(result.metrics.by_marker).toEqual({ TODO: 2, FIXME: 1, HACK: 1, XXX: 1 });
    expect(result.metrics.files_with_hits).toBe(2);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("src/a.ts"); // aggregated only
    expect(serialized).not.toContain("urgent");
  });

  it("todo_fixme density thresholds", async () => {
    const many = Array.from({ length: 201 }, (_, i) => `// TODO: item ${i}`).join("\n");
    const result = await runTodoFixme(
      buildCheckContext({ trees: [], tarball: textTarball({ "src/a.ts": many }) }),
    );
    expect(result.status).toBe("fail");
    expect(result.issues[0]?.severity).toBe("medium");
  });

  it("test_signals: no tests → NO_TESTS high", async () => {
    const result = await runTestSignals(
      buildCheckContext({
        trees: [{ path: "src/index.ts", type: "blob" as const }],
        tarball: textTarball({ "package.json": JSON.stringify({ name: "x" }) }),
      }),
    );
    expect(result.status).toBe("fail");
    expect(result.issues[0]?.code).toBe("NO_TESTS");
    expect(result.metrics.test_files).toBe(0);
  });

  it("test_signals: tests but no runner config → NO_RUNNER_CONFIG medium", async () => {
    const result = await runTestSignals(
      buildCheckContext({
        trees: [{ path: "tests/foo.test.ts", type: "blob" as const }],
        tarball: textTarball({ "package.json": JSON.stringify({ name: "x" }) }),
      }),
    );
    expect(result.status).toBe("warn");
    expect(result.issues[0]?.code).toBe("NO_RUNNER_CONFIG");
  });

  it("test_signals: vitest config + tests + coverage dep → pass with note", async () => {
    const result = await runTestSignals(
      buildCheckContext({
        trees: [
          { path: "tests/foo.test.ts", type: "blob" as const },
          { path: "vitest.config.ts", type: "blob" as const },
        ],
        tarball: textTarball({
          "package.json": JSON.stringify({ name: "x", devDependencies: { "@vitest/coverage-v8": "^2.0.0" } }),
          "vitest.config.ts": "export default {}\n",
        }),
      }),
    );
    expect(result.status).toBe("pass");
    expect(result.metrics.runners).toContain("vitest");
    expect(result.metrics.coverage_configured).toBe(true);
    expect(result.notes).toContain("coverage_configured");
  });

  it("license_validity: SPDX line → exact match", async () => {
    const result = await runLicenseValidity(
      buildCheckContext({
        trees: [{ path: "LICENSE", type: "blob" as const }],
        tarball: textTarball({
          "LICENSE": "# License\nSPDX-License-Identifier: Apache-2.0\n",
        }),
      }),
    );
    expect(result.status).toBe("pass");
    expect(result.metrics.spdx).toBe("Apache-2.0");
    expect(result.metrics.detected_via).toBe("spdx");
  });

  it("license_validity: signature heuristic fallback", async () => {
    const result = await runLicenseValidity(
      buildCheckContext({
        trees: [{ path: "COPYING", type: "blob" as const }],
        tarball: textTarball({
          "COPYING": "Permission is hereby granted, free of charge, to any person obtaining a copy.\n",
        }),
      }),
    );
    expect(result.status).toBe("pass");
    expect(result.metrics.spdx).toBe("MIT");
    expect(result.metrics.detected_via).toBe("heuristic");
  });

  it("license_validity: missing license → LICENSE_MISSING", async () => {
    const result = await runLicenseValidity(
      buildCheckContext({
        trees: [{ path: "src/index.ts", type: "blob" as const }],
        tarball: textTarball({ "package.json": JSON.stringify({ name: "x" }) }),
      }),
    );
    expect(result.status).toBe("fail");
    expect(result.issues[0]?.code).toBe("LICENSE_MISSING");
    expect(result.metrics.detected_via).toBe("none");
  });

  it("license_validity: unrecognized file → LICENSE_UNRECOGNIZED", async () => {
    const result = await runLicenseValidity(
      buildCheckContext({
        trees: [{ path: "LICENSE.custom", type: "blob" as const }],
        tarball: textTarball({ "LICENSE.custom": "This is my personal license, do whatever.\n" }),
      }),
    );
    expect(result.status).toBe("warn");
    expect(result.issues[0]?.code).toBe("LICENSE_UNRECOGNIZED");
    expect(result.issues[0]?.subject).toBe("LICENSE.custom");
  });

  it("commit_freshness severity bands (30/90/180d)", async () => {
    const run = (days: number) =>
      runCommitFreshness(
        buildCheckContext({ trees: [], tarball: null, latestCommitDate: new Date(NOW - days * 86_400_000).toISOString() }, NOW),
      );
    expect((await run(10)).status).toBe("pass");
    expect((await run(45)).issues[0]?.code).toBe("COMMIT_LAG");
    expect((await run(45)).issues[0]?.severity).toBe("low");
    expect((await run(120)).issues[0]?.code).toBe("REPO_DORMANT");
    expect((await run(120)).issues[0]?.severity).toBe("medium");
    expect((await run(365)).issues[0]?.code).toBe("REPO_DORMANT");
    expect((await run(365)).issues[0]?.severity).toBe("high");
    expect((await run(365)).status).toBe("fail");
  });

  it("commit_freshness emits no author identities (PII rule)", async () => {
    const result = await runCommitFreshness(
      buildCheckContext(
        { trees: [], tarball: null, latestCommitDate: new Date(NOW - 5 * 86_400_000).toISOString() },
        NOW,
      ),
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("author");
    expect(serialized).not.toContain("email");
    expect(serialized).not.toContain("login");
  });

  it("large_files severity bands and cap", async () => {
    const trees = [
      { path: "a.bin", type: "blob" as const, size: 600 * 1024 },
      { path: "b.bin", type: "blob" as const, size: 3 * 1024 * 1024 },
      { path: "c.bin", type: "blob" as const, size: 15 * 1024 * 1024 },
      { path: "ok.ts", type: "blob" as const, size: 100 },
    ];
    const result = await runLargeFiles(buildCheckContext({ trees, tarball: null }));
    expect(result.metrics.count).toBe(3);
    expect(result.metrics.largest_bytes).toBe(15 * 1024 * 1024);
    const byCode = Object.fromEntries(result.issues.map((i) => [i.subject, i.severity]));
    expect(byCode["a.bin"]).toBe("low");
    expect(byCode["b.bin"]).toBe("medium");
    expect(byCode["c.bin"]).toBe("high");
    expect(result.status).toBe("fail");
  });

  it("outdated_deps classifies gaps and aggregates majors", async () => {
    const tarball = textTarball({
      "package.json": JSON.stringify({
        name: "x",
        license: "MIT",
        dependencies: { react: "^18.0.0", vue: "^3.0.0", svelte: "^4.0.0", lodash: "^4.17.0", axios: "^1.0.0" },
      }),
      "package-lock.json": JSON.stringify({
        packages: {
          "node_modules/react": { version: "18.0.0" },
          "node_modules/vue": { version: "3.0.0" },
          "node_modules/svelte": { version: "4.0.0" },
          "node_modules/lodash": { version: "4.17.0" },
          "node_modules/axios": { version: "1.0.0" },
        },
      }),
    });
    const result = await runOutdatedDeps(
      buildCheckContext(
        {
          trees: [],
          tarball,
          registry: {
            react: { latest: "19.0.0" }, // major
            vue: { latest: "4.0.0" }, // major
            svelte: { latest: "5.0.0" }, // major
            lodash: { latest: "4.18.0" }, // minor
            axios: { latest: "1.7.9" }, // minor
          },
        },
        NOW,
      ),
    );
    expect(result.metrics.outdated_major).toBe(3);
    expect(result.metrics.outdated_minor).toBe(2);
    expect(result.issues[0]?.code).toBe("DEPS_MAJORS_AHEAD");
    expect(result.issues[0]?.severity).toBe("high");
    expect(result.status).toBe("fail");
    // PII/degradation: subject is package names only.
    expect(result.issues[0]?.subject.split(",").length).toBeLessThanOrEqual(5);
  });
});
