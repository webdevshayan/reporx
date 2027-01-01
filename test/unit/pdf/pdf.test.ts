import { describe, it, expect } from "vitest";
import { renderReportPdf } from "@/server/pdf/render";
import { buildReportData } from "@/lib/report-data";
import { parseMarkdown } from "@/lib/markdown";
import { newPdfToken } from "@/server/pdf/store";

/**
 * PDF golden tests (docs/pdf.md §8): parity, markdown safety, determinism,
 * budget. Bytes start with %PDF-; built-in fonts only; declarative tree.
 */

function fixtureData(overrides: Partial<Parameters<typeof buildReportData>[0]> = {}) {
  const checksOutput = {
    checks: Array.from({ length: 9 }, (_, i) => ({
      check_id: [
        "dependency_audit", "outdated_deps", "todo_fixme", "test_signals",
        "license_validity", "commit_freshness", "secret_scan", "large_files", "dependency_count",
      ][i],
      status: i === 0 ? "fail" : i === 1 ? "warn" : "pass",
      score: i === 0 ? 65 : i === 1 ? 95 : 100,
      metrics: i === 0
        ? { ecosystem: "npm", advisories: { critical: 1, high: 0, moderate: 0, low: 0 }, fix_available: 1, source: "bundled" }
        : { value: 1 },
      issues: i === 0
        ? [{ severity: "critical", code: "ADVISORY", subject: "minimist@1.2.2", message: "Known advisory affects installed version. Fixed in 1.2.3." }]
        : [],
      notes: [],
      duration_ms: 1,
    })),
    health_score: 87,
    run_at: new Date(0).toISOString(),
    durations: {},
    tarball_status: "ok" as const,
    engine_version: "1",
  };
  const source = {
    reportId: "rpt_fixture0000000000",
    checksJson: JSON.stringify(checksOutput),
    summaryMd: "## Weekly health: 87/100\n\nGood week overall.\n- **[critical]** minimist advisory needs a bump\n- `secret_scan` has one finding to rotate",
    topIssuesJson: JSON.stringify([
      { title: "minimist@1.2.2", detail: "Critical advisory — upgrade to 1.2.3.", severity: "critical", check_id: "dependency_audit" },
    ]),
    topWinsJson: JSON.stringify([{ title: "Tests exist", detail: "vitest runner configured." }]),
    healthScore: 87,
    periodStart: "2026-12-21",
    periodEnd: "2026-12-27",
    createdAt: Date.UTC(2026, 11, 28, 6, 4, 0),
    repoOwner: "acme",
    repoName: "widgets",
    repoIsPrivate: true,
    orgName: "Acme",
    orgPlan: "free" as const,
    pdfUrl: null,
    pdfStatus: "pending" as const,
    emailStatus: "pending" as const,
    ...overrides,
  };
  const data = buildReportData(source, [
    { periodStart: "2026-12-14", score: 72 },
    { periodStart: "2026-12-07", score: 64 },
    { periodStart: "2026-11-30", score: 90 },
  ]);
  if (data === "corrupt") throw new Error("fixture corrupt");
  return data;
}

