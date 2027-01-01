import "server-only";
import rulesData from "../data/secret-rules.json";
import { extensionOf } from "../caps";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckResult, SecretFinding } from "../types";

/**
 * secret_scan (docs/checks.md §9 + security.md §8): detect committed
 * credentials. Findings are NEVER included raw — the output carries
 * {rule_id, path, count} only. The accumulator type structurally cannot hold
 * matched values, snippets, or line numbers.
 */

interface SecretRule {
  id: string;
  pattern: string;
  docs_sensitive: boolean;
  entropy?: number;
  min_length?: number;
  group?: number;
  only_ext?: string;
  flags?: string;
}

const RULES = rulesData as SecretRule[];

const ISSUE_ROWS_CAP = 10;

/**
 * Compile-time guarantee (checks.md §9.4): if anyone adds a value/snippet
 * field to SecretFinding, this declaration fails to compile because
 * SECRET_REDactionGuard becomes `never`.
 */
type ForbiddenKey = "value" | "snippet" | "match" | "content" | "line" | "lineNumber" | "context";
type SecretRedactionGuard = Extract<ForbiddenKey, keyof SecretFinding> extends never ? true : never;
const SECRET_ACCUMULATOR_HAS_NO_VALUE_FIELDS: SecretRedactionGuard = true;
void SECRET_ACCUMULATOR_HAS_NO_VALUE_FIELDS;

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let h = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Placeholder allowlist (checks.md §9): placeholder-shaped values are never
 * reported. Applied to the matched VALUE only, before counting — the value
 * itself is discarded immediately.
 */
const PLACEHOLDER_RE =
  /YOUR_API_KEY|CHANGEME|changeme|xxxx+|<[^>]*token[^>]*>|<[^>]*key[^>]*>|example\.com|EXAMPLE|dummy|placeholder|insert[_-]?(your|here)|REPLACE[_-]?ME|000000000000|abcdefgh|ABCDEFGH/i;

export async function runSecretScan(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();

  if (!ctx.tarball) {
    return {
      check_id: "secret_scan",
      status: "skipped",
      score: 100,
      metrics: { findings: 0, by_rule: {}, files_scanned: 0 },
      issues: [],
      notes: ["tarball_unavailable"],
      duration_ms: Date.now() - started,
    };
  }

  const accumulator = new Map<string, SecretFinding>(); // key ruleId|path
  const byRule: Record<string, number> = {};
  let findings = 0;

  for (const file of ctx.tarball.files) {
    const ext = extensionOf(file.path);
    const isDocLike = /^docs(\/|$)/.test(file.path) || ext === "md";
    for (const line of file.text.split("\n")) {
      for (const rule of RULES) {
        // Docs paths: only high-signal vendor rules run; the generic entropy
        // rule is skipped there (checks.md §9 placeholder allowlist).
        if (isDocLike && !rule.docs_sensitive) continue;
        if (rule.only_ext && ext !== rule.only_ext) continue;
        const re = new RegExp(rule.pattern, rule.flags ?? "g");
        let m: RegExpExecArray | null;
        while ((m = re.exec(line)) !== null) {
          re.lastIndex += 0; // zero-length safety
          const value = rule.group !== undefined ? m[rule.group] : m[0];
          if (!value) break;
          if (PLACEHOLDER_RE.test(value)) break;
          if (rule.entropy !== undefined) {
            if (value.length < (rule.min_length ?? 0)) break;
            if (shannonEntropy(value) < rule.entropy) break;
          }
          const key = `${rule.id}|${file.path}`;
          const existing = accumulator.get(key);
          if (existing) {
            existing.count += 1;
          } else {
            accumulator.set(key, { ruleId: rule.id, path: file.path, count: 1 });
          }
          break; // one hit per rule per line is enough to count the group
        }
      }
    }
  }

  for (const finding of accumulator.values()) {
    findings += finding.count;
    byRule[finding.ruleId] = (byRule[finding.ruleId] ?? 0) + finding.count;
  }

  const metrics = {
    findings,
    by_rule: byRule,
    files_scanned: ctx.tarball.files.length,
  };

  const issues: CheckResult["issues"] = [];
  if (findings > 0) {
    // Rows sorted by count desc; capped at 10 in the payload (checks.md §9.2).
    const rows = [...accumulator.values()].sort((a, b) => b.count - a.count);
    const visible = rows.slice(0, ISSUE_ROWS_CAP);
    for (const row of visible) {
      issues.push({
        severity: "critical",
        code: "SECRET_FOUND",
        subject: `${row.ruleId} @ ${row.path}`,
        message: `Committed credential pattern detected (${row.count} occurrence${row.count === 1 ? "" : "s"}). Rotate the credential and purge it from history.`,
      });
    }
    if (rows.length > ISSUE_ROWS_CAP) {
      issues.push({
        severity: "critical",
        code: "SECRET_FOUND_MORE",
        subject: `${rows.length - ISSUE_ROWS_CAP} more files`,
        message: `${rows.length - ISSUE_ROWS_CAP} additional finding groups not individually listed.`,
      });
    }
  }

  return {
    check_id: "secret_scan",
    status: findings > 0 ? "fail" : "pass",
    score: computeCheckScore(
      "secret_scan",
      issues.map(() => 25),
    ),
    metrics,
    issues,
    notes: [],
    duration_ms: Date.now() - started,
  };
}
