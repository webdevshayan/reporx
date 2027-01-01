import "server-only";
import { z } from "zod";
import { CAPS } from "@/server/checks/caps";
import { computeHealthScore } from "@/lib/scoring";
import type { CheckResult } from "@/server/checks/types";

/**
 * LLM payload builder (docs/checks.md §13, docs/security.md §4): a pure,
 * whitelisted projection of check results. NO pass-through of arbitrary
 * fields — file contents, diffs, matched secrets, line snippets, and author
 * identities have no field to live in. The canary test asserts zero leakage.
 */

const metricValueSchema = z.union([
  z.number(),
  z.boolean(),
  z.string().max(200),
  z.null(),
  z.record(z.string(), z.number()),
]);

export const checkResultProjectionSchema = z.object({
  check_id: z.string(),
  status: z.enum(["pass", "warn", "fail", "error", "skipped"]),
  score: z.number().min(0).max(100),
  metrics: z.record(z.string(), metricValueSchema),
  issues: z.array(
    z.object({
      severity: z.enum(["critical", "high", "medium", "low"]),
      code: z.string(),
      subject: z.string().max(300),
      message: z.string().max(600),
    }),
  ),
});

export const llmPayloadSchema = z.object({
  engine_version: z.string(),
  repo: z.object({ name: z.string(), is_private: z.boolean() }),
  period: z.object({ start: z.string(), end: z.string() }),
  health_score: z.number().min(0).max(100),
  checks: z.array(checkResultProjectionSchema),
});

export type LlmPayload = z.infer<typeof llmPayloadSchema>;

export interface PayloadPeriod {
  start: string;
  end: string;
}

export interface PayloadRepo {
  name: string;
  isPrivate: boolean;
}

/**
 * Project check results into the LLM payload. Only whitelisted fields exist;
 * the Zod schema above validates the output shape exactly (strict test).
 */
export function buildLlmPayload(
  checks: CheckResult[],
  repo: PayloadRepo,
  period: PayloadPeriod,
): LlmPayload {
  const projected = checks.map((check) => ({
    check_id: check.check_id,
    status: check.status,
    score: check.score,
    metrics: check.metrics,
    issues: check.issues.map((issue) => ({
      severity: issue.severity,
      code: issue.code,
      subject: issue.subject.slice(0, 300),
      message: issue.message.slice(0, 600),
    })),
  }));

  const payload: LlmPayload = {
    engine_version: "1",
    repo: { name: repo.name, is_private: repo.isPrivate },
    period: { start: period.start, end: period.end },
    health_score: computeHealthScore(checks),
    checks: projected,
  };

  llmPayloadSchema.parse(payload);
  return payload;
}

export function serializePayload(payload: LlmPayload): string {
  return JSON.stringify(payload);
}

/**
 * Serialized size must stay ≤ 16 KB (checks.md §1.1): trim issue rows
 * lowest-severity-first until under cap.
 */
export function trimPayloadToBudget(payload: LlmPayload): LlmPayload {
  let current = payload;
  const order = { low: 0, medium: 1, high: 2, critical: 3 } as const;
  while (serializePayload(current).length > CAPS.llmPayloadBytes) {
    // Trim issue rows lowest-severity-first (checks.md §1.1) until under cap.
    let targetSeverity: keyof typeof order | null = null;
    let targetCheck = -1;
    let targetIssue = -1;
    for (let checkIndex = 0; checkIndex < current.checks.length; checkIndex++) {
      const issues = current.checks[checkIndex]?.issues ?? [];
      for (let issueIndex = 0; issueIndex < issues.length; issueIndex++) {
        const issue = issues[issueIndex];
        if (!issue) continue;
        const sev = issue.severity;
        if (
          targetSeverity === null ||
          order[sev] < order[targetSeverity]
        ) {
          targetSeverity = sev;
          targetCheck = checkIndex;
          targetIssue = issueIndex;
        }
      }
    }
    if (targetCheck === -1) break;
    const next = {
      ...current,
      checks: current.checks.map((c) => ({ ...c, issues: [...c.issues] })),
    };
    next.checks[targetCheck]?.issues.splice(targetIssue, 1);
    current = next;
  }
  return current;
}
