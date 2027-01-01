/**
 * Shared check-engine enums (RSC-safe, no server-only marker): components
 * and lib loaders import from here; src/server/checks/types re-exports.
 */
export type Severity = "critical" | "high" | "medium" | "low";
export type CheckStatus = "pass" | "warn" | "fail" | "error" | "skipped";
