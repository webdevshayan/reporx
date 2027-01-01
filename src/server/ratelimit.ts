import "server-only";
import { ensureDb, getClient } from "@/db";

/**
 * DB-backed fixed-window rate limiter (docs/security.md §7). Serverless
 * instances are ephemeral — the rate_limits table survives. One atomic
 * upsert = increment + rollover (SQLite/Turso compatible).
 */
export interface RateLimitResult {
  allowed: boolean;
  count: number;
  retryAfterSec: number;
}

export const RATE_LIMITS = {
  signin: { limit: 5, windowMs: 15 * 60_000 },
  createOrg: { limit: 3, windowMs: 24 * 60 * 60_000 },
  addRepo: { limit: 10, windowMs: 60 * 60_000 },
  removeRepo: { limit: 30, windowMs: 60 * 60_000 },
  runReportNow: { limit: 5, windowMs: 60 * 60_000 },
  cronfail: { limit: 20, windowMs: 15 * 60_000 },
} as const;

export async function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): Promise<RateLimitResult> {
  await ensureDb();
  const client = getClient();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const res = await client.execute({
    sql: `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
          ON CONFLICT(key) DO UPDATE SET
            window_start = excluded.window_start,
            count = CASE WHEN rate_limits.window_start = excluded.window_start
                         THEN rate_limits.count + 1 ELSE 1 END
          RETURNING count`,
    args: [key, windowStart],
  });
  const count = Number(res.rows[0]?.count ?? 1);
  const windowEnd = windowStart + windowMs;
  return {
    allowed: count <= limit,
    count,
    retryAfterSec: Math.max(1, Math.ceil((windowEnd - now) / 1000)),
  };
}

/** IP extraction for public-route keys; never store raw IPs in logs. */
export function clientIpFromHeaders(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() ?? "unknown";
  return headers.get("x-real-ip") ?? "unknown";
}
