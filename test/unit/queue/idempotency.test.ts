import { describe, it, expect, beforeAll } from "vitest";
import { createTestDb, seedOrg, seedRepo } from "../../helpers/testdb";
import type { TestDb } from "../../helpers/testdb";
import { enqueueDueWeekly, enqueueReportJob, claimNextJob, failJob, completeJob, MAX_ATTEMPTS } from "@/server/report/queue";
import { runPipelineJob } from "@/server/report/pipeline";
import { completedPeriod, inProgressPeriod } from "@/lib/period";
import { DryRunSender } from "@/server/email/dry-run";
import { OpenRouterClient } from "@/server/llm/client";
import { RestGitHubClient } from "@/server/github/client";
import { buildTarGz } from "../../helpers/tar-fixture";
import { CAPS } from "@/server/checks/caps";

/**
 * Idempotency + retry semantics (release-plan M5.1, M5.3) + full pipeline
 * E2E with mocked GitHub + mocked LLM (M3.1).
 */
let db: TestDb;
const NOW = Date.UTC(2027, 0, 6, 6, 0, 0); // Wednesday — completed week: 2026-12-28

beforeAll(async () => {
  db = await createTestDb();
});

describe("enqueue dedupe (idempotency layer 1)", () => {
  it("10 concurrent pulses enqueue exactly one job per repo", async () => {
    const orgId = await seedOrg(db, { name: "PulseOrg", ownerAccountId: 7001 });
    const repo1 = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "one", addedAt: Date.UTC(2026, 11, 1) });
    const repo2 = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "two", addedAt: Date.UTC(2026, 11, 1) });
    const results = await Promise.all(Array.from({ length: 10 }, () => enqueueDueWeekly(NOW)));
    const totalEnqueued = results.reduce((sum, r) => sum + r.enqueued, 0);
    expect(results[0]?.period_start).toBe(completedPeriod(NOW).start);
    expect(totalEnqueued).toBe(2); // exactly one job per repo across all pulses
    const rows = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM report_jobs WHERE org_id = ?`, [orgId]);
    expect(Number(rows[0]?.c ?? 0)).toBe(2);
    void repo1;
    void repo2;
  });

  it("running the pulse again changes nothing (snapshot comparison)", async () => {
    const before = await db.rawSql(`SELECT * FROM report_jobs ORDER BY id`);
    const again = await enqueueDueWeekly(NOW);
    expect(again.enqueued).toBe(0);
    expect(again.skipped_existing_job).toBe(2);
    const after = await db.rawSql(`SELECT * FROM report_jobs ORDER BY id`);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before)); // table state unchanged
  });

  it("cron reruns and manual runs never collide (different period + kind)", async () => {
    const orgId = await seedOrg(db, { name: "NoCollide", ownerAccountId: 7002 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "nc", addedAt: Date.UTC(2026, 11, 1) });
    const weekly = await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW);
    const manual = await enqueueReportJob(orgId, repoId, inProgressPeriod(NOW).start, "manual", NOW);
    expect(weekly).toBe(true);
    expect(manual).toBe(true);
    const rows = await db.rawSql<{ kind: string; period_start: string }>(
      `SELECT kind, period_start FROM report_jobs WHERE repo_id = ?`,
      [repoId],
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => `${r.kind}:${r.period_start}`)).size).toBe(2);
  });
});

describe("claim guard (idempotency layer 2)", () => {
  it("10 concurrent claims on one job produce exactly one winner", async () => {
    const orgId = await seedOrg(db, { name: "ClaimOrg", ownerAccountId: 7003 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "claim", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);
    const claims = await Promise.all(Array.from({ length: 10 }, () => claimNextJob(NOW)));
    const winners = claims.filter((c) => c !== null);
    expect(winners).toHaveLength(1);
    const rows = await db.rawSql<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM report_jobs WHERE repo_id = ?`,
      [repoId],
    );
    expect(rows[0]?.status).toBe("running");
    expect(rows[0]?.attempts).toBe(1);
  });

  it("stale running jobs (locked_at older than 10 min) are re-claimable", async () => {
    const orgId = await seedOrg(db, { name: "StaleOrg", ownerAccountId: 7004 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "stale", addedAt: Date.UTC(2026, 11, 1) });
    const jobId = `job_stale0000000000000`;
    await db.rawSql(
      `INSERT INTO report_jobs (id, org_id, repo_id, period_start, kind, status, attempts, run_at, locked_at, created_at)
       VALUES (?, ?, ?, ?, 'weekly', 'running', 1, ?, ?, ?)`,
      [jobId, orgId, repoId, completedPeriod(NOW).start, NOW - 1000, NOW - CAPS.staleLockMs - 1000, NOW - 3600_000],
    );
    const claimed = await claimNextJob(NOW);
    expect(claimed?.id).toBe(jobId);
    expect(claimed?.attempts).toBe(2); // attempts++ on re-claim
  });
});

