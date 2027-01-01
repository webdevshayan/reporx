import "server-only";
import { requireEnv } from "@/lib/env";
import { verifyCronSecret, bearerFromHeader } from "@/server/auth/cronauth";
import { enqueueDueWeekly } from "@/server/report/queue";
import { rateLimit, RATE_LIMITS, clientIpFromHeaders } from "@/server/ratelimit";

/**
 * POST /api/cron/weekly (docs/api.md §4): the pulse. Bearer CRON_SECRET,
 * timing-safe compare. Computes the completed period and enqueues missing
 * weekly reports idempotently. Safe to call any number of times.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: Request): Promise<Response> {
  let secret: string;
  try {
    secret = requireEnv("CRON_SECRET");
  } catch {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const provided = bearerFromHeader(request.headers.get("authorization"));
  if (!verifyCronSecret(secret, provided)) {
    // Failures rate-limited per IP (security.md §6.7).
    const ip = clientIpFromHeaders(request.headers);
    const verdict = await rateLimit(`cronfail:${ip}`, RATE_LIMITS.cronfail.limit, RATE_LIMITS.cronfail.windowMs);
    if (!verdict.allowed) return Response.json({ error: "too_many_requests" }, { status: 429 });
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const result = await enqueueDueWeekly();
    return Response.json(result, { status: 200 });
  } catch {
    // Machine endpoints return 200 with ok:false for robust parseable results.
    return Response.json({ ok: false, reason: "pulse_failed" }, { status: 200 });
  }
}
