import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import { createTestDb, seedOrg, seedRepo, hexId } from "../../helpers/testdb";
import type { TestDb } from "../../helpers/testdb";
import { encryptSecret, decryptSecret } from "@/server/auth/crypto";
import { createSession, getSessionById, __setTestSession } from "@/server/auth/session";
import { envFlag } from "@/lib/env";
import { GET as pdfRouteGET } from "@/app/reports/[id]/pdf/route";
import { POST as stripeRoutePOST } from "@/app/api/webhooks/stripe/route";
import { enqueueReportJob } from "@/server/report/queue";
import { runPipelineJob, resolveJobGithubToken } from "@/server/report/pipeline";
import { newPdfToken } from "@/server/pdf/store";
import { buildTarGz } from "../../helpers/tar-fixture";
import { DryRunSender } from "@/server/email/dry-run";
import { OpenRouterClient } from "@/server/llm/client";
import { completedPeriod } from "@/lib/period";
import { createHmac } from "node:crypto";

/**
 * Consolidated security attack-matrix verification (security review):
 *  1. route-level IDOR on /reports/{id}/pdf — cross-org session, no session,
 *     unstored PDF, no-oracle equivalence.
 *  2. PDF token entropy (128-bit) + token↔report binding via the Blob pathname.
 *  3. PAT fail-safety: tampered session ciphertext → clean null (no 500), and
 *     the pipeline's token resolution degrades to GH_TOKEN / auth_missing.
 *  4. REAL LLM payload capture (mock fetch): zero file contents, zero author
 *     emails, secret findings carry count + rule + path only.
 *  5. Plan-gate bypass: forged over-plan org → job skipped, no repo access.
 *  6. Stripe webhook route: unsigned/forged → invalid_signature; validly
 *     signed → webhooks_not_configured (no simulated payment success).
 */

let db: TestDb;
const NOW = Date.UTC(2027, 0, 6, 6, 0, 0);

beforeAll(async () => {
  db = await createTestDb();
});

afterEach(() => {
  __setTestSession(null);
});

afterAll(() => {
  vi.restoreAllMocks();
});

// ── 1. Route-level IDOR on the PDF delivery path ──────────────────────────

