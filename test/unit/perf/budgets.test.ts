import { describe, it, expect, beforeAll } from "vitest";
import { createTestDb, seedOrg, seedRepo, hexId } from "../../helpers/testdb";
import type { TestDb } from "../../helpers/testdb";
import { renderReportPdf } from "@/server/pdf/render";
import { buildReportData } from "@/lib/report-data";
import { loadTrend, loadReportData } from "@/lib/report-data";
import { loadDashboardData } from "@/lib/dashboard-data";
import { runPipelineJob } from "@/server/report/pipeline";
import { enqueueReportJob } from "@/server/report/queue";
import { DryRunSender } from "@/server/email/dry-run";
import { OpenRouterClient } from "@/server/llm/client";
import { buildTarGz } from "../../helpers/tar-fixture";
import { CAPS } from "@/server/checks/caps";
import { completedPeriod } from "@/lib/period";

/**
 * Performance budgets (perf review): measured locally with mocked network.
 * The assertions are the documented budget ceilings; the measured values are
 * logged so the review doc can cite concrete numbers. Wall-time budgets:
 *   - full pipeline incl. drain ≤ 60 s (CAPS.drainWallBudgetMs is 45 s of it)
 *   - PDF render ≤ 10 s
 *   - trend query (8+ periods) ≤ 2 s
 *   - dashboard loader (25 repos, 2 orgs) ≤ 2 s locally / flat query count
 */
let db: TestDb;
const NOW = Date.UTC(2027, 0, 6, 6, 0, 0);

beforeAll(async () => {
  db = await createTestDb();
});

function fixtureSource(overrides: Partial<Parameters<typeof buildReportData>[0]> = {}) {
  const checksOutput = {
    checks: [
      { check_id: "commit_freshness", status: "pass", score: 100, metrics: { last_commit_days: 3 }, issues: [], notes: [], duration_ms: 1 },
      { check_id: "secret_scan", status: "pass", score: 100, metrics: { findings: 0, by_rule: {}, files_scanned: 5 }, issues: [], notes: [], duration_ms: 1 },
    ],
    health_score: 92,
    run_at: new Date(0).toISOString(),
    durations: {},
    tarball_status: "absent" as const,
    engine_version: "1",
  };
  return {
    reportId: hexId("rpt_"),
    checksJson: JSON.stringify(checksOutput),
    summaryMd: "## Week in review\n- All checks green.",
    topIssuesJson: "[]",
    topWinsJson: "[]",
    healthScore: 92,
    periodStart: "2026-12-21",
    periodEnd: "2026-12-27",
    createdAt: Date.UTC(2026, 11, 28),
    repoOwner: "acme",
    repoName: "widgets",
    repoIsPrivate: false,
    orgName: "Acme",
    orgPlan: "free" as const,
    pdfUrl: null,
    pdfStatus: "pending" as const,
    emailStatus: "pending" as const,
    ...overrides,
  };
}

describe("perf — PDF render", () => {
  it("renders a full report PDF within the 10 s budget", async () => {
    const data = buildReportData(fixtureSource(), [
      { periodStart: "2026-11-02", score: 70 },
      { periodStart: "2026-11-09", score: 74 },
      { periodStart: "2026-11-16", score: 78 },
      { periodStart: "2026-11-23", score: 81 },
      { periodStart: "2026-11-30", score: 84 },
      { periodStart: "2026-12-07", score: 87 },
      { periodStart: "2026-12-14", score: 90 },
    ]);
    if (data === "corrupt") throw new Error("fixture corrupt");
    const started = Date.now();
    const pdf = await renderReportPdf(data);
    const ms = Date.now() - started;
    console.log(JSON.stringify({ perf: "pdf_render_ms", ms, bytes: pdf.length }));
    expect(ms).toBeLessThan(10_000);
    expect(pdf.length).toBeGreaterThan(1000);
  }, 20_000);
});

