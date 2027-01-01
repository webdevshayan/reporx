import "server-only";
import { ensureDb, getClient } from "@/db";
import { APP_VERSION, DATABASE_DEGRADED } from "@/lib/env";

/**
 * GET /api/health (docs/api.md §4): liveness + DB ping. db:"down" still
 * returns 200 with ok:false (liveness != readiness). No secrets or env
 * echoes. Degraded mode (serverless temp-file DB fallback) surfaces as
 * degraded:true.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(): Promise<Response> {
  let db: "up" | "down" = "up";
  try {
    await ensureDb();
    const client = getClient();
    const ping = client.execute("SELECT 1");
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("db ping timeout")), 3000),
    );
    await Promise.race([ping, timeout]);
  } catch {
    db = "down";
  }
  const ok = db === "up" && !DATABASE_DEGRADED();
  return Response.json(
    {
      ok,
      db,
      degraded: DATABASE_DEGRADED(),
      version: APP_VERSION,
      time: new Date().toISOString(),
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