describe("attack 1 — /reports/{id}/pdf cross-org access", () => {
  let orgA: string;
  let orgB: string;
  let reportA: string;
  const ownerA = 9101;
  const ownerB = 9102;
  const blobUrl = "https://kdwjibib39os3kha.public.blob.vercel-storage.com/reports/rpt_x/deadbeefdeadbeefdeadbeefdeadbeef.pdf";

  beforeAll(async () => {
    orgA = await seedOrg(db, { name: "A", ownerAccountId: ownerA });
    orgB = await seedOrg(db, { name: "B", ownerAccountId: ownerB });
    const repoA = await seedRepo(db, orgA, { ghOwner: "a", ghName: "ra" });
    reportA = hexId("rpt_");
    const checks = {
      checks: [{ check_id: "commit_freshness", status: "pass", score: 100, metrics: { last_commit_days: 2 }, issues: [], notes: [], duration_ms: 1 }],
      health_score: 90, run_at: new Date(0).toISOString(), durations: {}, tarball_status: "absent", engine_version: "1",
    };
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_url, pdf_token, pdf_status, email_status, created_at)
       VALUES (?, ?, '2026-12-21', '2026-12-27', ?, 'ok', '[]', '[]', 90, ?, 'deadbeefdeadbeefdeadbeefdeadbeef', 'stored', 'dry-run', ?)`,
      [reportA, repoA, JSON.stringify(checks), blobUrl, Date.now()],
    );
    // Org B has a report with NO stored PDF (pdf_url null).
    const repoB = await seedRepo(db, orgB, { ghOwner: "b", ghName: "rb" });
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, top_issues_json, top_wins_json, health_score, pdf_status, email_status, created_at)
       VALUES (?, ?, '2026-12-21', '2026-12-27', ?, 'ok', '[]', '[]', 70, 'pending', 'dry-run', ?)`,
      [hexId("rpt_"), repoB, JSON.stringify(checks), Date.now()],
    );
  });

  function route(id: string): Parameters<typeof pdfRouteGET>[1] {
    return { params: Promise.resolve({ id }) };
  }

  it("org B's session requesting org A's report → 404, no Location header, no-store", async () => {
    __setTestSession({ sessionId: hexId("sess_"), accountId: ownerB, login: "b", ghToken: "x" });
    const res = await pdfRouteGET(new Request(`http://localhost/reports/${reportA}/pdf`), route(reportA));
    expect(res.status).toBe(404);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("no session → 404 (unauthenticated is indistinguishable from foreign)", async () => {
    const res = await pdfRouteGET(new Request(`http://localhost/reports/${reportA}/pdf`), route(reportA));
    expect(res.status).toBe(404);
    expect(res.headers.get("location")).toBeNull();
  });

  it("owner with a stored PDF → 302 to the exact Blob URL, Cache-Control: no-store", async () => {
    __setTestSession({ sessionId: hexId("sess_"), accountId: ownerA, login: "a", ghToken: "x" });
    const res = await pdfRouteGET(new Request(`http://localhost/reports/${reportA}/pdf`), route(reportA));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(blobUrl);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("owner with an UNSTORED pdf_url → 404 (never generated on GET)", async () => {
    const unstored = (await db.rawSql<{ id: string }>(`SELECT id FROM reports WHERE pdf_url IS NULL`))[0]?.id as string;
    __setTestSession({ sessionId: hexId("sess_"), accountId: ownerB, login: "b", ghToken: "x" });
    const res = await pdfRouteGET(new Request(`http://localhost/reports/${unstored}/pdf`), route(unstored));
    expect(res.status).toBe(404);
  });

  it("missing id and foreign id are indistinguishable (no existence oracle)", async () => {
    __setTestSession({ sessionId: hexId("sess_"), accountId: ownerB, login: "b", ghToken: "x" });
    const missing = await pdfRouteGET(new Request("http://localhost/reports/rpt_nope000000000000/pdf"), route("rpt_nope000000000000"));
    const foreign = await pdfRouteGET(new Request(`http://localhost/reports/${reportA}/pdf`), route(reportA));
    expect(missing.status).toBe(foreign.status);
    expect(await missing.text()).toBe(await foreign.text());
  });
});

// ── 2. PDF token entropy + binding ────────────────────────────────────────

describe("attack 2 — PDF token entropy and report binding", () => {
  it("1000 tokens: all 32-hex, zero collisions (128-bit space behaves as drawn)", () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const t = newPdfToken();
      expect(t).toMatch(/^[0-9a-f]{32}$/);
      tokens.add(t);
    }
    expect(tokens.size).toBe(1000);
  });

  it("the Blob pathname binds token ↔ report id (putReportPdf)", async () => {
    const putMock = vi.fn(async () => ({ url: "https://blob.invalid/reports/rpt_bind/tok.pdf" }));
    vi.doMock("@vercel/blob", () => ({ put: putMock }));
    try {
      process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_test";
      const { putReportPdf } = await import("@/server/pdf/store");
      const reportId = hexId("rpt_");
      const token = newPdfToken();
      const result = await putReportPdf(reportId, Buffer.from("%PDF-fake"), token);
      expect(result).not.toBeNull();
      expect(result?.token).toBe(token);
      const firstCall = putMock.mock.calls[0] as unknown[] | undefined;
      const calledPath = String(firstCall?.[0]);
      // Binding: pathname = reports/{reportId}/{token}.pdf — the token is only
      // usable for THIS report's object.
      expect(calledPath).toBe(`reports/${reportId}/${token}.pdf`);
    } finally {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      vi.doUnmock("@vercel/blob");
      vi.resetModules();
    }
  });
});

// ── 3. PAT fail-safety ────────────────────────────────────────────────────

