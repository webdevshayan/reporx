import "server-only";
import { extensionOf } from "../caps";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckResult } from "../types";

/**
 * todo_fixme (docs/checks.md §5): unfinished-work density. Aggregated only —
 * no file paths, no matched lines in output (keeps payload code-free).
 */
const SCAN_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt",
  "swift", "c", "h", "cpp", "hpp", "cs", "php", "vue", "svelte", "sql", "md",
  "yaml", "yml", "toml",
]);

const MARKER_RE = /\b(TODO|FIXME|HACK|XXX)\b/g;

export async function runTodoFixme(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  const byMarker: Record<string, number> = { TODO: 0, FIXME: 0, HACK: 0, XXX: 0 };
  let total = 0;
  let filesWithHits = 0;

  if (ctx.tarball) {
    for (const file of ctx.tarball.files) {
      const ext = extensionOf(file.path);
      if (!SCAN_EXTENSIONS.has(ext)) continue;
      let hits = 0;
      for (const line of file.text.split("\n")) {
        for (const m of line.matchAll(MARKER_RE)) {
          const marker = m[1] ?? "";
          if (!(marker in byMarker)) continue;
          byMarker[marker] = (byMarker[marker] ?? 0) + 1;
          hits += 1;
        }
      }
      total += hits;
      if (hits > 0) filesWithHits += 1;
    }
  } else {
    return {
      check_id: "todo_fixme",
      status: "skipped",
      score: 100,
      metrics: { total: 0, by_marker: byMarker, files_with_hits: 0 },
      issues: [],
      notes: ["tarball_unavailable"],
      duration_ms: Date.now() - started,
    };
  }

  const metrics = {
    total,
    by_marker: byMarker,
    files_with_hits: filesWithHits,
  };

  const issues: CheckResult["issues"] = [];
  if (total > 200) {
    issues.push({
      severity: "medium",
      code: "TODO_DENSITY",
      subject: `${total} markers`,
      message: `High unfinished-work density: ${total} TODO/FIXME markers across ${filesWithHits} files.`,
    });
  } else if (total > 50) {
    issues.push({
      severity: "low",
      code: "TODO_DENSITY",
      subject: `${total} markers`,
      message: `${total} TODO/FIXME markers across ${filesWithHits} files.`,
    });
  }

  return {
    check_id: "todo_fixme",
    status: issues.length > 0 ? (total > 200 ? "fail" : "warn") : "pass",
    score: computeCheckScore(
      "todo_fixme",
      issues.map((i) => ({ medium: 5, low: 2 })[i.severity as "medium" | "low"]),
    ),
    metrics,
    issues,
    notes: [],
    duration_ms: Date.now() - started,
  };
}
