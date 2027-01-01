import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getCurrentSession } from "@/server/auth/session";

export const dynamic = "force-dynamic";

// Gated surface — never indexed (SEO review): /dashboard, /dashboard/billing,
// /dashboard/reports/* all inherit this noindex via the layout.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await getCurrentSession();
  if (!session) redirect("/signin");
  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-3">
          <Link href="/dashboard" className="text-lg font-bold tracking-tight">
            Repo<span className="text-blue-600">Rx</span>
          </Link>
          <nav className="flex items-center gap-4 text-sm">
            <Link href="/dashboard/billing" className="text-slate-600 hover:text-slate-900">
              Billing
            </Link>
            <span className="text-slate-400">·</span>
            <span className="text-slate-500">{session.login}</span>
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-6 py-8">{children}</main>
    </div>
  );
}
