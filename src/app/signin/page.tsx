import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { getCurrentSession, patSigninEnabled } from "@/server/auth/session";
import { SigninForm } from "./SigninForm";

/** /signin (docs/api.md §2): PAT sign-in behind ALLOW_PAT_SIGNIN; dynamic. */
export const dynamic = "force-dynamic";

// Gated surface — never indexed (SEO review).
export const metadata: Metadata = {
  title: "Sign in",
  robots: { index: false, follow: false },
};

export default async function SigninPage() {
  const session = await getCurrentSession();
  if (session) redirect("/dashboard");

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 py-16">
      <h1 className="text-2xl font-bold tracking-tight text-slate-900">Sign in to RepoRx</h1>
      <p className="mt-2 text-sm text-slate-600">
        Paste a GitHub personal access token. It is stored encrypted (AES-256-GCM) and used
        server-side only — it never touches your browser.
      </p>
      {patSigninEnabled() ? (
        <SigninForm />
      ) : (
        <p className="mt-6 rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          Token sign-in is disabled in this deployment (ALLOW_PAT_SIGNIN unset).
        </p>
      )}
      <p className="mt-6 text-xs text-slate-400">
        OAuth sign-in via a GitHub OAuth App is the documented follow-up (docs/security.md §3.2).
      </p>
    </main>
  );
}