describe("retry semantics (release-plan M5.3)", () => {
  it("injected failure → failed, attempts counted, backoff set; 5 failures → dead", async () => {
    const orgId = await seedOrg(db, { name: "RetryOrg", ownerAccountId: 7005 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "retry", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 2000);
    const job = await claimNextJob(NOW);
    expect(job).not.toBeNull();
    const attempts = job!.attempts;
    expect(attempts).toBe(1);

    let currentAttempts = attempts;
    let outcome: "failed" | "dead" = "failed";
    let lastRunAt = 0;
    for (let i = attempts; i <= MAX_ATTEMPTS; i++) {
      outcome = await failJob(job!.id, "injected_failure", currentAttempts, NOW);
      const rows = await db.rawSql<{ status: string; run_at: number }>(`SELECT status, run_at FROM report_jobs WHERE id = ?`, [job!.id]);
      lastRunAt = rows[0]?.run_at ?? 0;
      if (outcome === "dead") break;
      expect(rows[0]?.status).toBe("failed");
      expect(lastRunAt).toBeGreaterThan(NOW); // backoff scheduled
      currentAttempts += 1;
    }
    expect(outcome).toBe("dead"); // 5th failure → dead
    const rows = await db.rawSql<{ status: string }>(`SELECT status FROM report_jobs WHERE id = ?`, [job!.id]);
    expect(rows[0]?.status).toBe("dead");
  });

  it("a dead job blocks the pulse from re-enqueueing (dead_blocked counted)", async () => {
    const result = await enqueueDueWeekly(NOW + 1000);
    expect(result.dead_blocked).toBeGreaterThanOrEqual(1);
    expect(result.enqueued).toBe(0); // nothing new for the dead repo's period
  });

  it("completeJob resets the row to done", async () => {
    const orgId = await seedOrg(db, { name: "DoneOrg", ownerAccountId: 7006 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "done", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW);
    const job = await claimNextJob(NOW);
    await completeJob(job!.id, NOW);
    const rows = await db.rawSql<{ status: string }>(`SELECT status FROM report_jobs WHERE id = ?`, [job!.id]);
    expect(rows[0]?.status).toBe("done");
  });
});

describe("full pipeline E2E (mocked GitHub + mocked LLM → report row)", () => {
  it("completes: checks → summary → PDF → report row → dry-run email (M3.1, M5.5)", async () => {
    const orgId = await seedOrg(db, { name: "E2EOrg", ownerAccountId: 8001, plan: "free" });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "e2e", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 3000);

    const tarball = buildTarGz({
      "package.json": JSON.stringify({
        name: "widgets",
        license: "MIT",
        dependencies: { lodash: "^4.17.20" },
        devDependencies: { vitest: "^2.0.0" },
      }),
      "package-lock.json": JSON.stringify({
        packages: { "node_modules/lodash": { version: "4.17.20" }, "node_modules/vitest": { version: "2.0.5" } },
      }),
      "src/index.ts": "// TODO: tighten exports\nexport const x = 1;\n",
      "tests/unit.test.ts": 'it("works", () => {});\n',
      "LICENSE": "MIT License\n\nPermission is hereby granted, free of charge.\n",
    });

    const llmSummary = {
      summary_md: "## Weekly health\n- One advisory to address.\n- Tests and license look good.",
      top_issues: [{ title: "lodash@4.17.20", detail: "Advisory fixed in 4.17.21.", severity: "high", check_id: "dependency_audit" }],
      top_wins: [{ title: "Tests present", detail: "vitest configured." }],
    };

    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.startsWith("https://api.github.com/repos/acme/e2e") && href.endsWith("/repos/acme/e2e")) {
        return Response.json({ default_branch: "main", private: false });
      }
      if (href.includes("/git/trees/main")) {
        return Response.json({
          tree: [
            { path: "package.json", type: "blob", size: 200 },
            { path: "package-lock.json", type: "blob", size: 300 },
            { path: "src/index.ts", type: "blob", size: 40 },
            { path: "tests/unit.test.ts", type: "blob", size: 30 },
            { path: "LICENSE", type: "blob", size: 50 },
          ],
        });
      }
      if (href.includes("/tarball/main")) {
        return new Response(new Uint8Array(tarball), {
          status: 200,
          headers: { "content-type": "application/x-gzip" },
        });
      }
      if (href.includes("/commits?sha=main")) {
        return Response.json([{ commit: { committer: { date: "2026-12-27T12:00:00Z" } } }]);
      }
      if (href.startsWith("https://api.github.com/users/")) {
        return Response.json({ email: "owner@example.com", login: "acme" });
      }
      if (href.includes("openrouter.ai") || href.includes("/chat/completions")) {
        return Response.json({ choices: [{ message: { content: JSON.stringify(llmSummary) } }] }, { status: 200 });
      }
      return new Response("unexpected fetch: " + href, { status: 599 });
    }) as typeof fetch;

    const result = await runPipelineJob({
      githubToken: async () => "test-operator-token",
      llm: new OpenRouterClient({ baseUrl: "https://mock-llm.invalid/api/v1", apiKey: "test", model: "test", fetchImpl: mockFetch }),
      sender: new DryRunSender(),
      fetchImpl: mockFetch,
      now: NOW,
    });

    expect(result.status).toBe("done");
    expect(result.reportId).toMatch(/^rpt_[0-9a-f]{16}$/);

    const reports = await db.rawSql<{
      id: string;
      repo_id: string;
      period_start: string;
      health_score: number;
      email_status: string;
      pdf_status: string;
      summary_md: string;
      checks_json: string;
      pdf_token: string | null;
    }>(`SELECT * FROM reports WHERE repo_id = ?`, [repoId]);
    // Exactly ONE report row (idempotency layer 3).
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.period_start).toBe(completedPeriod(NOW).start);
    expect(report.health_score).toBeGreaterThan(0);
    expect(report.email_status).toBe("dry-run"); // no network; honest state
    expect(report.pdf_status).toBe("skipped"); // no BLOB token in tests — honest skip
    expect(report.pdf_token).toMatch(/^[0-9a-f]{32}$/);
    expect(report.summary_md).toContain("Weekly health");

    // checks_json parses to the universal shape with all 9 checks.
    const checks = JSON.parse(report.checks_json) as { checks: Array<{ check_id: string }>; health_score: number };
    expect(checks.checks).toHaveLength(9);
    expect(checks.health_score).toBe(report.health_score);

    // Job row done.
    const jobs = await db.rawSql<{ status: string; stage: string | null }>(`SELECT status, stage FROM report_jobs WHERE repo_id = ?`, [repoId]);
    expect(jobs[0]?.status).toBe("done");

    // Idempotent rerun of the pulse: report already exists → skip.
    const pulse = await enqueueDueWeekly(NOW + 2000);
    expect(pulse.skipped_existing_report).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("LLM unreachable → pipeline completes with the deterministic fallback (M3.7)", async () => {
    const orgId = await seedOrg(db, { name: "FallbackOrg", ownerAccountId: 8002 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "fallback", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 3000);

    const tarball = buildTarGz({
      "package.json": JSON.stringify({ name: "fb", license: "MIT", dependencies: { react: "^18.0.0" } }),
      "package-lock.json": JSON.stringify({ packages: { "node_modules/react": { version: "18.2.0" } } }),
      "src/index.ts": "export {}\n",
    });
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.endsWith("/repos/acme/fallback")) return Response.json({ default_branch: "main", private: true });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2026-12-27T00:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      throw new Error("LLM unreachable"); // LLM path always fails
    }) as typeof fetch;

    const result = await runPipelineJob({
      githubToken: async () => "t",
      llm: new OpenRouterClient({ baseUrl: "http://127.0.0.1:9", apiKey: "x", model: "m", fetchImpl: mockFetch }),
      sender: new DryRunSender(),
      fetchImpl: mockFetch,
      now: NOW,
    });
    expect(result.status).toBe("done");
    const rows = await db.rawSql<{ summary_md: string; email_status: string }>(`SELECT summary_md, email_status FROM reports WHERE repo_id = ?`, [repoId]);
    expect(rows[0]?.summary_md).toContain("Weekly health"); // fallback template
    // Owner has no public email → DryRun contract (docs/api.md §5) still
    // records 'dry-run' with a non-routable placeholder recipient.
    expect(rows[0]?.email_status).toBe("dry-run");
  }, 30_000);

  it("two concurrent drains on one job produce exactly one report row (M5.1)", async () => {
    const orgId = await seedOrg(db, { name: "RaceOrg", ownerAccountId: 8003 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "race", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 3000);

    const tarball = buildTarGz({
      "package.json": JSON.stringify({ name: "race", license: "MIT" }),
      "src/a.ts": "export const a = 1;\n",
    });
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.endsWith("/repos/acme/race")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/a.ts", type: "blob", size: 20 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2026-12-27T00:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: "race@example.com", login: "acme" });
      throw new Error("llm down");
    }) as typeof fetch;

    const deps = {
      githubToken: async () => "t",
      llm: new OpenRouterClient({ baseUrl: "http://127.0.0.1:9", apiKey: "x", model: "m", fetchImpl: mockFetch }),
      sender: new DryRunSender(),
      fetchImpl: mockFetch,
      now: NOW,
    };
    await Promise.all([runPipelineJob(deps), runPipelineJob({ ...deps, now: NOW + 1 })]);
    // Second run may find no claimable job (already done) → claimed 0.
    const rows = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM reports WHERE repo_id = ?`, [repoId]);
    expect(Number(rows[0]?.c ?? 0)).toBe(1);
    void RestGitHubClient;
  }, 60_000);
});
