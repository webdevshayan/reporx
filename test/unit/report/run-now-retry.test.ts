import { describe, it, expect, beforeAll, vi } from "vitest";
import { createTestDb, seedOrg, seedRepo } from "../../helpers/testdb";
import type { TestDb } from "../../helpers/testdb";
import { createSession } from "@/server/auth/session";
import { enqueueAndDrainNow } from "@/server/report/run-now";
import { enqueueReportJob } from "@/server/report/queue";
import { buildTarGz } from "../../helpers/tar-fixture";
import { inProgressPeriod } from "@/lib/period";

/**
 * Fixer-round-2 (production "Run now does nothing"): a FAILED manual job
 * occupies the UNIQUE(repo_id, period_start, manual) slot — ON CONFLICT DO
 * NOTHING then yields enqueued=false and the old code silently returned 200
 * with no report and no retry. Run now must RESET retryable states and drain.
 */
let db: TestDb;
const NOW = Date.UTC(2027, 0, 6, 6, 0, 0); // future vs real clock (wall-budget math uses Date.now()); in-progress week starts 2027-01-05
const USER_PAT = ["ghp_", "R2e3t4r5y6R7u8n9N0o1w2T3o4k5e6n7A8b9"].join("");

let tarball: Buffer;
let llmBody: string;

beforeAll(async () => {
  db = await createTestDb();
  tarball = buildTarGz({
    "package.json": JSON.stringify({ name: "gork", license: "MIT" }),
    "src/index.ts": "export {}\n",
  });
  llmBody = JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ summary_md: "ok", top_issues: [], top_wins: [] }) } }],
  });
});

function happyFetch(): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    void init;
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (href.endsWith("/repos/webdevshayan/gork")) return Response.json({ default_branch: "main", private: false });
    if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
    if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
    if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2027-01-05T00:00:00Z" } } }]);
    if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
    if (href.includes("/chat/completions")) return new Response(llmBody, { status: 200 });
    return new Response("unexpected: " + href, { status: 599 });
  }) as typeof fetch;
}

describe("run-now retries a FAILED job occupying the manual slot", () => {
  it("resets the failed job to pending, drains in-request, and creates the report", async () => {
    const orgId = await seedOrg(db, { name: "RetryOrg", ownerAccountId: 9401 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9401, login: "qa" }, USER_PAT, NOW - 60_000);

    // Seed the exact production state: a FAILED manual job in the slot.
    await enqueueReportJob(orgId, repoId, inProgressPeriod(NOW).start, "manual", NOW - 600_000);
    await db.rawSql(
      `UPDATE report_jobs SET status = 'failed', last_error = 'repo_not_accessible', attempts = 1 WHERE repo_id = ?`,
      [repoId],
    );

    const result = await enqueueAndDrainNow(orgId, repoId, { now: NOW, fetchImpl: happyFetch() });
    expect(result.enqueued).toBe(false); // deduped against the existing slot
    expect(result.drained).toBe(true);
    expect(result.jobStatus).toBe("done");
    expect(result.reportId).toMatch(/^rpt_[0-9a-f]{16}$/);

    const rows = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM reports WHERE repo_id = ?`, [repoId]);
    expect(Number(rows[0]?.c ?? 0)).toBe(1);
    const job = await db.rawSql<{ status: string; last_error: string | null }>(
      `SELECT status, last_error FROM report_jobs WHERE repo_id = ?`,
      [repoId],
    );
    expect(job[0]?.status).toBe("done");
    expect(job[0]?.last_error).toBeNull();
  }, 30_000);

  it("unblocks a DEAD job by clearing attempts (explicit user retry)", async () => {
    const orgId = await seedOrg(db, { name: "DeadRetryOrg", ownerAccountId: 9402 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9402, login: "qa" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, inProgressPeriod(NOW).start, "manual", NOW - 600_000);
    await db.rawSql(
      `UPDATE report_jobs SET status = 'dead', last_error = 'github_auth_failed', attempts = 5 WHERE repo_id = ?`,
      [repoId],
    );

    const result = await enqueueAndDrainNow(orgId, repoId, { now: NOW, fetchImpl: happyFetch() });
    expect(result.drained).toBe(true);
    expect(result.jobStatus).toBe("done");
    const job = await db.rawSql<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM report_jobs WHERE repo_id = ?`,
      [repoId],
    );
    expect(job[0]?.status).toBe("done");
  }, 30_000);

  it("a running job is not double-drained", async () => {
    const orgId = await seedOrg(db, { name: "RunningOrg", ownerAccountId: 9403 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9403, login: "qa" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, inProgressPeriod(NOW).start, "manual", NOW - 1000);
    await db.rawSql(
      `UPDATE report_jobs SET status = 'running', locked_at = ? WHERE repo_id = ?`,
      [NOW - 1000, repoId],
    );

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await enqueueAndDrainNow(orgId, repoId, { now: NOW, fetchImpl: happyFetch() });
    expect(result.jobStatus).toBe("running");
    expect(result.drained).toBe(false);
    const rows = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM reports WHERE repo_id = ?`, [repoId]);
    expect(Number(rows[0]?.c ?? 0)).toBe(0);
    spy.mockRestore();
  });

  it("a pending job with future run_at (backoff) is pulled forward and drained", async () => {
    const orgId = await seedOrg(db, { name: "BackoffOrg", ownerAccountId: 9404 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9404, login: "qa" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, inProgressPeriod(NOW).start, "manual", NOW - 500_000);
    await db.rawSql(
      `UPDATE report_jobs SET status = 'failed', run_at = ? WHERE repo_id = ?`, // backoff scheduled far ahead
      [NOW + 1_800_000, repoId],
    );

    const result = await enqueueAndDrainNow(orgId, repoId, { now: NOW, fetchImpl: happyFetch() });
    expect(result.drained).toBe(true);
  }, 30_000);
});
