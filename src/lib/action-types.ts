/**
 * Server-action result types (RSC-safe): components import the shape, never
 * the server module. Server actions follow docs/api.md §7 conventions.
 * `data` carries plain derived payloads (e.g. { enqueued: boolean }).
 */
export interface ActionError {
  code: "validate" | "auth" | "plan_gate" | "rate_limited" | "conflict" | "not_found" | "internal";
  message: string;
}

export type ActionResult = { ok: true; data?: unknown } | { ok: false; error: ActionError };

export type ServerAction = (
  prev: ActionResult | null,
  formData: FormData,
) => Promise<ActionResult>;
