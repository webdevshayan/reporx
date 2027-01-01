import { describe, it, expect } from "vitest";
import { OpenRouterClient } from "@/server/llm/client";
import { buildFallbackSummary, llmSummarySchema } from "@/server/llm/summary";
import { buildLlmPayload } from "@/server/llm/payload";
import { computeHealthScore } from "@/lib/scoring";
import type { CheckResult } from "@/server/checks/types";

/**
 * LLM contract tests (release-plan M3.2, M3.7): malformed model output →
 * validated fallback; LLM failure is never a hard dependency.
 */

function makeChecks(): CheckResult[] {
  return [
    {
      check_id: "dependency_audit",
      status: "fail",
      score: 65,
      metrics: { ecosystem: "npm", advisories: { critical: 1, high: 0, moderate: 0, low: 0 }, fix_available: 1, source: "bundled" },
      issues: [
        { severity: "critical", code: "ADVISORY", subject: "minimist@1.2.2", message: "Known advisory affects installed version. Fixed in 1.2.3." },
      ],
      notes: [],
      duration_ms: 5,
    },
    {
      check_id: "secret_scan",
      status: "fail",
      score: 75,
      metrics: { findings: 1, by_rule: { aws_access_key: 1 }, files_scanned: 42 },
      issues: [{ severity: "critical", code: "SECRET_FOUND", subject: "aws_access_key @ src/config.ts", message: "Committed credential pattern detected (1 occurrence)." }],
      notes: [],
      duration_ms: 3,
    },
    {
      check_id: "test_signals",
      status: "pass",
      score: 100,
      metrics: { test_files: 12, runners: "vitest", coverage_configured: true },
      issues: [],
      notes: ["coverage_configured"],
      duration_ms: 2,
    },
  ];
}

describe("llmSummarySchema", () => {
  it("accepts a valid summary", () => {
    const valid = {
      summary_md: "## Week\n- **[critical]** minimist advisory",
      top_issues: [{ title: "minimist@1.2.2", detail: "Prototype pollution", severity: "critical", check_id: "dependency_audit" }],
      top_wins: [{ title: "Tests exist", detail: "vitest runner configured" }],
    };
    expect(llmSummarySchema.safeParse(valid).success).toBe(true);
  });

  it("rejects oversized or active-content output", () => {
    expect(llmSummarySchema.safeParse({ summary_md: "<script>alert(1)</script>", top_issues: [], top_wins: [] }).success).toBe(false);
    expect(
      llmSummarySchema.safeParse({ summary_md: "x".repeat(4001), top_issues: [], top_wins: [] }).success,
    ).toBe(false);
    expect(
      llmSummarySchema.safeParse({
        summary_md: "ok",
        top_issues: Array.from({ length: 6 }, () => ({ title: "t", detail: "d", severity: "low", check_id: "x" })),
        top_wins: [],
      }).success,
    ).toBe(false);
  });
});

describe("OpenRouterClient", () => {
  const payload = buildLlmPayload(makeChecks(), { name: "acme/widgets", isPrivate: false }, { start: "2026-12-21", end: "2026-12-27" });

  it("parses valid model output through zod", async () => {
    const good = {
      summary_md: "## Weekly health\n- Dependency advisory present.",
      top_issues: [{ title: "minimist@1.2.2", detail: "Critical advisory", severity: "critical", check_id: "dependency_audit" }],
      top_wins: [],
    };
    const client = new OpenRouterClient({
      baseUrl: "http://mock",
      apiKey: "test",
      model: "test/model",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(good) } }] }), { status: 200 })) as typeof fetch,
    });
    const summary = await client.summarize(payload);
    expect(summary?.top_issues[0]?.title).toBe("minimist@1.2.2");
  });

  it("returns null after two tries on malformed output (fallback is the caller's move)", async () => {
    let calls = 0;
    const client = new OpenRouterClient({
      baseUrl: "http://mock",
      apiKey: "test",
      model: "test/model",
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify({ choices: [{ message: { content: "not json at all" } }] }), { status: 200 });
      }) as typeof fetch,
    });
    const summary = await client.summarize(payload);
    expect(summary).toBeNull();
    expect(calls).toBe(2); // CAPS.llmTries
  });

  it("returns null on network failure without throwing", async () => {
    const client = new OpenRouterClient({
      baseUrl: "http://127.0.0.1:9",
      apiKey: "test",
      model: "test/model",
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    const summary = await client.summarize(payload);
    expect(summary).toBeNull();
  });

  it("strips code fences the model may add", async () => {
    const good = { summary_md: "ok", top_issues: [], top_wins: [] };
    const client = new OpenRouterClient({
      baseUrl: "http://mock",
      apiKey: "test",
      model: "test/model",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "```json\n" + JSON.stringify(good) + "\n```" } }] }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect((await client.summarize(payload))?.summary_md).toBe("ok");
  });
});

describe("deterministic fallback summary (checks.md §13)", () => {
  it("assembles template-only text from metrics; top_issues are verbatim check issues", () => {
    const checks = makeChecks();
    const score = computeHealthScore(checks);
    const fallback = buildFallbackSummary(checks, score);
    const revalidated = llmSummarySchema.safeParse(fallback);
    expect(revalidated.success).toBe(true);
    expect(fallback.summary_md).toContain("Weekly health");
    expect(fallback.top_issues).toHaveLength(2); // two critical issues, severity-ordered
    expect(fallback.top_issues[0]?.title).toBe("minimist@1.2.2");
    expect(fallback.top_wins).toHaveLength(1); // test_signals passed
    expect(fallback.top_wins[0]?.title).toContain("Test signals");
  });

  it("never contains model output (template-only, deterministic)", () => {
    const checks = makeChecks();
    const a = buildFallbackSummary(checks, 60);
    const b = buildFallbackSummary(checks, 60);
    expect(a).toEqual(b);
    expect(a.summary_md).not.toMatch(/as an AI|language model/i);
  });
});