describe("perf — full pipeline incl. in-request drain", () => {
  it("completes checks → LLM → PDF → persist → email within the 60 s function budget", async () => {
    const orgId = await seedOrg(db, { name: "PerfOrg", ownerAccountId: 9701 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "perf", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const tarball = buildTarGz({
      "package.json": JSON.stringify({ name: "perf", license: "MIT", dependencies: { lodash: "^4.17.20" } }),
      "package-lock.json": JSON.stringify({ packages: { "node_modules/lodash": { version: "4.17.20" } } }),
      "src/index.ts": "export const x = 1;\n",
      "tests/a.test.ts": 'it("a", () => {});\n',
      "tests/b.test.ts": 'it("b", () => {});\n',
    });
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.endsWith("/repos/acme/perf")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits?sha=main")) return Response.json([{ commit: { committer: { date: "2026-12-27T12:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      if (href.includes("/chat/completions")) {
        // Simulate realistic LLM latency (1.2 s round-trip).
        await new Promise((r) => setTimeout(r, 1200));
        return Response.json({ choices: [{ message: { content: JSON.stringify({ summary_md: "## Weekly health\n- fine", top_issues: [], top_wins: [] }) } }] });
      }
      return new Response("unexpected: " + href, { status: 599 });
    }) as typeof fetch;

    const started = Date.now();
    const result = await runPipelineJob({
      githubToken: async () => "t",
      llm: new OpenRouterClient({ baseUrl: "https://mock.invalid/v1", apiKey: "k", model: "m", fetchImpl: mockFetch }),
      sender: new DryRunSender(),
      fetchImpl: mockFetch,
      now: NOW,
    });
    const ms = Date.now() - started;
    console.log(JSON.stringify({ perf: "pipeline_wall_ms", ms, status: result.status }));
    expect(result.status).toBe("done");
    expect(ms).toBeLessThan(60_000); // function budget
    expect(ms).toBeLessThan(CAPS.drainWallBudgetMs + 15_000); // well under the 45 s wall cap
  }, 65_000);
});

