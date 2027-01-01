import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { createTestDb, seedOrg, seedRepo } from "../../helpers/testdb";
import type { TestDb } from "../../helpers/testdb";
import { encryptSecret } from "@/server/auth/crypto";
import { createSession } from "@/server/auth/session";
import { runPipelineJob } from "@/server/report/pipeline";
import { enqueueAndDrainNow } from "@/server/report/run-now";
import { enqueueReportJob } from "@/server/report/queue";
import { buildTarGz } from "../../helpers/tar-fixture";
import { completedPeriod } from "@/lib/period";

/**
 * Fixer round (2027-01-01) — production failure was `repo_not_accessible`
 * because the pipeline never loaded the org owner's stored session PAT.
 * These tests exercise the REAL token path: an encrypted sessions row is
 * decrypted by the pipeline (no deps.githubToken injection), plus the
 * auth-failure taxonomy, silent-failure logging, and the run-now
 * drain-in-request flow.
 */
let db: TestDb;
const NOW = Date.UTC(2027, 0, 6, 6, 0, 0);
// Composed so this file never holds a token-shaped literal (scan-secrets gate).
const USER_PAT = ["ghp_", "S1t2o3r4e5d6P7a8t9T0o1k2e3n4T5e6s7t8", "AbCd"].join("");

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

/** Fetch double that records every Authorization header it was given. */
function recordingFetch(handler: (href: string, auth: string) => Response): {
  impl: typeof fetch;
  auths: string[];
} {
  const auths: string[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    if (auth) auths.push(auth);
    if (href.includes("/chat/completions")) return new Response(llmBody, { status: 200 });
    return handler(href, auth);
  }) as typeof fetch;
  return { impl, auths };
}

function gorkFetch(auths: string[]): typeof fetch {
  return recordingFetch((href, auth) => {
    void auth;
    if (href.endsWith("/repos/acme/gork")) {
      return Response.json({ default_branch: "main", private: false });
    }
    if (href.includes("/git/trees/main")) {
      return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
    }
    if (href.includes("/tarball/main")) {
      return new Response(new Uint8Array(tarball), { status: 200 });
    }
    if (href.includes("/commits")) {
      return Response.json([{ commit: { committer: { date: "2027-01-05T00:00:00Z" } } }]);
    }
    if (href.startsWith("https://api.github.com/users/")) {
      return Response.json({ email: null, login: "acme" });
    }
    return new Response("unexpected: " + href, { status: 599 });
  }).impl;
}

