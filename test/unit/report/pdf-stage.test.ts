import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createTestDb, seedOrg, seedRepo } from "../../helpers/testdb";
import type { TestDb } from "../../helpers/testdb";
import { createSession } from "@/server/auth/session";
import { enqueueReportJob } from "@/server/report/queue";
import { runPipelineJob } from "@/server/report/pipeline";
import { enqueueAndDrainNow } from "@/server/report/run-now";
import { completedPeriod } from "@/lib/period";
import { buildTarGz } from "../../helpers/tar-fixture";

/**
 * Fixer round 3: the PDF stage failed silently in production (a v2 platform
 * Blob token is not a Bearer credential and carries no parseable store id).
 * These tests pin: per-phase structured logging, the first-report
 * empty-trend render path through the real renderer + a MOCKED Blob API, and
 * the DryRun email_status contract.
 */
let db: TestDb;
const NOW = Date.UTC(2027, 0, 6, 6, 0, 0);
const USER_PAT = ["ghp_", "R3a4b5c6d7P8d9f0s1t2u3v4w5x6y7z8A9b0"].join("");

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

afterEach(() => {
  vi.restoreAllMocks();
});

function happyFetch(): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    void init;
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (href.endsWith("/repos/webdevshayan/gork")) return Response.json({ default_branch: "main", private: false });
    if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
    if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
    if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2027-01-05T00:00:00Z" } } }]);
    if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: "qa@example.com", login: "acme" });
    if (href.includes("/chat/completions")) return new Response(llmBody, { status: 200 });
    return new Response("unexpected: " + href, { status: 599 });
  }) as typeof fetch;
}

async function seedJob(): Promise<{ orgId: string; repoId: string }> {
  const orgId = await seedOrg(db, { name: "PdfStageOrg", ownerAccountId: 9600 + Math.floor(Math.random() * 100) });
  const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
  const accountId = (await db.rawSql<{ owner_account_id: number }>(`SELECT owner_account_id FROM orgs WHERE id = ?`, [orgId]))[0]!
    .owner_account_id;
  await createSession({ id: accountId, login: "qa" }, USER_PAT, NOW - 60_000);
  await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);
  return { orgId, repoId };
}

describe("PDF stage phase logging (fixer round 3)", () => {
  it("logs pdf_stage_failed with phase=upload when the Blob API rejects (v2-token class)", async () => {
    const { repoId } = await seedJob();
    // Blob API returns the exact production failure shape for the upload.
    const blobRejectingFetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("blob.vercel-storage.com")) {
        return new Response(JSON.stringify({ error: { code: "forbidden", message: "Invalid token" } }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return happyFetch()(url as string, init);
    }) as typeof fetch;

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.BLOB_READ_WRITE_TOKEN = ["vercel_blob_rw_", "store_fake000000000000", "deadbeef"].join("_");
    delete process.env.BLOB_STORE_ID;
    try {
      const result = await runPipelineJob({ fetchImpl: blobRejectingFetch, now: NOW });
      expect(result.status).toBe("done"); // report persists even when the PDF fails
      const logged = errorSpy.mock.calls.map((c) => String(c[0]));
      const pdfFailures = logged.filter((l) => l.includes('"event":"pdf_stage_failed"'));
      expect(pdfFailures.length).toBeGreaterThanOrEqual(1);
      expect(pdfFailures.some((l) => l.includes('"phase":"upload"'))).toBe(true);
      expect(pdfFailures.some((l) => l.includes("job_"))).toBe(true);
      // The report row keeps the honest failed status.
      const rows = await db.rawSql<{ pdf_status: string; pdf_url: string | null }>(
        `SELECT pdf_status, pdf_url FROM reports WHERE repo_id = ?`,
        [repoId],
      );
      expect(rows[0]?.pdf_status).toBe("failed");
      expect(rows[0]?.pdf_url).toBeNull();
    } finally {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      errorSpy.mockRestore();
    }
  }, 30_000);

  it("logs phase=render on report-data corruption and still persists the report", async () => {
    const { repoId } = await seedJob();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Deterministic render failure: seed a checkpointed job whose cached
      // checks output is corrupt → buildReportData returns "corrupt" inside
      // the render phase.
      const jobId = (await db.rawSql<{ id: string }>(
        `SELECT id FROM report_jobs WHERE repo_id = ? ORDER BY created_at DESC LIMIT 1`,
        [repoId],
      ))[0]!.id;
      await db.rawSql(`UPDATE report_jobs SET stage = 'checks' WHERE id = ?`, [jobId]);
      const fs = await import("node:fs");
      fs.mkdirSync("/tmp/reporx-stages", { recursive: true });
      fs.writeFileSync(
        `/tmp/reporx-stages/${jobId}.json`,
        // cache.checks holds the ChecksOutput OBJECT. This one passes the LLM
        // payload projection (valid checks array) but fails buildReportData's
        // checksOutputSchema (no run_at/durations/tarball_status/engine_
        // version) → deterministic render-phase failure.
        JSON.stringify({
          checks: {
            checks: [
              {
                check_id: "todo_fixme",
                status: "pass",
                score: 100,
                metrics: { total: 0 },
                issues: [],
                notes: [],
                duration_ms: 1,
              },
            ],
            health_score: 80,
          },
        }),
      );

      const result = await runPipelineJob({ fetchImpl: happyFetch(), now: NOW });
      expect(result.status).toBe("done");
      const logged = errorSpy.mock.calls.map((c) => String(c[0]));
      const pdfFailures = logged.filter((l) => l.includes('"event":"pdf_stage_failed"'));
      expect(pdfFailures.length).toBeGreaterThanOrEqual(1);
      expect(pdfFailures[0]).toContain('"phase":"render"');
      expect(pdfFailures[0]).toContain("report_data_corrupt");
      expect(pdfFailures[0]).toContain(jobId);
      const rows = await db.rawSql<{ pdf_status: string; summary_md: string }>(
        `SELECT pdf_status, summary_md FROM reports WHERE repo_id = ?`,
        [repoId],
      );
      expect(rows[0]?.pdf_status).toBe("failed");
      expect(rows[0]?.summary_md.length).toBeGreaterThan(0); // report still valuable
    } finally {
      errorSpy.mockRestore();
    }
  }, 30_000);
});

