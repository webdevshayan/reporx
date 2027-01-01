"use client";

import { useActionState } from "react";
import { signIn } from "@/server/actions/orgs";
import type { ActionResult } from "@/lib/action-types";

/** Client shell for the sign-in server action (architecture.md §3.1). */
export function SigninForm() {
  const [state, formAction, pending] = useActionState<ActionResult | null, FormData>(signIn, null);
  return (
    <form action={formAction} className="mt-6 flex flex-col gap-3">
      <label className="flex flex-col gap-1 text-xs text-slate-500">
        GitHub personal access token
        <input
          name="pat"
          type="password"
          required
          placeholder="ghp_…"
          className="rounded border border-slate-300 px-3 py-2 font-mono text-sm text-slate-900"
        />
      </label>
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
      >
        {pending ? "Verifying…" : "Sign in"}
      </button>
      {state && !state.ok && <p className="text-sm text-red-600">{state.error.message}</p>}
    </form>
  );
}
