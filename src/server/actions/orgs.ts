"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { eq, and, sql } from "drizzle-orm";
import { ensureDb, getDb } from "@/db";
import { orgs, repos, subscriptions } from "@/db/schema";
import { hexId } from "@/lib/ids";
import { rateLimit, RATE_LIMITS, clientIpFromHeaders } from "@/server/ratelimit";
import { getCurrentSession, createSession, patSigninEnabled, verifyGitHubPat, setSessionCookie, clearSessionCookie, destroySession } from "@/server/auth/session";
import { headers } from "next/headers";
import { PLAN_LIMITS } from "@/server/stripe/adapter";
import { enqueueAndDrainNow } from "@/server/report/run-now";
import { RestGitHubClient } from "@/server/github/client";
import type { ActionResult, ActionError } from "@/lib/action-types";

/**
 * Server actions (docs/api.md §3). Every action follows the five-step
 * contract (architecture.md §3): Zod-validate → resolve session → resolve
 * org membership from the session → enforce gates → revalidate. Errors are
 * typed ActionErrors rendered as friendly UI messages.
 */

export type { ActionResult, ActionError };

const GITHUB_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const createOrgInput = z.object({ name: z.string().min(1).max(64).trim() });
const addRepoInput = z.object({
  orgId: z.string().min(1).max(64),
  ghOwner: z.string().regex(GITHUB_SLUG, "invalid GitHub owner"),
  ghName: z.string().regex(GITHUB_SLUG, "invalid GitHub repo name"),
});
const repoIdInput = z.object({ repoId: z.string().min(1).max(64) });

function failure(error: ActionError): { ok: false; error: ActionError } {
  return { ok: false, error };
}

// ── Sign-in / sign-out ────────────────────────────────────────────────────

const signInInput = z.object({ pat: z.string().min(8).max(255) });

export async function signIn(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  if (!patSigninEnabled()) {
    return failure({ code: "auth", message: "Token sign-in is disabled in this deployment." });
  }
  const parsed = signInInput.safeParse({ pat: String(formData.get("pat") ?? "") });
  if (!parsed.success) {
    return failure({ code: "validate", message: "Enter a GitHub personal access token." });
  }
  const hdrs = await headers();
  const ip = clientIpFromHeaders(hdrs);
  const limiter = await rateLimit(`signin:${ip}`, RATE_LIMITS.signin.limit, RATE_LIMITS.signin.windowMs);
  if (!limiter.allowed) {
    return failure({ code: "rate_limited", message: `Too many attempts. Try again in ${Math.ceil(limiter.retryAfterSec / 60)} minutes.` });
  }
  const verification = await verifyGitHubPat(parsed.data.pat);
  if (!verification) {
    // Generic failure — never distinguish invalid token vs GitHub outage.
    return failure({ code: "auth", message: "Sign-in failed. Check the token and try again." });
  }
  const sessionId = await createSession(verification, parsed.data.pat);
  await setSessionCookie(sessionId);
  redirect("/dashboard");
}

export async function signOut(): Promise<void> {
  const session = await getCurrentSession();
  if (session) {
    await destroySession(session.sessionId);
  }
  await clearSessionCookie();
  redirect("/signin");
}

// ── createOrg ─────────────────────────────────────────────────────────────

export async function createOrg(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const session = await getCurrentSession();
  if (!session) return failure({ code: "auth", message: "Sign in first." });

  const parsed = createOrgInput.safeParse({ name: String(formData.get("name") ?? "") });
  if (!parsed.success) {
    return failure({ code: "validate", message: "Workspace name must be 1–64 characters." });
  }
  const limiter = await rateLimit(
    `createOrg:${session.accountId}`,
    RATE_LIMITS.createOrg.limit,
    RATE_LIMITS.createOrg.windowMs,
  );
  if (!limiter.allowed) {
    return failure({ code: "rate_limited", message: "Too many workspaces created recently. Try again later." });
  }
  await ensureDb();
  const db = getDb();
  const id = hexId("org_");
  await db.insert(orgs).values({
    id,
    ownerAccountId: session.accountId,
    name: parsed.data.name,
    plan: "free",
    createdAt: Date.now(),
  });
  await db.insert(subscriptions).values({
    id: hexId("sub_"),
    orgId: id,
    plan: "free",
    status: "none",
    provider: "none",
  });
  revalidatePath("/dashboard");
  return { ok: true };
}

// ── addRepo ───────────────────────────────────────────────────────────────

