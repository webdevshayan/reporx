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
  GH_TOKEN: z.string().min(1).optional(),
  SESSION_SECRET: z.string().min(1).optional(),
  CRON_SECRET: z.string().min(1).optional(),
  LLM_BASE_URL: z.string().min(1).optional(),
  LLM_API_KEY: z.string().min(1).optional(),
  LLM_MODEL: z.string().min(1).optional(),
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).optional(),
  BLOB_READ_WRITE_TOKEN: z.string().min(1).optional(),
  STRIPE_SECRET_KEY: z.string().min(1).optional(),
  WEBHOOK_SECRET: z.string().min(1).optional(),
  ALLOW_PAT_SIGNIN: z.string().optional(),
  VERCEL: z.string().optional(),
});

let databaseDegraded = false;

function resolveDatabaseUrl(): string {
  const raw = process.env.DATABASE_URL?.trim();
  if (raw && raw.length > 0) {
    if (!DATABASE_URL_SHAPE.test(raw)) {
      throw new Error(
        `[env] DATABASE_URL must start with file:, libsql:, or http(s): — refusing to boot`,
      );
    }
    return raw;
  }
  // Missing DATABASE_URL: hard-fail a bare production run, degrade honestly
  // on Vercel (env not wired → /api/health reports degraded:true) and fall
  // back to a file DB in dev/CI with a startup log line.
  if (process.env.NODE_ENV === "production" && process.env.VERCEL === undefined) {
    throw new Error(`[env] DATABASE_URL is required in production (docs/architecture.md §6)`);
  }
  if (process.env.VERCEL !== undefined) {
    databaseDegraded = true;
    console.warn(
      "[env] DATABASE_URL unset on serverless — falling back to file:/tmp/reporx.db; /api/health reports degraded",
    );
    return serverlessFallback;
  }
  databaseDegraded = false;
  console.warn(
    "[env] DATABASE_URL unset — dev/CI fallback database at file:./data/reporx.db",
  );
  return devFallback;
}

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const first = parsed.error.issues[0];
  throw new Error(`[env] invalid environment: ${first?.path.join(".")} (${first?.message})`);
}

export const DATABASE_URL = resolveDatabaseUrl();
export const DATABASE_AUTH_TOKEN = process.env.DATABASE_AUTH_TOKEN;
/** True when the DB is the serverless temp-file fallback (not durable). */
export const DATABASE_DEGRADED = (): boolean => databaseDegraded;

export const HAS_BLOB_TOKEN = (): boolean =>
  Boolean(process.env.BLOB_READ_WRITE_TOKEN);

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
