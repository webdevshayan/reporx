import "server-only";
import { timingSafeEqual } from "node:crypto";

/**
 * Constant-time bearer-token comparison for /api/cron/weekly and
 * /api/queue/drain (docs/security.md §3.3, §6.7). Fails closed when
 * CRON_SECRET is unset. Length mismatch still performs a compare to keep
 * timing flat, then rejects.
 */
export function verifyCronSecret(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) {
    timingSafeEqual(a, Buffer.alloc(a.length, b.subarray(0, Math.min(b.length, a.length))));
    return false;
  }
  return timingSafeEqual(a, b);
}

/** Extract the bearer token from an Authorization header value. */
export function bearerFromHeader(header: string | null): string {
  if (!header) return "";
  const m = /^[Bb]earer\s+(.+)$/.exec(header.trim());
  return m?.[1] ?? "";
}
