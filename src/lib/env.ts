import "server-only";
import { z } from "zod";

/**
 * Environment contract (docs/architecture.md §6). Zod-validated. DATABASE_URL
 * is required in production; dev/CI boot on the file: fallback with a startup
 * log line (release-plan M1 acceptance 4). All other keys are optional at
 * boot and validated/required at their point of use via requireEnv().
 */

const DATABASE_URL_SHAPE =
  /^(file:|libsql:|https?:)/;

const serverlessFallback = "file:/tmp/reporx.db";
const devFallback = "file:./data/reporx.db";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_AUTH_TOKEN: z.string().min(1).optional(),
  /** Platform-injected alias for DATABASE_AUTH_TOKEN (Turso CLI default name). */
  TURSO_AUTH_TOKEN: z.string().min(1).optional(),
  GH_TOKEN: z.string().min(1).optional(),
  SESSION_SECRET: z.string().min(1).optional(),
  CRON_SECRET: z.string().min(1).optional(),
  LLM_BASE_URL: z.string().min(1).optional(),
  LLM_API_KEY: z.string().min(1).optional(),
  LLM_MODEL: z.string().min(1).optional(),
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).optional(),
  BLOB_READ_WRITE_TOKEN: z.string().min(1).optional(),
  /** Platform-connected Blob store id (OIDC auth; see server/pdf/store.ts). */
  BLOB_STORE_ID: z.string().min(1).optional(),
  STRIPE_SECRET_KEY: z.string().min(1).optional(),
  WEBHOOK_SECRET: z.string().min(1).optional(),
  ALLOW_PAT_SIGNIN: z.string().optional(),
  /** Public origin for canonical URLs/sitemap (SEO); falls back to VERCEL_URL. */
  APP_URL: z.string().min(1).optional(),
  /** Future GitHub OAuth App flow (documented follow-up, unused this session). */
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  VERCEL: z.string().optional(),
  /** Per-deployment URL injected by Vercel (e.g. "reporx-xyz.vercel.app"). */
  VERCEL_URL: z.string().min(1).optional(),
  /** Vercel's stable production domain (build+runtime injected). */
  VERCEL_PROJECT_PRODUCTION_URL: z.string().min(1).optional(),
});

let databaseDegraded = false;
let databaseConfigError: string | null = null;

function resolveDatabaseUrl(): string {
  const raw = process.env.DATABASE_URL?.trim();
  if (raw && raw.length > 0) {
    if (!DATABASE_URL_SHAPE.test(raw)) {
      // Build-safe: never throw at import time (Next build evaluates route
      // modules during page-data collection). The bad value fails loudly at
      // the first real connection via assertDatabaseConfigured().
      databaseConfigError =
        "DATABASE_URL must start with file:, libsql:, or http(s):";
      return raw;
    }
    return raw;
  }
  // Missing DATABASE_URL: degrade honestly on serverless (env not wired →
  // /api/health reports degraded:true per the env contract) and fall back to
  // a file DB in dev/CI with a startup log line. A bare production run
  // without DATABASE_URL fails loudly at first DB access, not at build.
  if (process.env.VERCEL !== undefined) {
    databaseDegraded = true;
    console.warn(
      "[env] DATABASE_URL unset on serverless — falling back to file:/tmp/reporx.db; /api/health reports degraded",
    );
    return serverlessFallback;
  }
  if (process.env.NODE_ENV === "production") {
    databaseDegraded = true;
    databaseConfigError = "DATABASE_URL is required in production (docs/architecture.md §6)";
    console.warn(`[env] ${databaseConfigError} — runtime DB access will fail loudly`);
    return serverlessFallback;
  }
  console.warn(
    "[env] DATABASE_URL unset — dev/CI fallback database at file:./data/reporx.db",
  );
  return devFallback;
}

// Empty-string env values (e.g. GH_TOKEN="" in CI) count as unset — optional
// keys tolerate them; required-key behavior is enforced at use time.
const envWithEmptyStripped: Record<string, string | undefined> = {};
for (const [key, value] of Object.entries(process.env)) {
  envWithEmptyStripped[key] = typeof value === "string" && value.trim() === "" ? undefined : value;
}

const parsed = envSchema.safeParse(envWithEmptyStripped);
if (!parsed.success) {
  const first = parsed.error.issues[0];
  throw new Error(`[env] invalid environment: ${first?.path.join(".")} (${first?.message})`);
}

export const DATABASE_URL = resolveDatabaseUrl();
/** Auth token for libsql:// — DATABASE_AUTH_TOKEN, or the Turso CLI alias. */
export const DATABASE_AUTH_TOKEN =
  process.env.DATABASE_AUTH_TOKEN ?? process.env.TURSO_AUTH_TOKEN;

/**
 * Public origin for canonical URLs, OpenGraph metadata, robots.txt and the
 * sitemap (SEO). Precedence: APP_URL → VERCEL_PROJECT_PRODUCTION_URL (Vercel's
 * stable production domain, injected at build+runtime) → VERCEL_URL
 * (per-deployment) → localhost (dev). Never logs — it is public info, but
 * keep the rule uniform.
 */
export function appUrl(): string {
  const explicit = process.env.APP_URL?.trim();
  if (explicit && /^https?:\/\//.test(explicit)) return explicit.replace(/\/+$/, "");
  const prodDomain = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (prodDomain) return `https://${prodDomain.replace(/\/+$/, "")}`;
  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) return `https://${vercelUrl.replace(/\/+$/, "")}`;
  return "http://localhost:3000";
}
/** True when the DB is the serverless temp-file fallback (not durable). */
export const DATABASE_DEGRADED = (): boolean => databaseDegraded;

/**
 * Hard-fail gate for the first REAL database access (never at build/import):
 * a bare production run without DATABASE_URL (or with a malformed one) fails
 * loudly here instead of breaking `next build`.
 */
export function assertDatabaseConfigured(): void {
  if (databaseConfigError !== null) {
    throw new Error(`[env] ${databaseConfigError}`);
  }
}

/** Blob credentials present: classic rw token OR a platform-connected store. */
export const HAS_BLOB_TOKEN = (): boolean =>
  Boolean(process.env.BLOB_READ_WRITE_TOKEN) || Boolean(process.env.BLOB_STORE_ID);

export const APP_VERSION = "0.1.0";

/**
 * Require a secret-ish env var at its point of use (never at boot, so
 * /api/health and static pages survive without every key). The returned value
 * is never logged anywhere — logging rule docs/security.md §2.4.
 */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim().length === 0) {
    throw new Error(`[env] ${name} is not configured`);
  }
  return value;
}

export function envFlag(name: string): boolean {
  const v = process.env[name];
  return v !== undefined && v !== "" && v !== "0" && v !== "false";
}
