import { getCurrentSession } from "@/server/auth/session";
import { loadBillingData } from "@/lib/dashboard-data";
import { getStripeAdapter, PRICING_TIERS } from "@/server/stripe/adapter";

/** Billing page (docs/api.md §2): plan status + honest NotConfigured notice. */
export const dynamic = "force-dynamic";

export default async function BillingPage() {
  const session = await getCurrentSession();
  if (!session) return null;
  const rows = await loadBillingData({ accountId: session.accountId });
  const stripe = getStripeAdapter();
  const configured = stripe.isConfigured();

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-bold text-slate-900">Billing</h1>

      {!configured && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800">
          Billing is not configured in this deployment — plans are fixed to Free. Real checkout is
          a documented follow-up. No payment action is available or simulated here.
        </div>
      )}

      {rows.map((row) => (
        <section key={row.orgId} className="rounded-lg border border-slate-200 bg-white p-6">
          <h2 className="text-lg font-semibold text-slate-900">{row.name}</h2>
          <dl className="mt-3 grid grid-cols-2 gap-x-8 gap-y-2 text-sm">
            <dt className="text-slate-500">plan</dt>
            <dd className="font-medium text-slate-900">{row.plan}</dd>
            <dt className="text-slate-500">status</dt>
            <dd className="font-medium text-slate-900">{row.status}</dd>
            <dt className="text-slate-500">provider</dt>
            <dd className="font-medium text-slate-900">{row.provider}</dd>
            <dt className="text-slate-500">period end</dt>
            <dd className="font-medium text-slate-900">
              {row.periodEnd ? new Date(row.periodEnd).toISOString().slice(0, 10) : "—"}
            </dd>
            <dt className="text-slate-500">usage</dt>
            <dd className="font-medium text-slate-900">
              {row.reposUsed}/{row.repoLimit} repos
            </dd>
          </dl>
          <div className="mt-4">
            <button
              type="button"
              disabled
              title={configured ? "Unavailable" : "Stripe not configured in this deployment"}
              className="rounded-md bg-slate-200 px-4 py-2 text-sm font-medium text-slate-500"
            >
              Upgrade to Org
            </button>
            {!configured && (
              <p className="mt-2 text-xs text-slate-500">
                Upgrade requires Stripe configuration (STRIPE_SECRET_KEY). Gating is enforced from
                your workspace&apos;s subscription row regardless.
              </p>
            )}
          </div>
        </section>
      ))}

      <section className="rounded-lg border border-slate-200 bg-white p-6">
        <h2 className="mb-3 text-sm font-semibold text-slate-900">Plan tiers</h2>
        <div className="grid gap-4 md:grid-cols-2">
          {PRICING_TIERS.map((tier) => (
            <div key={tier.id} className="rounded border border-slate-200 p-4">
              <p className="font-semibold text-slate-900">{tier.name}</p>
              <p className="text-sm text-slate-500">
                {tier.price} {tier.cadence} · up to {tier.repoLimit} repo{tier.repoLimit === 1 ? "" : "s"}
              </p>
              <ul className="mt-2 text-xs text-slate-500">
                {tier.features.map((f) => (
                  <li key={f}>· {f}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
