import Link from "next/link";
import type { Metadata } from "next";

/**
 * Landing page — public marketing surface. Dynamic so the canonical/OG URLs
 * resolve the runtime origin (APP_URL) instead of whatever existed at build
 * time; the page is trivially cheap to render.
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  openGraph: {
    url: "/",
    title: "RepoRx — weekly repo health reports",
    description:
      "Add the repos you maintain. Every week RepoRx runs a check engine over each one, renders a PDF from the same data the dashboard shows, and emails it to you.",
  },
};

export default function LandingPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-5xl flex-col px-6 py-16">
      <header className="flex items-center justify-between">
        <span className="text-lg font-bold tracking-tight">
          Repo<span className="text-blue-600">Rx</span>
        </span>
        <nav className="flex items-center gap-4 text-sm">
          <Link href="/pricing" className="text-slate-600 hover:text-slate-900">
            Pricing
          </Link>
          <Link
            href="/dashboard"
            className="rounded-md bg-slate-900 px-3 py-1.5 font-medium text-white hover:bg-slate-700"
          >
            Dashboard
          </Link>
        </nav>
      </header>

      <section className="mt-24 text-center">
        <h1 className="text-5xl font-bold tracking-tight text-slate-900">
          Weekly repo health reports,
          <br />
          <span className="text-blue-600">as a PDF in your inbox.</span>
        </h1>
        <p className="mx-auto mt-6 max-w-2xl text-lg text-slate-600">
          Add the repos you maintain. Every week RepoRx runs a check engine over
          each one — dependency advisories, committed secrets, hygiene signals —
          summarizes the results with an LLM (from structured check data only,
          never your code), renders a PDF from the same data the dashboard
          shows, and emails it to you.
        </p>
        <div className="mt-10 flex items-center justify-center gap-4">
          <Link
            href="/signin"
            className="rounded-md bg-blue-600 px-6 py-3 font-semibold text-white hover:bg-blue-500"
          >
            Sign in with a GitHub token
          </Link>
          <Link
            href="/pricing"
            className="rounded-md border border-slate-300 px-6 py-3 font-semibold text-slate-700 hover:bg-slate-50"
          >
            See pricing
          </Link>
        </div>
      </section>

      <section className="mt-24 grid gap-6 md:grid-cols-3">
        {[
          {
            title: "9 checks, weekly",
            body: "Dependency audit, outdated deps, TODO density, test signals, license validity, commit freshness, secret scan, large files, dependency count.",
          },
          {
            title: "Private by design",
            body: "The LLM receives structured check metadata only — no code, no file contents, no secrets, no author emails. Verified by a CI canary test.",
          },
          {
            title: "Idempotent pipeline",
            body: "A daily cron pulse enqueues reports for repos whose ISO-week boundary is due; UNIQUE constraints guarantee cron reruns never duplicate.",
          },
        ].map((card) => (
          <div key={card.title} className="rounded-lg border border-slate-200 p-6">
            <h2 className="font-semibold text-slate-900">{card.title}</h2>
            <p className="mt-2 text-sm text-slate-600">{card.body}</p>
          </div>
        ))}
      </section>

      <footer className="mt-auto pt-24 text-center text-xs text-slate-400">
        RepoRx · weekly repo health · docs in /docs
      </footer>
    </main>
  );
}