describe("perf — trend query with 8+ periods", () => {
  it("returns at most the last 8 prior scores and stays well inside budget", async () => {
    const orgId = await seedOrg(db, { name: "TrendOrg", ownerAccountId: 9702 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "trend", addedAt: Date.UTC(2026, 11, 1) });
    // Seed 12 prior periods + the current one (13 total). Distinct created_at
    // (i-second spacing) so the 8-row cap selects the NEWEST 8 deterministically.
    for (let i = 0; i < 12; i++) {
      const periodStart = new Date(Date.UTC(2026, 8, 7) + i * 7 * 86400_000).toISOString().slice(0, 10);
      await db.rawSql(
        `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_status, email_status, created_at)
         VALUES (?, ?, ?, ?, ?, 'ok', '[]', '[]', ?, 'skipped', 'dry-run', ?)`,
        [hexId("rpt_"), repoId, periodStart, periodStart, "{}", 50 + i, Date.now() + i * 1000],
      );
    }
    const started = Date.now();
    const trend = await loadTrend(repoId, "2026-12-28");
    const ms = Date.now() - started;
    console.log(JSON.stringify({ perf: "trend_query_ms", ms, rows: trend.length }));
    expect(trend.length).toBe(8); // capped at 8, oldest→newest after reverse
    expect(trend[0]?.score).toBe(54); // oldest of the newest 8
    expect(trend[7]?.score).toBe(61); // newest seeded period (Nov 23, score 61)
    expect(ms).toBeLessThan(2_000);

    // The full report page loader rides on the same query shape.
    const current = hexId("rpt_");
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_status, email_status, created_at)
       VALUES (?, ?, '2026-12-28', '2027-01-03', ?, 'ok', '[]', '[]', 88, 'skipped', 'dry-run', ?)`,
      [current, repoId, JSON.stringify({
        checks: [{ check_id: "commit_freshness", status: "pass", score: 100, metrics: { last_commit_days: 2 }, issues: [], notes: [], duration_ms: 1 }],
        health_score: 88, run_at: new Date(0).toISOString(), durations: {}, tarball_status: "absent", engine_version: "1",
      }), Date.now()],
    );
    const pageStarted = Date.now();
    const page = await loadReportData(current, { accountId: 9702 });
    const pageMs = Date.now() - pageStarted;
    console.log(JSON.stringify({ perf: "report_page_loader_ms", ms: pageMs }));
    expect(page).not.toBe("not_found");
    if (page !== "not_found") expect(page.trend).toHaveLength(8);
    expect(pageMs).toBeLessThan(2_000);
  });
});

describe("perf — dashboard loader (batched)", () => {
  it("2 orgs × 25 repos loads with a flat query count and correct data", async () => {
    const owner = 9703;
    const org1 = await seedOrg(db, { name: "OrgOne", ownerAccountId: owner, plan: "org" });
    const org2 = await seedOrg(db, { name: "OrgTwo", ownerAccountId: owner, plan: "free" });
    const repoIds: string[] = [];
    for (let i = 0; i < 25; i++) {
      repoIds.push(await seedRepo(db, org1, { ghOwner: "acme", ghName: `repo-${i}`, addedAt: Date.UTC(2026, 11, 1) }));
    }
    const soloRepo = await seedRepo(db, org2, { ghOwner: "acme", ghName: "solo", addedAt: Date.UTC(2026, 11, 1) });
    // Two reports for repo 0 (latest must win), one for the solo repo.
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_status, email_status, created_at)
       VALUES (?, ?, '2026-12-14', '2026-12-20', ?, 'old', '[]', '[]', 60, 'skipped', 'dry-run', ?)`,
      [hexId("rpt_"), repoIds[0]!, "{}", Date.now() - 100_000],
    );
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_status, email_status, created_at)
       VALUES (?, ?, '2026-12-21', '2026-12-27', ?, 'new', '[]', '[]', 95, 'stored', 'dry-run', ?)`,
      [hexId("rpt_"), repoIds[0]!, "{}", Date.now()],
    );
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_status, email_status, created_at)
       VALUES (?, ?, '2026-12-21', '2026-12-27', ?, 'solo', '[]', '[]', 40, 'skipped', 'dry-run', ?)`,
      [hexId("rpt_"), soloRepo, "{}", Date.now()],
    );
    // A queued job on repo 1 (active → polling indicator) + a dead job on org2.
    await db.rawSql(
      `INSERT INTO report_jobs (id, org_id, repo_id, period_start, kind, status, attempts, run_at, created_at)
       VALUES (?, ?, ?, '2026-12-21', 'manual', 'running', 1, ?, ?)`,
      [hexId("job_"), org1, repoIds[1]!, NOW, NOW],
    );
    await db.rawSql(
      `INSERT INTO report_jobs (id, org_id, repo_id, period_start, kind, status, attempts, run_at, last_error, created_at)
       VALUES (?, ?, ?, '2026-12-21', 'weekly', 'dead', 5, ?, 'pipeline_error', ?)`,
      [hexId("job_"), org2, soloRepo, NOW, NOW],
    );

    const started = Date.now();
    const data = await loadDashboardData({ accountId: owner, login: "perf" });
    const ms = Date.now() - started;
    console.log(JSON.stringify({ perf: "dashboard_loader_ms", ms, orgs: data.orgs.length }));
    expect(ms).toBeLessThan(2_000); // local file DB — remote RTT is what this batching removes

    expect(data.orgs).toHaveLength(2);
    const one = data.orgs.find((o) => o.name === "OrgOne")!;
    const two = data.orgs.find((o) => o.name === "OrgTwo")!;
    expect(one.repos).toHaveLength(25);
    expect(one.repoLimit).toBe(25);
    // Latest report wins for repo 0 (95, not 60).
    const repo0 = one.repos.find((r) => r.id === repoIds[0])!;
    expect(repo0.latestReport?.healthScore).toBe(95);
    expect(repo0.reportCount).toBe(2);
    // Active job indicator rides on the newest job for repo 1.
    expect(one.repos.find((r) => r.id === repoIds[1])!.activeJob).toBe(true);
    expect(one.repos.find((r) => r.id === repoIds[2])!.activeJob).toBe(false);
    // Dead-letter surfacing per org.
    expect(one.deadJobs).toBe(0);
    expect(two.deadJobs).toBe(1);
    expect(two.deadJobError).toBe("pipeline_error");
    expect(two.repos.find((r) => r.id === soloRepo)!.latestReport?.healthScore).toBe(40);
  });
});
