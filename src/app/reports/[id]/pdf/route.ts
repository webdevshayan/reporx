import "server-only";
import { getCurrentSession } from "@/server/auth/session";
import { loadReportData } from "@/lib/report-data";

/**
 * GET /reports/{id}/pdf (docs/pdf.md §7): org-scoped PDF delivery.
 * 1. Session + membership check via the loadReportData auth path.
 * 2. pdf_url null → 404 (PDFs are job-produced; never generated on GET).
 * 3. Authorized + stored → 302 to the Blob URL with Cache-Control: no-store.
 * No inline generation on GET, ever.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  _request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const session = await getCurrentSession();
  if (!session) {
    return new Response("not found", { status: 404 });
  }
  const { id } = await ctx.params;
  const data = await loadReportData(id, { accountId: session.accountId });
  if (data === "not_found" || data.pdfUrl === null) {
    // Foreign/missing/unstored are indistinguishable (no existence oracle).
    return new Response("not found", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: data.pdfUrl,
      "Cache-Control": "no-store",
    },
  });
}
