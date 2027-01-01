import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { llmSummarySchema } from "@/server/llm/summary";
import { llmPayloadSchema } from "@/server/llm/payload";

/**
 * Captured real-LLM fixture (release-plan M3, capture script
 * scripts/capture-llm-fixture.mjs): the recorded meta-llama/llama-3.3-70b
 * response must validate against the offline contract forever after. This
 * pins the summary stage to observed model behavior without any network.
 */
interface Capture {
  captured_at: string;
  model: string;
  payload: unknown;
  response_content: string;
  validated_summary: unknown | null;
  calls_used: number;
}

describe("captured LLM fixture (real OpenRouter call, 2027-01-01)", () => {
  const capture = JSON.parse(
    readFileSync(new URL("../../fixtures/llm-capture.json", import.meta.url), "utf8"),
  ) as Capture;

  it("fixture exists and records a validated exchange", () => {
    expect(capture.validated_summary).not.toBeNull();
    expect(capture.calls_used).toBeGreaterThanOrEqual(1);
    expect(capture.model).toBe("meta-llama/llama-3.3-70b-instruct");
  });

  it("the request payload matches the LLM payload contract", () => {
    expect(() => llmPayloadSchema.parse(capture.payload)).not.toThrow();
  });

  it("the raw response_content validates through llmSummarySchema", () => {
    const cleaned = capture.response_content
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    const parsed = JSON.parse(cleaned);
    const result = llmSummarySchema.safeParse(parsed);
    expect(result.success).toBe(true);
  });

  it("the validated summary contains no active content and stays within caps", () => {
    const summary = llmSummarySchema.parse(capture.validated_summary);
    expect(summary.summary_md.length).toBeLessThanOrEqual(4000);
    expect(summary.top_issues.length).toBeLessThanOrEqual(5);
    expect(summary.top_wins.length).toBeLessThanOrEqual(3);
    expect(summary.summary_md).not.toMatch(/<script|javascript:/i);
    // No secrets leaked into the fixture itself.
    expect(JSON.stringify(capture)).not.toMatch(/sk-or-/);
  });
});