export async function addRepo(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const session = await getCurrentSession();
  if (!session) return failure({ code: "auth", message: "Sign in first." });

  const parsed = addRepoInput.safeParse({
    orgId: String(formData.get("orgId") ?? ""),
    ghOwner: String(formData.get("ghOwner") ?? "").trim(),
    ghName: String(formData.get("ghName") ?? "").trim(),
  });
  if (!parsed.success) {
    return failure({ code: "validate", message: "owner/name must be valid GitHub slugs." });
  }
  const { orgId, ghOwner, ghName } = parsed.data;

  await ensureDb();
  const db = getDb();

  // Membership from the session — a client-supplied org id is accepted only
  // if it is one of the caller's own orgs (security.md §6.2 mitigation).
  const orgRows = await db
    .select({ id: orgs.id })
    .from(orgs)
    .where(and(eq(orgs.id, orgId), eq(orgs.ownerAccountId, session.accountId)))
    .limit(1);
  const org = orgRows[0];
  if (!org) {
    return failure({ code: "not_found", message: "Workspace not found." });
  }

  const limiter = await rateLimit(`addRepo:${orgId}`, RATE_LIMITS.addRepo.limit, RATE_LIMITS.addRepo.windowMs);
  if (!limiter.allowed) {
    return failure({ code: "rate_limited", message: "Too many repos added recently. Try again later." });
  }

  // Plan gate, read server-side from the subscriptions row (§6.8).
  const subRows = await db
    .select({ plan: subscriptions.plan })
    .from(subscriptions)
    .where(eq(subscriptions.orgId, orgId))
    .limit(1);
  const plan = subRows[0]?.plan ?? "free";
  const repoCountRows = await db
    .select({ count: sql<number>`count(*)` })
    .from(repos)
    .where(and(eq(repos.orgId, orgId), sql`removed_at IS NULL`));
  const currentCount = Number(repoCountRows[0]?.count ?? 0);
  if (currentCount >= PLAN_LIMITS[plan]) {
    return failure({
      code: "plan_gate",
      message: `The ${plan === "free" ? "Free" : "Org"} plan allows ${PLAN_LIMITS[plan]} repo${PLAN_LIMITS[plan] === 1 ? "" : "s"} per workspace. Upgrade to add more.`,
    });
  }

  // Repo must exist and be accessible with the session user's token.
  const github = new RestGitHubClient(session.ghToken);
  const meta = await github.repoMeta(ghOwner, ghName);
  if (!meta.exists) {
    return failure({ code: "not_found", message: "Repository not found or not accessible with your token." });
  }

  try {
    await db.insert(repos).values({
      id: hexId("repo_"),
      orgId,
      ghOwner,
      ghName,
      defaultBranch: meta.defaultBranch,
      isPrivate: meta.isPrivate ? 1 : 0,
      addedAt: Date.now(),
    });
  } catch {
    return failure({ code: "conflict", message: "That repository is already in this workspace." });
  }
  revalidatePath("/dashboard");
  return { ok: true };
}

// ── removeRepo ────────────────────────────────────────────────────────────

export async function removeRepo(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const session = await getCurrentSession();
  if (!session) return failure({ code: "auth", message: "Sign in first." });

  const parsed = repoIdInput.safeParse({ repoId: String(formData.get("repoId") ?? "") });
  if (!parsed.success) return failure({ code: "validate", message: "Invalid repository id." });
  const repoId = parsed.data.repoId;

  const limiter = await rateLimit(
    `removeRepo:${session.accountId}`,
    RATE_LIMITS.removeRepo.limit,
    RATE_LIMITS.removeRepo.windowMs,
  );
  if (!limiter.allowed) {
    return failure({ code: "rate_limited", message: "Too many removals recently. Try again later." });
  }

  await ensureDb();
  const db = getDb();
  // Ownership via the session join — foreign repo ids are indistinguishable
  // from missing ones (no existence oracle).
  const rows = await db
    .select({ id: repos.id })
    .from(repos)
    .innerJoin(orgs, eq(repos.orgId, orgs.id))
    .where(and(eq(repos.id, repoId), eq(orgs.ownerAccountId, session.accountId)))
    .limit(1);
  if (!rows[0]) {
    return failure({ code: "not_found", message: "Repository not found." });
  }
  await db.update(repos).set({ removedAt: Date.now() }).where(eq(repos.id, repoId));
  revalidatePath("/dashboard");
  return { ok: true };
}

// ── runReportNow ──────────────────────────────────────────────────────────

export async function runReportNow(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const session = await getCurrentSession();
  if (!session) return failure({ code: "auth", message: "Sign in first." });

  const parsed = repoIdInput.safeParse({ repoId: String(formData.get("repoId") ?? "") });
  if (!parsed.success) return failure({ code: "validate", message: "Invalid repository id." });
  const repoId = parsed.data.repoId;

  await ensureDb();
  const db = getDb();
  const rows = await db
    .select({ repoId: repos.id, orgId: repos.orgId, plan: subscriptions.plan })
    .from(repos)
    .innerJoin(orgs, eq(repos.orgId, orgs.id))
    .leftJoin(subscriptions, eq(subscriptions.orgId, orgs.id))
    .where(and(eq(repos.id, repoId), eq(orgs.ownerAccountId, session.accountId), sql`removed_at IS NULL`))
    .limit(1);
  const repo = rows[0];
  if (!repo) {
    return failure({ code: "not_found", message: "Repository not found." });
  }

  const limiter = await rateLimit(`runReportNow:${repo.orgId}`, RATE_LIMITS.runReportNow.limit, RATE_LIMITS.runReportNow.windowMs);
  if (!limiter.allowed) {
    return failure({ code: "rate_limited", message: "Manual runs are limited to 5 per hour per workspace." });
  }

  // Plan gate re-check (defense in depth — §6.8).
  const plan = repo.plan ?? "free";
  const repoCountRows = await db
    .select({ count: sql<number>`count(*)` })
    .from(repos)
    .where(and(eq(repos.orgId, repo.orgId), sql`removed_at IS NULL`));
  const currentCount = Number(repoCountRows[0]?.count ?? 0);
  if (currentCount > PLAN_LIMITS[plan]) {
    return failure({ code: "plan_gate", message: "Workspace exceeds its plan's repo limit." });
  }

  // Enqueue for the in-progress period, then attempt an immediate in-request
  // drain (≤45 s pipeline wall budget inside the 60 s function budget) so the
  // dashboard flips to the score without a reload. Deadline/failure leaves the
  // job queued for the 30-minute heartbeat.
  const runNow = await enqueueAndDrainNow(repo.orgId, repo.repoId);
  revalidatePath("/dashboard");
  return {
    ok: true,
    data: {
      enqueued: runNow.enqueued,
      drained: runNow.drained,
      jobStatus: runNow.jobStatus,
    },
  };
}
