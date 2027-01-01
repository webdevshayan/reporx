import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { createTestDb, seedOrg, seedRepo } from "../../helpers/testdb";
import type { TestDb } from "../../helpers/testdb";
import { encryptSecret, decryptSecret } from "@/server/auth/crypto";
import { createSession, getSessionById, verifyGitHubPat, destroySession, __setTestSession, sessionCookieOptions } from "@/server/auth/session";
import { rateLimit, RATE_LIMITS } from "@/server/ratelimit";

/**
 * Auth + session tests (docs/security.md §3, release-plan M4.1).
 */
let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

afterEach(() => {
  __setTestSession(null);
});

describe("token encryption at rest", () => {
  it("AES-256-GCM roundtrip with per-session salt", () => {
    const secret = "ghp_test_token_value_1234567890abcdef";
    const encrypted = encryptSecret(secret);
    expect(encrypted.startsWith("v1.")).toBe(true);
    expect(encrypted).not.toContain(secret);
    expect(decryptSecret(encrypted)).toBe(secret);
  });

  it("tampered ciphertext fails GCM auth", () => {
    const encrypted = encryptSecret("value");
    const tampered = encrypted.slice(0, -4) + "AAAA";
    expect(() => decryptSecret(tampered)).toThrow();
  });

  it("row never stores the plaintext token", async () => {
    const token = "ghp_roundtrip_check_abcdef1234567890";
    const sessionId = await createSession({ id: 4242, login: "roundtrip" }, token);
    const rows = await db.rawSql<{ gh_token_encrypted: string }>(
      `SELECT gh_token_encrypted FROM sessions WHERE id = ?`,
      [sessionId],
    );
    expect(rows[0]?.gh_token_encrypted).toBeDefined();
    expect(rows[0]?.gh_token_encrypted).not.toContain(token);
    const session = await getSessionById(sessionId);
    expect(session?.ghToken).toBe(token);
  });

  it("expired sessions resolve to null", async () => {
    const sessionId = await createSession({ id: 99, login: "expired" }, "tok", Date.now() - 31 * 24 * 3600_000);
    const session = await getSessionById(sessionId);
    expect(session).toBeNull();
  });

  it("destroySession removes the row", async () => {
    const sessionId = await createSession({ id: 100, login: "destroy" }, "tok");
    expect(await getSessionById(sessionId)).not.toBeNull();
    await destroySession(sessionId);
    expect(await getSessionById(sessionId)).toBeNull();
  });
});

describe("PAT verification", () => {
  it("verifies a valid token via GET /user (injected fetch)", async () => {
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.github.com/user");
      expect(String(init?.headers && (init.headers as Record<string, string>)["Authorization"])).toContain("Bearer ");
      return new Response(JSON.stringify({ id: 777, login: "octocat" }), { status: 200 });
    }) as typeof fetch;
    const result = await verifyGitHubPat("token-value", fetchImpl);
    expect(result).toEqual({ id: 777, login: "octocat" });
  });

  it("returns null on 401 (generic failure — no oracle)", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    expect(await verifyGitHubPat("bad", fetchImpl)).toBeNull();
  });

  it("returns null on network failure", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    expect(await verifyGitHubPat("x", fetchImpl)).toBeNull();
  });
});

describe("cookie header contract (security.md §6.10)", () => {
  it("cookie options are httpOnly, Secure in production, SameSite=Lax, path-scoped", () => {
    const prod = sessionCookieOptions(86400);
    expect(prod.httpOnly).toBe(true);
    expect(prod.sameSite).toBe("lax");
    expect(prod.path).toBe("/");
    const original = process.env.NODE_ENV;
    Object.assign(process.env, { NODE_ENV: "production" });
    expect(sessionCookieOptions(86400).secure).toBe(true);
    Object.assign(process.env, { NODE_ENV: original });
    Object.assign(process.env, { NODE_ENV: "test" });
    expect(sessionCookieOptions(86400).secure).toBe(false);
  });
});

describe("rate limits (security.md §7)", () => {
  it("fires the 429-equivalent after the documented threshold and resets after the window", async () => {
    const key = `runReportNow:test-org-rl`;
    const now = Date.UTC(2026, 11, 28, 6, 0, 0);
    const { limit, windowMs } = RATE_LIMITS.runReportNow;
    for (let i = 0; i < limit; i++) {
      const result = await rateLimit(key, limit, windowMs, now);
      expect(result.allowed).toBe(true);
    }
    const blocked = await rateLimit(key, limit, windowMs, now);
    expect(blocked.allowed).toBe(false);
    expect(blocked.count).toBe(limit + 1);
    // Next window resets.
    const later = now + windowMs;
    const reset = await rateLimit(key, limit, windowMs, later);
    expect(reset.allowed).toBe(true);
    expect(reset.count).toBe(1);
  });

  it("enforces signin:5/15min", async () => {
    const key = "signin:1.2.3.4";
    const now = Date.UTC(2027, 0, 1, 0, 0, 0);
    for (let i = 0; i < RATE_LIMITS.signin.limit; i++) {
      expect((await rateLimit(key, RATE_LIMITS.signin.limit, RATE_LIMITS.signin.windowMs, now)).allowed).toBe(true);
    }
    expect((await rateLimit(key, RATE_LIMITS.signin.limit, RATE_LIMITS.signin.windowMs, now)).allowed).toBe(false);
  });

  it("enforces createOrg:3/24h", async () => {
    const key = "createOrg:4242";
    const now = Date.UTC(2027, 0, 2, 0, 0, 0);
    for (let i = 0; i < RATE_LIMITS.createOrg.limit; i++) {
      expect((await rateLimit(key, RATE_LIMITS.createOrg.limit, RATE_LIMITS.createOrg.windowMs, now)).allowed).toBe(true);
    }
    expect((await rateLimit(key, RATE_LIMITS.createOrg.limit, RATE_LIMITS.createOrg.windowMs, now)).allowed).toBe(false);
  });
});

describe("org scoping helpers", () => {
  it("seeds orgs owned by distinct accounts", async () => {
    const orgA = await seedOrg(db, { name: "A", ownerAccountId: 5001 });
    const orgB = await seedOrg(db, { name: "B", ownerAccountId: 5002 });
    const repoInA = await seedRepo(db, orgA, { ghOwner: "acme", ghName: "owned-by-a" });
    expect(orgA).not.toBe(orgB);
    expect(repoInA).toMatch(/^repo_[0-9a-f]{16}$/);
  });
});