describe("first report renders with an EMPTY trend (real renderer, mocked Blob API)", () => {
  it("trend=[] renders a valid PDF and the mocked Blob upload stores it", async () => {
    const { repoId } = await seedJob();
    // Mock the Blob API at the GLOBAL fetch level — the @vercel/blob client
    // uses its own fetch, not the pipeline's injected one. Exercises the REAL
    // renderToBuffer path (no fixture shortcut) for the empty-trend case.
    const storedUrls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("vercel.com/api/blob")) {
        storedUrls.push(href);
        // Echo the client's expected put() response; the download URL is
        // constructed from the pathname by the client.
        const pathname = decodeURIComponent(href.split("blob")[1] ?? "/reports/mock/token.pdf").replace(/^\//, "");
        return new Response(
          JSON.stringify({
            url: `https://store_fake000000000000.public.blob.vercel-storage.com/${pathname}`,
            pathname,
            contentType: "application/pdf",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return (await realFetch(url as string, init)) as Response;
    }) as typeof fetch;

    // v1-style rw token (no store id) → token branch → global fetch used.
    process.env.BLOB_READ_WRITE_TOKEN = ["vercel_blob_rw_", "store_fake000000000000", "deadbeef"].join("_");
    delete process.env.BLOB_STORE_ID;
    try {
      const result = await runPipelineJob({ fetchImpl: happyFetch(), now: NOW });
      expect(result.status).toBe("done");
      const rows = await db.rawSql<{ pdf_status: string; pdf_url: string | null; pdf_token: string | null; health_score: number }>(
        `SELECT pdf_status, pdf_url, pdf_token, health_score FROM reports WHERE repo_id = ?`,
        [repoId],
      );
      expect(rows[0]?.pdf_status).toBe("stored");
      expect(rows[0]?.pdf_url).toContain("blob.vercel-storage.com");
      expect(rows[0]?.pdf_url).toContain("reports/");
      expect(rows[0]?.pdf_token).toMatch(/^[0-9a-f]{32}$/);
      expect(storedUrls.length).toBeGreaterThan(0);
    } finally {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      globalThis.fetch = realFetch;
    }
  }, 30_000);
});

describe("DryRun email_status contract (docs/api.md §5)", () => {
  it("records 'dry-run' even when the owner has NO public email (placeholder recipient)", async () => {
    const orgId = await seedOrg(db, { name: "NoEmailOrg", ownerAccountId: 9701 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9701, login: "qa" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    // GitHub returns email: null for the owner.
    const noEmailFetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      return happyFetch()(url as string, init);
    }) as typeof fetch;

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await runPipelineJob({ fetchImpl: noEmailFetch, now: NOW });
      expect(result.status).toBe("done");
      const rows = await db.rawSql<{ email_status: string }>(`SELECT email_status FROM reports WHERE repo_id = ?`, [repoId]);
      expect(rows[0]?.email_status).toBe("dry-run"); // contract, not 'skipped'
      expect(logSpy.mock.calls.some((c) => String(c[0]).includes('"event":"email_dry_run"'))).toBe(true);
      // The placeholder domain appears in the log — no real PII available.
      expect(logSpy.mock.calls.some((c) => String(c[0]).includes("reporx.invalid"))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  }, 30_000);

  it("reserves 'skipped' for the live sender with no recipient (ResendSender path)", async () => {
    const orgId = await seedOrg(db, { name: "ResendNoTo", ownerAccountId: 9702 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9702, login: "qa" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const noEmailFetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      return happyFetch()(url as string, init);
    }) as typeof fetch;

    // Live Resend sender (name != dry-run) with no recipient → honest skip.
    const { ResendSender } = await import("@/server/email/resend");
    const sender = new ResendSender((async () => new Response("{}", { status: 200 })) as typeof fetch, "re_key_test");
    const result = await runPipelineJob({ fetchImpl: noEmailFetch, now: NOW, sender });
    expect(result.status).toBe("done");
    const rows = await db.rawSql<{ email_status: string }>(`SELECT email_status FROM reports WHERE repo_id = ?`, [repoId]);
    expect(rows[0]?.email_status).toBe("skipped");
  }, 30_000);
});

describe("PDF repair on re-run (fixer round 3)", () => {
  it("upgrades a stored row's failed PDF when Run now re-drains the done job", async () => {
    const orgId = await seedOrg(db, { name: "RepairOrg", ownerAccountId: 9801 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "webdevshayan", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9801, login: "qa" }, USER_PAT, NOW - 60_000);

    // Seed the exact production state: report row with a FAILED PDF + done
    // job for the IN-PROGRESS period (what Run now targets).
    const inProgress = (await import("@/lib/period")).inProgressPeriod(NOW);
    const newReportId = `rpt_${Math.random().toString(16).slice(2, 18).padEnd(16, "0")}`;
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_status, email_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', 90, 'failed', 'dry-run', ?)`,
      [newReportId, repoId, inProgress.start, inProgress.end, "{}", "summary", Date.now()],
    );
    await enqueueReportJob(orgId, repoId, inProgress.start, "manual", NOW - 1000);
    await db.rawSql(`UPDATE report_jobs SET status = 'done' WHERE repo_id = ?`, [repoId]);

    // Mock the Blob API at the client's real endpoint; accept the upload.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("vercel.com/api/blob")) {
        const pathname = decodeURIComponent(href.split("blob")[1] ?? "/x.pdf").replace(/^\//, "");
        return new Response(
          JSON.stringify({
            url: `https://store_fake000000000000.public.blob.vercel-storage.com/${pathname}`,
            pathname,
            contentType: "application/pdf",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return (await realFetch(url as string, init)) as Response;
    }) as typeof fetch;
    process.env.BLOB_READ_WRITE_TOKEN = ["vercel_blob_rw_", "store_fake000000000000", "deadbeef"].join("_");
    delete process.env.BLOB_STORE_ID;
    try {
      const result = await enqueueAndDrainNow(orgId, repoId, { now: NOW, fetchImpl: happyFetch() });
      expect(result.drained).toBe(true); // done job re-drained for the PDF repair
      const rows = await db.rawSql<{ pdf_status: string; pdf_url: string | null }>(
        `SELECT pdf_status, pdf_url FROM reports WHERE repo_id = ?`,
        [repoId],
      );
      expect(rows[0]?.pdf_status).toBe("stored");
      expect(rows[0]?.pdf_url).toContain("blob.vercel-storage.com");
    } finally {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      globalThis.fetch = realFetch;
    }
  }, 30_000);
});
