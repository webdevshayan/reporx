import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * StripeAdapter contract (docs/architecture.md §9): honest NotConfigured
 * implementation this session. Every method returns configured:false /
 * throws BillingNotConfigured — no simulated payment success anywhere.
 * Plan gating (free = 1 repo, org = 25) is enforced from the subscriptions
 * row directly, with zero Stripe involvement.
 */
export interface CheckoutSessionResult {
  configured: boolean;
  url?: string;
  reason?: string;
}

export interface PortalSessionResult {
  configured: boolean;
  url?: string;
  reason?: string;
}

export interface WebhookVerifyResult {
  configured: boolean;
  valid?: boolean;
  reason?: string;
}

export interface OrgPlanInfo {
  id: string;
  name: string;
}

export class BillingNotConfigured extends Error {
  constructor() {
    super("billing_not_configured");
    this.name = "BillingNotConfigured";
  }
}

export const PLAN_LIMITS: Record<"free" | "org", number> = {
  free: 1,
  org: 25,
};

export const PRICING_TIERS = [
  {
    id: "free",
    name: "Free",
    price: "$0",
    cadence: "forever",
    repoLimit: 1,
    features: ["Weekly PDF report for 1 repo", "9 checks per run", "Dashboard history + trend chart"],
  },
  {
    id: "org",
    name: "Org",
    price: "$29",
    cadence: "per month",
    repoLimit: 25,
    features: ["Weekly PDF reports for up to 25 repos", "9 checks per run", "Dashboard history + trend chart", "Email delivery"],
  },
] as const;

export interface StripeAdapter {
  readonly name: "resend-stripe" | "not-configured";
  isConfigured(): boolean;
  createCheckoutSession(org: OrgPlanInfo, priceId: string): Promise<CheckoutSessionResult>;
  createPortalSession(org: OrgPlanInfo): Promise<PortalSessionResult>;
  verifyWebhook(payload: string, signature: string): Promise<WebhookVerifyResult>;
}

export class NotConfiguredStripeAdapter implements StripeAdapter {
  readonly name = "not-configured" as const;

  isConfigured(): boolean {
    return Boolean(process.env.STRIPE_SECRET_KEY);
  }

  async createCheckoutSession(_org: OrgPlanInfo, _priceId: string): Promise<CheckoutSessionResult> {
    if (!this.isConfigured()) {
      return { configured: false, reason: "Stripe is not configured in this deployment." };
    }
    // Real checkout is a documented follow-up (architecture.md §9).
    throw new BillingNotConfigured();
  }

  async createPortalSession(_org: OrgPlanInfo): Promise<PortalSessionResult> {
    if (!this.isConfigured()) {
      return { configured: false, reason: "Stripe is not configured in this deployment." };
    }
    throw new BillingNotConfigured();
  }

  async verifyWebhook(_payload: string, _signature: string): Promise<WebhookVerifyResult> {
    if (!process.env.WEBHOOK_SECRET) {
      return { configured: false, reason: "webhook secret not configured" };
    }
    throw new BillingNotConfigured();
  }
}

export function getStripeAdapter(): StripeAdapter {
  return new NotConfiguredStripeAdapter();
}

/**
 * Stripe-style webhook signature verification (security.md §6.6):
 * signature = HMAC-SHA256(secret, `${timestamp}.${payload}`), header format
 * `t=<ts>,v1=<hex>`. Replay window: |now − t| ≤ 5 min. Timing-safe compare.
 */
export function verifyStripeSignature(
  payload: string,
  signatureHeader: string,
  secret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!secret || !signatureHeader) return false;
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((kv) => kv.split("=") as [string, string]),
  );
  const timestamp = parts["t"];
  const provided = parts["v1"];
  if (!timestamp || !provided) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  const REPLAY_TOLERANCE_MS = 5 * 60_000;
  if (Math.abs(nowMs - ts) > REPLAY_TOLERANCE_MS) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
