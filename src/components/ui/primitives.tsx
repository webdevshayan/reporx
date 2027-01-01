import type { CheckStatus, Severity } from "@/lib/checks-enum";

/**
 * UI primitives (RSC-safe — no client imports). Status/severity colors are
 * fixed, enum-driven maps (pdf.md §2 rule applied repo-wide).
 */
const STATUS_STYLES: Record<CheckStatus, string> = {
  pass: "bg-green-100 text-green-800",
  warn: "bg-amber-100 text-amber-800",
  fail: "bg-red-100 text-red-800",
  error: "bg-slate-100 text-slate-600",
  skipped: "bg-slate-100 text-slate-500",
};

const SEVERITY_STYLES: Record<Severity, string> = {
  critical: "bg-red-600 text-white",
  high: "bg-orange-600 text-white",
  medium: "bg-amber-500 text-white",
  low: "bg-lime-600 text-white",
};

export function StatusBadge({ status }: { status: CheckStatus }) {
  return (
    <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[status]}`}>
      {status}
    </span>
  );
}

export function SeverityBadge({ severity }: { severity: Severity }) {
  return (
    <span className={`inline-block rounded px-2 py-0.5 text-[10px] font-bold uppercase ${SEVERITY_STYLES[severity]}`}>
      {severity}
    </span>
  );
}

export function scoreColor(score: number): string {
  if (score >= 80) return "text-green-600";
  if (score >= 50) return "text-amber-600";
  return "text-red-600";
}
