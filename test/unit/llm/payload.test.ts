import { describe, it, expect } from "vitest";
import { runChecks } from "@/server/checks/runner";
import { buildLlmPayload, serializePayload, trimPayloadToBudget, llmPayloadSchema } from "@/server/llm/payload";
import { CHECK_ISSUE_CODES } from "@/server/checks/registry";
import { buildCheckContext, textTarball } from "../../helpers/mock-github";

/**
 * LLM payload hygiene (docs/security.md §4, docs/checks.md §13): the payload
 * is structured check metadata ONLY — no code, no file contents, no secrets,
 * no author identities. Canary test plants CANARY-CODE-* strings in every
 * scanned file and asserts zero occurrences in the serialized payload.
 */

// Composed from fragments so this file never holds a token-shaped literal.
const CANARY_AWS = ["AKIA", "1234567890ABCDEF12"].join("");
const CANARY_CODE = "CANARY-CODE-7f3a";

const CANARY_TARBALL = textTarball({
  "package.json": JSON.stringify({
    name: "widgets",
    license: "MIT",
    dependencies: { lodash: "^4.17.20", axios: "^1.5.0" },
    devDependencies: { vitest: "^2.0.0" },
  }),
  "package-lock.json": JSON.stringify({
    packages: {
      "node_modules/lodash": { version: "4.17.20" },
      "node_modules/axios": { version: "1.5.0" },
      "node_modules/vitest": { version: "2.0.5" },
    },
  }),
  "src/one.ts": `// TODO: ${CANARY_CODE} do things\nconst key = "${CANARY_AWS}";\nconst secret = "8f3a9b2c7d1e5f6a9b8c7d3e2f1a4b5c6d8e9f0a1b2c3d4e";\n`,
  "src/two.ts": `/* ${CANARY_CODE} injected */\nconst apiKey = "${CANARY_AWS}";\nfunction leak() { return "CANARY-CODE-7f3a-body"; }\n`,
  "docs/readme.md": `# ${CANARY_CODE} in docs\nAnother ${CANARY_CODE} string.\n`,
  "tests/unit.test.ts": `it("${CANARY_CODE}", () => {});\n`,
});

const CANARY_TREES = [
  { path: "package.json", type: "blob" as const, size: 300 },
  { path: "package-lock.json", type: "blob" as const, size: 500 },
  { path: "src/one.ts", type: "blob" as const, size: 300 },
  { path: "src/two.ts", type: "blob" as const, size: 300 },
  { path: "docs/readme.md", type: "blob" as const, size: 100 },
  { path: "tests/unit.test.ts", type: "blob" as const, size: 60 },
];

describe("LLM payload hygiene (security.md §4)", () => {
  it("canary test: serialized payload contains ZERO canary occurrences", async () => {
    const ctx = buildCheckContext({ trees: CANARY_TREES, tarball: CANARY_TARBALL });
    const out = await runChecks(ctx);
    const payload = buildLlmPayload(out.checks, { name: "acme/widgets", isPrivate: true }, { start: "2026-12-21", end: "2026-12-27" });
    const serialized = serializePayload(payload);
    expect(serialized).not.toContain(CANARY_CODE);
    expect(serialized).not.toContain(CANARY_AWS);
    expect(serialized).not.toContain("8f3a9b2c7d1e5f6a9b8c7d3e2f1a4b5c6d8e9f0a1b2c3d4e");
    // Sanity: the check run itself DID see the canaries (scan works).
    const secretScan = out.checks.find((c) => c.check_id === "secret_scan");
    expect(secretScan?.metrics.findings).toBeGreaterThanOrEqual(2);
    const todo = out.checks.find((c) => c.check_id === "todo_fixme");
    expect(todo?.metrics.total).toBeGreaterThanOrEqual(1);
  });

  it("payload keys match the schema exactly and Zod-validates", async () => {
    const ctx = buildCheckContext({ trees: CANARY_TREES, tarball: CANARY_TARBALL });
    const out = await runChecks(ctx);
    const payload = buildLlmPayload(out.checks, { name: "acme/widgets", isPrivate: true }, { start: "2026-12-21", end: "2026-12-27" });
    const parsed = llmPayloadSchema.parse(payload);
    expect(Object.keys(parsed).sort()).toEqual(
      ["checks", "engine_version", "health_score", "period", "repo"].sort(),
    );
    for (const check of parsed.checks) {
      expect(Object.keys(check).sort()).toEqual(["check_id", "issues", "metrics", "score", "status"].sort());
      for (const issue of check.issues) {
        expect(Object.keys(issue).sort()).toEqual(["code", "message", "severity", "subject"].sort());
      }
    }
  });

  it("payload ≤ 16 KB for the canary fixture", async () => {
    const ctx = buildCheckContext({ trees: CANARY_TREES, tarball: CANARY_TARBALL });
    const out = await runChecks(ctx);
    const payload = buildLlmPayload(out.checks, { name: "acme/widgets", isPrivate: true }, { start: "2026-12-21", end: "2026-12-27" });
    expect(serializePayload(payload).length).toBeLessThanOrEqual(16 * 1024);
  });

  it("every issues[].code ∈ registry (checks.md §12)", async () => {
    const ctx = buildCheckContext({ trees: CANARY_TREES, tarball: CANARY_TARBALL });
    const out = await runChecks(ctx);
    const payload = buildLlmPayload(out.checks, { name: "acme/widgets", isPrivate: true }, { start: "2026-12-21", end: "2026-12-27" });
    for (const check of payload.checks) {
      for (const issue of check.issues) {
        expect(CHECK_ISSUE_CODES[check.check_id as keyof typeof CHECK_ISSUE_CODES]).toContain(issue.code);
      }
    }
  });

  it("repo object carries name + visibility only", async () => {
    const ctx = buildCheckContext({ trees: CANARY_TREES, tarball: CANARY_TARBALL });
    const out = await runChecks(ctx);
    const payload = buildLlmPayload(out.checks, { name: "acme/widgets", isPrivate: true }, { start: "2026-12-21", end: "2026-12-27" });
    expect(Object.keys(payload.repo).sort()).toEqual(["is_private", "name"]);
  });

  it("trimPayloadToBudget trims lowest-severity issues first under a forced cap", () => {
    const bigIssues = Array.from({ length: 400 }, (_, i) => ({
      severity: (i % 2 === 0 ? "low" : "critical") as "low" | "critical",
      code: "ADVISORY",
      subject: `pkg-${i}@1.0.0-with-a-very-long-identifier-to-blow-up-the-payload-size-quickly-${i}`,
      message: "Known advisory affects installed version. Fixed in 9.9.9. Padding to exceed the budget cap quickly.",
    }));
    const payload = buildLlmPayload(
      [
        {
          check_id: "dependency_audit",
          status: "fail",
          score: 0,
          metrics: { ecosystem: "npm" },
          issues: bigIssues,
          notes: [],
          duration_ms: 1,
        },
      ],
      { name: "acme/widgets", isPrivate: true },
      { start: "2026-12-21", end: "2026-12-27" },
    );
    expect(serializePayload(payload).length).toBeGreaterThan(16 * 1024);
    const trimmed = trimPayloadToBudget(payload);
    expect(serializePayload(trimmed).length).toBeLessThanOrEqual(16 * 1024);
    // Critical rows survive; low rows go first.
    const remaining = trimmed.checks[0]?.issues ?? [];
    const lows = remaining.filter((i) => i.severity === "low");
    expect(lows.length).toBe(0);
    expect(remaining.length).toBeGreaterThan(0);
  });
});