describe("attack 3 — tampered PAT ciphertext fails safely", () => {
  it("getSessionById with tampered ciphertext → null (no throw, no token material)", async () => {
    const sessionId = await createSession({ id: 9301, login: "victim" }, "ghp_real_token_value_123456");
    const rows = await db.rawSql<{ gh_token_encrypted: string }>(`SELECT gh_token_encrypted FROM sessions WHERE id = ?`, [sessionId]);
    // Tamper: flip a character inside the ciphertext component.
    const enc = rows[0]!.gh_token_encrypted;
    const parts = enc.split(".");
    const ct = Buffer.from(parts[3]!, "base64");
    ct[0] = ct[0]! ^ 0xff;
    parts[3] = ct.toString("base64");
    await db.rawSql(`UPDATE sessions SET gh_token_encrypted = ? WHERE id = ?`, [parts.join("."), sessionId]);
    let session: unknown;
    try {
      session = await getSessionById(sessionId);
    } catch (e) {
      session = `THREW: ${(e as Error).message}`;
    }
    expect(session).toBeNull(); // not a 500 — the session is simply invalid
  });

  it("resolveJobGithubToken falls back to GH_TOKEN when the stored PAT is undecryptable", async () => {
    const ownerAccountId = 9302;
    const garbage = "v1.not-base64!!..definitely-not-valid.tag";
    await db.rawSql(
      `INSERT INTO sessions (id, account_id, login, gh_token_encrypted, expires_at, created_at)
       VALUES (?, ?, 'tampered', ?, ?, ?)`,
      [hexId("sess_"), ownerAccountId, garbage, Date.now() + 86400_000, Date.now()],
    );
    const original = process.env.GH_TOKEN;
    try {
      process.env.GH_TOKEN = "operator-fallback-token";
      const token = await resolveJobGithubToken(ownerAccountId);
      expect(token).toBe("operator-fallback-token"); // decrypt failure → safe fallback, no throw
    } finally {
      process.env.GH_TOKEN = original;
    }
  });

  it("no usable token anywhere → job fails with github_auth_missing (stable taxonomy)", async () => {
    const orgId = await seedOrg(db, { name: "NoTok", ownerAccountId: 9303 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "x", ghName: "notok", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);
    const original = process.env.GH_TOKEN;
    try {
      delete process.env.GH_TOKEN;
      const result = await runPipelineJob({ now: NOW, sender: new DryRunSender() });
      expect(result.status).toBe("failed");
      const rows = await db.rawSql<{ last_error: string }>(`SELECT last_error FROM report_jobs WHERE repo_id = ?`, [repoId]);
      expect(rows[0]?.last_error).toBe("github_auth_missing");
      // No token material in the persisted failure state.
      expect(rows[0]?.last_error).not.toContain("ghp_");
    } finally {
      process.env.GH_TOKEN = original;
    }
  });
});

// ── 4. REAL captured LLM payload hygiene ──────────────────────────────────

describe("attack 4 — captured LLM payload carries zero code/PII/secret values", () => {
  const SOURCE_CANARY = "SUP3R-SECRET-C0DE-CANARY-tighten-exports";
  const COMMITTED_SECRET_VALUE = "AKIAIOSTAGINGKEY123456789realvalueX";
  const AUTHOR_EMAIL = "dev.canary@canary.invalid";

  it("the payload actually sent to the LLM has no file contents, no emails, and secret findings are count+rule+path only", async () => {
    const orgId = await seedOrg(db, { name: "PayloadOrg", ownerAccountId: 9401 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "payload", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const tarball = buildTarGz({
      "package.json": JSON.stringify({ name: "payload", license: "MIT", dependencies: { lodash: "^4.17.20" } }),
      "package-lock.json": JSON.stringify({ packages: { "node_modules/lodash": { version: "4.17.20" } } }),
      "src/index.ts": `// ${SOURCE_CANARY}\n// aws_secret = "${COMMITTED_SECRET_VALUE}"\nexport const x = 1;\n`,
    });

    const captured: string[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.endsWith("/repos/acme/payload")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/index.ts", type: "blob", size: 100 }, { path: "package.json", type: "blob", size: 50 }, { path: "package-lock.json", type: "blob", size: 50 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200, headers: { "content-type": "application/x-gzip" } });
      if (href.includes("/commits?sha=main")) return Response.json([{ commit: { committer: { date: "2026-12-27T12:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: AUTHOR_EMAIL, login: "acme" });
      if (href.includes("/chat/completions")) {
        const body = typeof init?.body === "string" ? init.body : "";
        captured.push(body);
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ summary_md: "ok", top_issues: [], top_wins: [] }) } }],
        });
      }
      return new Response("unexpected: " + href, { status: 599 });
    }) as typeof fetch;

    const result = await runPipelineJob({
      githubToken: async () => "t",
      llm: new OpenRouterClient({ baseUrl: "https://mock.invalid/v1", apiKey: "k", model: "m", fetchImpl: mockFetch }),
      sender: new DryRunSender(),
      fetchImpl: mockFetch,
      now: NOW,
    });
    expect(result.status).toBe("done");
    expect(captured).toHaveLength(1); // exactly one REAL LLM request captured

    const payload = captured[0]!;
    // No source canary (file contents) anywhere in the payload.
    expect(payload).not.toContain(SOURCE_CANARY);
    expect(payload).not.toContain("export const x");
    // No author identity/PII.
    expect(payload).not.toContain(AUTHOR_EMAIL);
    expect(payload.toLowerCase()).not.toContain("canary.invalid");
    // Committed secret VALUE is never shipped; the finding row carries rule id + path + count only.
    expect(payload).not.toContain(COMMITTED_SECRET_VALUE);
    expect(payload).toContain("aws_access_key"); // rule id present…
    expect(payload).toContain("index.ts"); // …path present…
    expect(payload).toContain("SECRET_FOUND"); // …severity code present
    // Sanity: the payload IS structured check data (score fields exist).
    expect(payload).toContain("health_score");
  }, 30_000);
});

