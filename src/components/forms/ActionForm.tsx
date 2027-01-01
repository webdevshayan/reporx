"use client";

import { useActionState } from "react";
import type { ActionResult, ServerAction } from "@/lib/action-types";

/**
 * Small form shell island (architecture.md §3.1): wraps a server action with
 * useActionState for friendly inline errors. Props are plain strings —
 * secrets never cross the RSC boundary. Actions themselves are passed as
 * props from RSC pages (Server Actions are the sanctioned mutation path).
 */
export function ActionForm({
  action,
  fields,
  submitLabel,
  className,
  buttonClassName,
  hiddenFields = {},
  confirm,
}: {
  action: ServerAction;
  fields?: Array<{ name: string; placeholder?: string; type?: string; label?: string; required?: boolean }>;
  submitLabel: string;
  className?: string;
  buttonClassName?: string;
  hiddenFields?: Record<string, string>;
  confirm?: string;
}) {
  const [state, formAction, pending] = useActionState<ActionResult | null, FormData>(
    async (prev, formData) => {
      if (confirm && !window.confirm(confirm)) {
        return { ok: false, error: { code: "validate", message: "Cancelled." } };
      }
      return action(prev, formData);
    },
    null,
  );

  return (
    <form action={formAction} className={className ?? "flex flex-wrap items-start gap-2"}>
      {Object.entries(hiddenFields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {fields?.map((field) => (
        <label key={field.name} className="flex flex-col gap-1 text-xs text-slate-500">
          {field.label}
          <input
            name={field.name}
            type={field.type ?? "text"}
            placeholder={field.placeholder}
            required={field.required}
            className="rounded border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
          />
        </label>
      ))}
      <button
        type="submit"
        disabled={pending}
        className={
          buttonClassName ??
          "rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
        }
      >
        {pending ? "Working…" : submitLabel}
      </button>
      {state && !state.ok && (
        <p className="w-full text-xs text-red-600">{state.error.message}</p>
      )}
    </form>
  );
}