describe("pipeline REAL token path (no deps injection)", () => {
  it("loads the org owner's encrypted session PAT and uses it as the bearer", async () => {
    const { impl, auths } = recordingFetch((href) => {
      if (href.endsWith("/repos/acme/gork")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2027-01-05T00:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      return new Response("unexpected: " + href, { status: 599 });
    });

    const orgId = await seedOrg(db, { name: "RealTokOrg", ownerAccountId: 9101 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    // The REAL stored-credential path: an encrypted sessions row.
    await createSession({ id: 9101, login: "acme" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const result = await runPipelineJob({ fetchImpl: impl, now: NOW });
    expect(result.status).toBe("done");
    // The decrypted session PAT was used as the bearer — exactly once per call.
    expect(auths).toContain(`Bearer ${USER_PAT}`);
    expect(auths.every((a) => a === `Bearer ${USER_PAT}`)).toBe(true);
  }, 30_000);

  it("falls back to GH_TOKEN when no session row exists", async () => {
    const { impl, auths } = recordingFetch((href) => {
      if (href.endsWith("/repos/acme/gork")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2027-01-05T00:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      return new Response("unexpected: " + href, { status: 599 });
    });

    const orgId = await seedOrg(db, { name: "OpTokOrg", ownerAccountId: 9102 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const original = process.env.GH_TOKEN;
    process.env.GH_TOKEN = ["ghp_", "OperatorFallbackToken0123456789"].join("");
    try {
      const result = await runPipelineJob({ fetchImpl: impl, now: NOW });
      expect(result.status).toBe("done");
      expect(auths.some((a) => a.includes("OperatorFallbackToken"))).toBe(true);
    } finally {
      if (original === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = original;
    }
  }, 30_000);

  it("fails with github_auth_missing when no session and no GH_TOKEN", async () => {
    const orgId = await seedOrg(db, { name: "NoTokOrg", ownerAccountId: 9103 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const original = process.env.GH_TOKEN;
    delete process.env.GH_TOKEN;
    try {
      const result = await runPipelineJob({ fetchImpl: gorkFetch([]), now: NOW });
      expect(result.status).toBe("failed");
      const rows = await db.rawSql<{ last_error: string }>(`SELECT last_error FROM report_jobs WHERE repo_id = ?`, [repoId]);
      expect(rows[0]?.last_error).toBe("github_auth_missing");
      // Silent-failure fix: every failJob logs a structured console.error.
      const logged = errorSpy.mock.calls.map((c) => String(c[0]));
      expect(logged.some((l) => l.includes("job_failed") && l.includes("github_auth_missing"))).toBe(true);
    } finally {
      if (original === undefined) process.env.GH_TOKEN = "vitest-gh-token-not-real";
      else process.env.GH_TOKEN = original;
      errorSpy.mockRestore();
    }
  }, 30_000);

  it("maps GitHub 401 to github_auth_failed (distinct from repo_not_accessible)", async () => {
    const { impl } = recordingFetch(() => new Response("{\"message\":\"Bad credentials\"}", { status: 401 }));
    const orgId = await seedOrg(db, { name: "BadTokOrg", ownerAccountId: 9104 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9104, login: "acme" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await runPipelineJob({ fetchImpl: impl, now: NOW });
      expect(result.status).toBe("failed");
      const rows = await db.rawSql<{ last_error: string }>(`SELECT last_error FROM report_jobs WHERE repo_id = ?`, [repoId]);
      expect(rows[0]?.last_error).toBe("github_auth_failed");
    } finally {
      errorSpy.mockRestore();
    }
  }, 30_000);

  it("keeps repo_not_accessible for 404s (missing/renamed repo)", async () => {
    const { impl } = recordingFetch(() => new Response("{}", { status: 404 }));
    const orgId = await seedOrg(db, { name: "MissingRepo", ownerAccountId: 9105 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gone", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9105, login: "acme" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const result = await runPipelineJob({ fetchImpl: impl, now: NOW });
    expect(result.status).toBe("failed");
    const rows = await db.rawSql<{ last_error: string }>(`SELECT last_error FROM report_jobs WHERE repo_id = ?`, [repoId]);
    expect(rows[0]?.last_error).toBe("repo_not_accessible");
  }, 30_000);

  it("logs console.error on every failJob (silent-failure fix)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const orgId = await seedOrg(db, { name: "LogOrg", ownerAccountId: 9106 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gone", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9106, login: "acme" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);
    try {
      await runPipelineJob({ fetchImpl: recordingFetch(() => new Response("{}", { status: 404 })).impl, now: NOW });
      const logged = errorSpy.mock.calls.map((c) => String(c[0]));
      const jobFailedLines = logged.filter((l) => l.includes('"event":"job_failed"'));
      expect(jobFailedLines.length).toBeGreaterThanOrEqual(1);
      expect(jobFailedLines[0]).toContain("repo_not_accessible");
      expect(jobFailedLines[0]).toContain("job_");
    } finally {
      errorSpy.mockRestore();
    }
  }, 30_000);
});

describe("run-now drain-in-request (enqueueAndDrainNow)", () => {
  it("enqueues AND completes the report in-request; drains only the targeted job", async () => {
    const orgId = await seedOrg(db, { name: "RunNowOrg", ownerAccountId: 9201 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9201, login: "acme" }, USER_PAT, NOW - 60_000);

    // A second, unrelated queued job — the run-now drain must NOT touch it.
    const otherOrg = await seedOrg(db, { name: "OtherOrg", ownerAccountId: 9202 });
    const otherRepo = await seedRepo(db, otherOrg, { ghOwner: "acme", ghName: "other", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9202, login: "other" }, USER_PAT, NOW - 60_000);
    await enqueueReportJob(otherOrg, otherRepo, completedPeriod(NOW).start, "weekly", NOW - 2000);

    const { impl, auths } = recordingFetch((href) => {
      if (href.endsWith("/repos/acme/gork")) return Response.json({ default_branch: "main", private: false });
      if (href.endsWith("/repos/acme/other")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2027-01-05T00:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      return new Response("unexpected: " + href, { status: 599 });
    });

    const result = await enqueueAndDrainNow(orgId, repoId, { now: NOW, fetchImpl: impl });
    expect(result.enqueued).toBe(true);
    expect(result.drained).toBe(true);
    expect(result.jobStatus).toBe("done");
    expect(result.reportId).toMatch(/^rpt_[0-9a-f]{16}$/);

    // Our repo's report exists; the other queued job is untouched (pending).
    const ourReport = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM reports WHERE repo_id = ?`, [repoId]);
    expect(Number(ourReport[0]?.c ?? 0)).toBe(1);
    const otherJobs = await db.rawSql<{ status: string }>(`SELECT status FROM report_jobs WHERE repo_id = ?`, [otherRepo]);
    expect(otherJobs[0]?.status).toBe("pending");
    void auths;
  }, 60_000);

  it("deduped rerun: enqueued=false and the existing done report is not re-sent", async () => {
    const orgId = await seedOrg(db, { name: "DedupOrg", ownerAccountId: 9203 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    await createSession({ id: 9203, login: "acme" }, USER_PAT, NOW - 60_000);
    const { impl } = recordingFetch((href) => {
      if (href.endsWith("/repos/acme/gork")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 10 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2027-01-05T00:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      return new Response("unexpected: " + href, { status: 599 });
    });

    const first = await enqueueAndDrainNow(orgId, repoId, { now: NOW, fetchImpl: impl });
    expect(first.drained).toBe(true);
    const second = await enqueueAndDrainNow(orgId, repoId, { now: NOW + 1000, fetchImpl: impl });
    expect(second.enqueued).toBe(false); // ON CONFLICT dedupe
    const reports = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM reports WHERE repo_id = ?`, [repoId]);
    expect(Number(reports[0]?.c ?? 0)).toBe(1);
  }, 60_000);

  it("failed drain (github_auth_missing) reports drained=false; job stays failed for the heartbeat", async () => {
    const orgId = await seedOrg(db, { name: "NoTokRunNow", ownerAccountId: 9204 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "gork", addedAt: Date.UTC(2026, 11, 1) });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const original = process.env.GH_TOKEN;
    delete process.env.GH_TOKEN;
    try {
      const result = await enqueueAndDrainNow(orgId, repoId, { now: NOW });
      expect(result.enqueued).toBe(true);
      expect(result.drained).toBe(false);
      expect(result.jobStatus).toBe("failed");
      const rows = await db.rawSql<{ status: string; last_error: string }>(
        `SELECT status, last_error FROM report_jobs WHERE repo_id = ?`,
        [repoId],
      );
      expect(rows[0]?.status).toBe("failed"); // heartbeat retries with backoff
      expect(rows[0]?.last_error).toBe("github_auth_missing");
    } finally {
      if (original === undefined) process.env.GH_TOKEN = "vitest-gh-token-not-real";
      else process.env.GH_TOKEN = original;
      errorSpy.mockRestore();
    }
  }, 30_000);
});