// ── 5. Plan-gate bypass + wide drain race ─────────────────────────────────

describe("attack 5 — forged over-plan org is skipped, never run", () => {
  it("a forged job for an over-plan free org → dead plan_gate_over_limit, zero GitHub calls, no report", async () => {
    const orgId = await seedOrg(db, { name: "OverPlan", ownerAccountId: 9501, plan: "free" });
    // Forge: 2 repos on a free plan (limit 1) + a queued job — as if a row was
    // tampered in directly.
    const repo1 = await seedRepo(db, orgId, { ghOwner: "x", ghName: "one", addedAt: Date.UTC(2026, 11, 1) });
    const repo2 = await seedRepo(db, orgId, { ghOwner: "x", ghName: "two", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repo1, completedPeriod(NOW).start, "weekly", NOW - 1000);

    let githubCalled = false;
    const guardFetch = (async (url: string | URL | Request) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("api.github.com")) {
        githubCalled = true;
        throw new Error("github must not be called for a plan-gated job");
      }
      throw new Error("no network expected");
    }) as typeof fetch;

    const result = await runPipelineJob({
      githubToken: async () => "t",
      fetchImpl: guardFetch,
      sender: new DryRunSender(),
      now: NOW,
    });
    expect(result.status).toBe("skipped");
    expect(githubCalled).toBe(false);
    const rows = await db.rawSql<{ status: string; last_error: string }>(`SELECT status, last_error FROM report_jobs WHERE repo_id = ?`, [repo1]);
    expect(rows[0]?.status).toBe("dead");
    expect(rows[0]?.last_error).toBe("plan_gate_over_limit");
    const reportRows = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM reports WHERE repo_id = ?`, [repo1]);
    expect(Number(reportRows[0]?.c ?? 0)).toBe(0);
    void repo2;
  });

  it("10 concurrent drains on one job → exactly one report row, one done job", async () => {
    const orgId = await seedOrg(db, { name: "Race10", ownerAccountId: 9502 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "race10", addedAt: Date.UTC(2026, 11, 1) });
    await enqueueReportJob(orgId, repoId, completedPeriod(NOW).start, "weekly", NOW - 1000);

    const tarball = buildTarGz({
      "package.json": JSON.stringify({ name: "race10", license: "MIT" }),
      "src/a.ts": "export const a = 1;\n",
    });
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.endsWith("/repos/acme/race10")) return Response.json({ default_branch: "main", private: false });
      if (href.includes("/git/trees/main")) return Response.json({ tree: [{ path: "src/a.ts", type: "blob", size: 20 }] });
      if (href.includes("/tarball/main")) return new Response(new Uint8Array(tarball), { status: 200 });
      if (href.includes("/commits")) return Response.json([{ commit: { committer: { date: "2026-12-27T00:00:00Z" } } }]);
      if (href.startsWith("https://api.github.com/users/")) return Response.json({ email: null, login: "acme" });
      throw new Error("llm down");
    }) as typeof fetch;

    const deps = {
      githubToken: async () => "t",
      llm: new OpenRouterClient({ baseUrl: "http://127.0.0.1:9", apiKey: "x", model: "m", fetchImpl: mockFetch }),
      sender: new DryRunSender(),
      fetchImpl: mockFetch,
      now: NOW,
    };
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => runPipelineJob({ ...deps, now: NOW + i })));
    const done = results.filter((r) => r.status === "done");
    expect(done).toHaveLength(1); // exactly one worker produced the report
    const rows = await db.rawSql<{ c: number }>(`SELECT count(*) AS c FROM reports WHERE repo_id = ?`, [repoId]);
    expect(Number(rows[0]?.c ?? 0)).toBe(1); // no double-charge/double-write
    const jobRows = await db.rawSql<{ status: string; c: number; sql: string }>(
      `SELECT status, count(*) AS c, 'x' AS sql FROM report_jobs WHERE repo_id = ? GROUP BY status`,
      [repoId],
    );
    const doneJobs = jobRows.find((r) => r.status === "done");
    expect(Number(doneJobs?.c ?? 0)).toBe(1);
  }, 60_000);
});

// ── 6. Stripe webhook route (unexercised in prod — verified locally) ──────

describe("attack 6 — /api/webhooks/stripe route semantics", () => {
  const SECRET = "whsec_local_attack_matrix_secret";
  const body = JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "cs_fake" } } });

  function post(signature: string | null, payload = body, secret?: string): Promise<Response> {
    if (secret !== undefined) process.env.WEBHOOK_SECRET = secret;
    const headers = new Headers({ "content-type": "application/json" });
    if (signature !== null) headers.set("stripe-signature", signature);
    return stripeRoutePOST(new Request("http://localhost/api/webhooks/stripe", { method: "POST", headers, body: payload }));
  }

  const sign = (payload: string, ts: number, secret = SECRET): string =>
    `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex")}`;

  afterEach(() => {
    delete process.env.WEBHOOK_SECRET;
  });

  it("unsigned payload → 400 invalid_signature", async () => {
    process.env.WEBHOOK_SECRET = SECRET;
    const res = await post(null);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_signature" });
  });

  it("forged signature (attacker secret) → 400 invalid_signature", async () => {
    process.env.WEBHOOK_SECRET = SECRET;
    const res = await post(sign(body, Date.now(), "whsec_attacker"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_signature" });
  });

  it("expired signature (>5 min replay) → 400 invalid_signature", async () => {
    process.env.WEBHOOK_SECRET = SECRET;
    const res = await post(sign(body, Date.now() - 6 * 60_000));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_signature" });
  });

  it("validly signed payload with billing unconfigured → 400 webhooks_not_configured, ZERO state change", async () => {
    process.env.WEBHOOK_SECRET = SECRET;
    const before = await db.rawSql(`SELECT * FROM subscriptions ORDER BY id`);
    const res = await post(sign(body, Date.now()));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "webhooks_not_configured" });
    const after = await db.rawSql(`SELECT * FROM subscriptions ORDER BY id`);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before)); // no plan upgrade path exists
  });

  it("secret unset → 400 webhooks_not_configured (fails closed)", async () => {
    const res = await post(sign(body, Date.now()), body, "");
    // requireEnv-equivalent: route checks falsy secret BEFORE verification.
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "webhooks_not_configured" });
  });
});

