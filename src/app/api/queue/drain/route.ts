import "server-only";
import { requireEnv } from "@/lib/env";
import { verifyCronSecret, bearerFromHeader } from "@/server/auth/cronauth";
import { runPipelineJob } from "@/server/report/pipeline";
import { rateLimit, RATE_LIMITS, clientIpFromHeaders } from "@/server/ratelimit";
import { getClient } from "@/db";
import { ensureDb } from "@/db";

/**
 * POST /api/queue/drain (docs/api.md §4): claim ONE due job and run the
 * pipeline with stage checkpointing within the 45 s wall budget. Body
 * optional {"max":1} capped at 1. GitHub Actions heartbeat (30 min) calls
 * this. Failed job → claimed:1, status failed, attempts, next_run_at.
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
    const ip = clientIpFromHeaders(request.headers);
    const verdict = await rateLimit(`cronfail:${ip}`, RATE_LIMITS.cronfail.limit, RATE_LIMITS.cronfail.windowMs);
    if (!verdict.allowed) return Response.json({ error: "too_many_requests" }, { status: 429 });
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const result = await runPipelineJob();
    if (result.status === "skipped") {
      return Response.json({ claimed: 0 }, { status: 200 });
    }
    if (result.status === "released") {
      return Response.json(
        { claimed: 1, job_id: result.jobId, status: "released", stage: result.stage, duration_ms: result.durationMs },
        { status: 200 },
      );
    }
    if (result.status === "failed") {
      // Read back attempts + next_run_at for the heartbeat's visibility.
      await ensureDb();
      const rows = await getClient().execute({
        sql: `SELECT attempts, run_at FROM report_jobs WHERE id = ?`,
        args: [result.jobId],
      });
      const attempts = Number(rows.rows[0]?.attempts ?? 0);
      const nextRunAt = rows.rows[0] ? Number(rows.rows[0].run_at) : null;
      return Response.json(
        {
          claimed: 1,
          job_id: result.jobId,
          status: "failed",
          attempts,
          next_run_at: nextRunAt,
          duration_ms: result.durationMs,
        },
        { status: 200 },
      );
    }
    return Response.json(
      {
        claimed: 1,
        job_id: result.jobId,
        status: "done",
        stage: result.stage,
        report_id: result.reportId,
        duration_ms: result.durationMs,
      },
      { status: 200 },
    );
  } catch {
    return Response.json({ ok: false, reason: "drain_failed" }, { status: 200 });
  }
}