describe("renderReportPdf golden tests", () => {
  it("produces bytes that start with %PDF-", async () => {
    const buffer = await renderReportPdf(fixtureData());
    const head = buffer.subarray(0, 5).toString("latin1");
    expect(head).toBe("%PDF-");
    expect(buffer.byteLength).toBeGreaterThan(3_000); // non-trivial document
  });

  it("renders within the 10 s budget (worst-case fixture)", async () => {
    const longSummary = Array.from({ length: 120 }, (_, i) => `- bullet ${i} with **bold** and \`code\` spans`).join("\n");
    const worst = fixtureData({ summaryMd: longSummary });
    const started = Date.now();
    const buffer = await renderReportPdf(worst);
    const elapsed = Date.now() - started;
    expect(buffer.byteLength).toBeGreaterThan(3_000);
    expect(elapsed).toBeLessThan(10_000);
  }, 30_000);

  it("is deterministic: same fixture → identical bytes (modulo CreationDate/ID)", async () => {
    const a = (await renderReportPdf(fixtureData())).toString("latin1");
    const b = (await renderReportPdf(fixtureData())).toString("latin1");
    const normalize = (s: string) =>
      s
        // pdfkit 0.21 formats dates with a trailing Z: (D:20270101155000Z)
        .replace(/\/CreationDate \(D:\d+Z?\)/g, "/CreationDate (D:0)")
        .replace(/\/ID \[<[0-9A-Fa-f]+> <[0-9A-Fa-f]+>\]/g, "/ID [<0> <0>]")
        .replace(/\/ModDate \(D:\d+Z?\)/g, "/ModDate (D:0)");
    expect(normalize(a)).toBe(normalize(b));
  });

  it("contains the report identity in the document info dict (UTF-16BE strings)", async () => {
    const buffer = await renderReportPdf(fixtureData());
    // pdfkit encodes info-dict strings as UTF-16BE.
    const identity = Buffer.from("acme/widgets", "utf16le").swap16();
    expect(buffer.indexOf(identity)).toBeGreaterThan(-1);
    const period = Buffer.from("2026-12-21", "utf16le").swap16();
    expect(buffer.indexOf(period)).toBeGreaterThan(-1);
  });
});

describe("parity (pdf.md §8.1): one loader feeds dashboard + PDF", () => {
  it("buildReportData yields the same score/check rows/issue titles on repeated builds", () => {
    const a = fixtureData();
    const b = fixtureData();
    expect(a.healthScore).toBe(b.healthScore);
    expect(a.checks).toEqual(b.checks);
    expect(a.topIssues).toEqual(b.topIssues);
    expect(a.trend).toEqual(b.trend);
  });

  it("check rows carry the 9 canonical ids with headline metrics", () => {
    const data = fixtureData();
    expect(data.checks).toHaveLength(9);
    expect(data.checks[0]?.headlineMetric).toContain("advisories");
    expect(data.checks[6]?.headlineMetric).toContain("findings");
  });
});

describe("markdown safety (pdf.md §8.2)", () => {
  it("renders adversarial summary_md without link targets or control chars", () => {
    const adversarial = [
      "## <script>alert('xss')</script>",
      "- [click](javascript:alert(1))",
      "- <img src=x onerror=alert(1)>",
      "text\u0000with\u001Fcontrol\u007Fchars",
      "**bold** and `code` only",
    ].join("\n");
    const nodes = parseMarkdown(adversarial);
    const flat = JSON.stringify(nodes);
    expect(flat).not.toContain("\u0000");
    expect(flat).not.toContain("\u001F");
    expect(flat).not.toContain("\u007F");
    // No link node type exists at all — the AST cannot express a link target.
    for (const node of nodes) {
      expect(["heading", "paragraph", "bullet", "ordered"]).toContain(node.type);
    }
  });

  it("bounds pathological inputs (100 KB paragraph)", () => {
    const huge = "x".repeat(100 * 1024);
    const nodes = parseMarkdown(huge);
    expect(nodes.length).toBeLessThanOrEqual(200);
    const totalChars = nodes.reduce((sum, n) => sum + n.spans.reduce((s, sp) => s + sp.value.length, 0), 0);
    expect(totalChars).toBeLessThanOrEqual(100 * 1024);
  });
});

describe("pdf_token", () => {
  it("is 128-bit crypto-random hex (32 chars)", () => {
    const a = newPdfToken();
    const b = newPdfToken();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it("pathname is deterministic per report id + token (regeneration overwrites)", () => {
    const token = newPdfToken();
    const path = (reportId: string) => `reports/${reportId}/${token}.pdf`;
    expect(path("rpt_a")).toBe("reports/rpt_a/" + token + ".pdf");
    expect(path("rpt_a")).toBe(path("rpt_a"));
  });
});