// ── 7. Sign-in flag + crypto envelope ─────────────────────────────────────

describe("attack 7 — ALLOW_PAT_SIGNIN gate + crypto envelope", () => {
  it("envFlag disables PAT sign-in for unset/0/false/empty", () => {
    const original = process.env.ALLOW_PAT_SIGNIN;
    try {
      for (const v of [undefined, "", "0", "false"]) {
        if (v === undefined) delete process.env.ALLOW_PAT_SIGNIN;
        else process.env.ALLOW_PAT_SIGNIN = v;
        expect(envFlag("ALLOW_PAT_SIGNIN")).toBe(false);
      }
      for (const v of ["1", "true", "yes"]) {
        process.env.ALLOW_PAT_SIGNIN = v;
        expect(envFlag("ALLOW_PAT_SIGNIN")).toBe(true);
      }
    } finally {
      if (original === undefined) delete process.env.ALLOW_PAT_SIGNIN;
      else process.env.ALLOW_PAT_SIGNIN = original;
    }
  });

  it("ciphertext envelope roundtrip + malformed rejection (no secret in error)", () => {
    const enc = encryptSecret("ghp_envelope_check_abcdefghijklmnop");
    expect(enc.startsWith("v1.")).toBe(true);
    expect(enc.split(".").length).toBe(5);
    expect(decryptSecret(enc)).toBe("ghp_envelope_check_abcdefghijklmnop");
    expect(() => decryptSecret("v1.only.three.parts")).toThrow(/malformed/);
    expect(() => decryptSecret("garbage")).toThrow(/malformed/);
    try {
      decryptSecret("v1.a.b.c.d");
    } catch (e) {
      expect((e as Error).message).not.toContain("ghp_");
    }
  });
});
