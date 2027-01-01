import { describe, it, expect } from "vitest";
import { runChecks } from "@/server/checks/runner";
import { CHECK_ISSUE_CODES, ALL_CHECK_IDS, CHECK_STATUSES } from "@/server/checks/registry";
import { buildCheckContext, textTarball } from "../../helpers/mock-github";

/**
 * Golden schema test (docs/checks.md §2 hard invariants): universal shape,
 * known statuses, issue codes ∈ registry, metrics never carry file contents.
 */

const SIMPLE_TARBALL = textTarball({
  "package.json": JSON.stringify({
    name: "widgets",
    license: "MIT",
    dependencies: { lodash: "^4.17.21" },
    devDependencies: { vitest: "^2.0.0" },
  }),
  "package-lock.json": JSON.stringify({
    packages: {
      "": { name: "widgets" },
      "node_modules/lodash": { version: "4.17.21" },
      "node_modules/vitest": { version: "2.0.5" },
    },
  }),
  "src/index.ts": "export const x = 1;\n",
  "LICENSE": "MIT License\n\nPermission is hereby granted, free of charge, to any person.\n",
});

const SIMPLE_TREES = [
  { path: "package.json", type: "blob" as const, size: 200 },
  { path: "package-lock.json", type: "blob" as const, size: 400 },
  { path: "src/index.ts", type: "blob" as const, size: 20 },
  { path: "LICENSE", type: "blob" as const, size: 64 },
];

describe("universal check-result shape (checks.md §2)", () => {
  it("runChecks emits all 9 checks with the universal shape", async () => {
    const ctx = buildCheckContext({ trees: SIMPLE_TREES, tarball: SIMPLE_TARBALL });
    const out = await runChecks(ctx);
    expect(out.checks).toHaveLength(9);
    expect(out.checks.map((c) => c.check_id)).toEqual(ALL_CHECK_IDS);
    expect(out.engine_version).toBe("1");
    expect(["ok", "too_large", "truncated", "absent"]).toContain(out.tarball_status);
    expect(out.health_score).toBeGreaterThanOrEqual(0);
    expect(out.health_score).toBeLessThanOrEqual(100);
    for (const check of out.checks) {
      expect(CHECK_STATUSES).toContain(check.status);
      expect(typeof check.score).toBe("number");
      expect(check.score).toBeGreaterThanOrEqual(0);
      expect(check.score).toBeLessThanOrEqual(100);
      expect(Array.isArray(check.issues)).toBe(true);
      expect(Array.isArray(check.notes)).toBe(true);
      expect(typeof check.duration_ms).toBe("number");
    }
  });

  it("every issue code appears in the registry table (checks.md §12)", async () => {
    const ctx = buildCheckContext({ trees: SIMPLE_TREES, tarball: SIMPLE_TARBALL });
    const out = await runChecks(ctx);
    for (const check of out.checks) {
      for (const issue of check.issues) {
        expect(CHECK_ISSUE_CODES[check.check_id]).toContain(issue.code);
      }
    }
  });

  it("issues are ordered critical → low", async () => {
    const ctx = buildCheckContext({ trees: SIMPLE_TREES, tarball: SIMPLE_TARBALL });
    const out = await runChecks(ctx);
    const order = { critical: 0, high: 1, medium: 2, low: 3 };
    for (const check of out.checks) {
      for (let i = 1; i < check.issues.length; i++) {
        const prev = order[check.issues[i - 1]?.severity ?? "low"];
        const curr = order[check.issues[i]?.severity ?? "low"];
        expect(prev).toBeLessThanOrEqual(curr);
      }
    }
  });

  it("metrics values are numbers, booleans, strings, null, or Record<string,number> — never file contents", async () => {
    const ctx = buildCheckContext({ trees: SIMPLE_TREES, tarball: SIMPLE_TARBALL });
    const out = await runChecks(ctx);
    for (const check of out.checks) {
      for (const [key, value] of Object.entries(check.metrics)) {
        if (value === null) continue;
        if (typeof value === "object") {
          for (const v of Object.values(value)) expect(typeof v).toBe("number");
        } else {
          expect(["number", "boolean", "string"]).toContain(typeof value);
        }
        expect(key.length).toBeGreaterThan(0);
      }
    }
  });

  it("per-check score matches 100 - min(cap, deductions)", async () => {
    const ctx = buildCheckContext({ trees: SIMPLE_TREES, tarball: SIMPLE_TARBALL });
    const out = await runChecks(ctx);
    const weights = { critical: 25, high: 10, medium: 5, low: 2 };
    const caps: Record<string, number> = {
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
    for (const check of out.checks) {
      const raw = check.issues.reduce((sum, i) => sum + (weights[i.severity] ?? 0), 0);
      expect(check.score).toBe(100 - Math.min(caps[check.check_id] ?? 100, raw));
    }
  });
});
