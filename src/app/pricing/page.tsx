import Link from "next/link";
import type { Metadata } from "next";
import { getStripeAdapter, PRICING_TIERS } from "@/server/stripe/adapter";

/** Pricing page (docs/api.md §2): honest Stripe notice when unset; dynamic so
 * canonical/OG resolve the runtime origin (see landing page note). */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Pricing",
  description:
    "RepoRx plans: Free forever for 1 repo, Org at $29/month for up to 25 repos. Weekly PDF repo health reports, 9 checks per run, dashboard history and trend charts.",
  alternates: { canonical: "/pricing" },
  openGraph: {
    url: "/pricing",
    title: "RepoRx pricing",
    description:
      "Free forever for 1 repo, Org at $29/month for up to 25 repos. Weekly PDF repo health reports with 9 checks per run.",
  },
};

export default function PricingPage() {
  const configured = getStripeAdapter().isConfigured();
  return (
    <main className="mx-auto max-w-4xl px-6 py-16">
      <h1 className="text-3xl font-bold tracking-tight text-slate-900">Pricing</h1>
      <p className="mt-2 text-slate-600">
        Weekly repo health reports as a PDF in your inbox. Start free, upgrade when you add more
        repositories.
      </p>

      {!configured && (
        <div className="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800">
          Stripe is not configured in this deployment — plans are fixed to Free. Real checkout is a
          documented follow-up; no payment action is available or simulated here.
        </div>
      )}

      <div className="mt-10 grid gap-6 md:grid-cols-2">
        {PRICING_TIERS.map((tier) => (
          <div key={tier.id} className="rounded-lg border border-slate-200 p-8">
            <p className="text-lg font-semibold text-slate-900">{tier.name}</p>
            <p className="mt-1 text-3xl font-bold text-slate-900">
              {tier.price}
              <span className="text-sm font-normal text-slate-500"> {tier.cadence}</span>
            </p>
            <p className="mt-2 text-sm text-slate-600">
              Up to {tier.repoLimit} repo{tier.repoLimit === 1 ? "" : "s"} per workspace.
            </p>
            <ul className="mt-4 flex flex-col gap-1 text-sm text-slate-600">
              {tier.features.map((f) => (
                <li key={f}>· {f}</li>
              ))}
            </ul>
            <Link
              href="/signin"
              className="mt-6 inline-block rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500"
            >
              {tier.id === "free" ? "Start free" : configured ? "Upgrade" : "Sign in (Free active)"}
            </Link>
          </div>
        ))}
      </div>
    </main>
  );
}
