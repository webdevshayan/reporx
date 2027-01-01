import "server-only";
import { verifyStripeSignature } from "@/server/stripe/adapter";

/**
 * POST /api/webhooks/stripe (docs/api.md §4, security.md §6.6): HMAC
 * signature verification with WEBHOOK_SECRET BEFORE any parsing or state
 * change. Unsigned/invalid/expired → 400, zero state change. This
 * deployment has no Stripe setup, so even validly-signed events are
 * rejected honestly until the real integration lands — no simulated
 * payment success.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) {
    return Response.json({ error: "webhooks_not_configured" }, { status: 400 });
  }
  const signature = request.headers.get("stripe-signature") ?? "";
  const payload = await request.text();
  if (!verifyStripeSignature(payload, signature, secret)) {
    // Forged/replayed/expired: rejected before any semantics are processed.
    return Response.json({ error: "invalid_signature" }, { status: 400 });
  }
  // Validly signed but the billing integration is not configured:
  // acknowledge nothing, change no state.
  return Response.json({ error: "webhooks_not_configured" }, { status: 400 });
}
