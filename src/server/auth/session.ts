import "server-only";
import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { eq } from "drizzle-orm";
import { ensureDb, getDb } from "@/db";
import { sessions } from "@/db/schema";
import { decryptSecret, encryptSecret } from "./crypto";
import { envFlag } from "@/lib/env";

/**
 * Session auth (docs/security.md §3.1): PAT sign-in behind
 * ALLOW_PAT_SIGNIN. Sessions carry the user's GitHub token AES-256-GCM
 * encrypted at rest; the cookie holds the opaque session id only — the
 * token never touches the cookie. httpOnly + Secure + SameSite=Lax.
 */

export const SESSION_COOKIE = "repo_rx_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface SessionUser {
  sessionId: string;
  accountId: number;
  login: string;
  ghToken: string;
}

export function patSigninEnabled(): boolean {
  return envFlag("ALLOW_PAT_SIGNIN");
}

export interface GitHubUserVerification {
  id: number;
  login: string;
}

/** Verify a PAT against GitHub (GET /user). Injectable fetch for tests. */
export async function verifyGitHubPat(
  pat: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubUserVerification | null> {
  try {
    const res = await fetchImpl("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "reporx-auth",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { id?: number; login?: string };
    if (typeof json.id !== "number" || typeof json.login !== "string") return null;
    return { id: json.id, login: json.login };
  } catch {
    return null;
  }
}

/** Create a session row for a verified account. Returns the cookie value. */
export async function createSession(
  verification: GitHubUserVerification,
  ghToken: string,
  now: number = Date.now(),
): Promise<string> {
  await ensureDb();
  const db = getDb();
  const sessionId = randomBytes(32).toString("hex");
  await db.insert(sessions).values({
    id: sessionId,
    accountId: verification.id,
    login: verification.login,
    ghTokenEncrypted: encryptSecret(ghToken),
    expiresAt: now + SESSION_TTL_MS,
    createdAt: now,
  });
  return sessionId;
}

/** Resolve a session id to the user (expiry checked; token decrypted). */
export async function getSessionById(sessionId: string, now: number = Date.now()): Promise<SessionUser | null> {
  await ensureDb();
  const db = getDb();
  const rows = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.expiresAt <= now) return null;
  let ghToken: string;
  try {
    ghToken = decryptSecret(row.ghTokenEncrypted);
  } catch {
    // Tampered/corrupt ciphertext (or a rotated SESSION_SECRET) must NOT turn
    // every authenticated route into a 500 — the session is simply invalid and
    // the user re-signs in. Ids-only log line, never token material (security.md §2.4).
    console.error(
      JSON.stringify({ event: "session_token_decrypt_failed", account_id: row.accountId }),
    );
    return null;
  }
  return {
    sessionId: row.id,
    accountId: row.accountId,
    login: row.login,
    ghToken,
  };
}

export async function destroySession(sessionId: string): Promise<void> {
  await ensureDb();
  const db = getDb();
  await db.delete(sessions).where(eq(sessions.id, sessionId));
}

export function sessionCookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

// ── Request-context helpers (thin; test seams below) ──────────────────────

let testSessionOverride: SessionUser | null = null;
let testSessionCleared = false;

export function __setTestSession(session: SessionUser | null): void {
  testSessionOverride = session;
  testSessionCleared = session === null;
}

/** Read the current session from the request cookie (or the test override). */
export async function getCurrentSession(): Promise<SessionUser | null> {
  if (testSessionCleared) return null;
  if (testSessionOverride) return testSessionOverride;
  const store = await cookies();
  const sessionId = store.get(SESSION_COOKIE)?.value;
  if (!sessionId) return null;
  return getSessionById(sessionId);
}

export async function setSessionCookie(sessionId: string): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE, sessionId, sessionCookieOptions(SESSION_TTL_MS / 1000));
}

export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
}
