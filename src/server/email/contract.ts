import "server-only";

/**
 * EmailSender contract (docs/api.md §5). Both implementations receive the
 * SAME input contract and are covered by the same unit tests.
 */
export interface SendReportEmailInput {
  to: string; // owner account's report-recipient address
  repoName: string; // "owner/name"
  periodLabel: string; // "2026-12-21 → 2026-12-27"
  healthScore: number;
  topIssues: Array<{ title: string }>; // titles only — no findings detail in email body
  pdfAttachment: { name: string; base64: string } | null; // null when pdf absent
  reportUrl: string; // dashboard deep link
}

export type SendResult =
  | { status: "sent"; providerRef: string }
  | { status: "dry-run"; log: string }
  | { status: "failed"; error: string };

export interface EmailSender {
  readonly name: "resend" | "dry-run";
  send(input: SendReportEmailInput): Promise<SendResult>;
}

/** Plain-text email body (single source: report-data-derived input only). */
export function renderEmailBody(input: SendReportEmailInput): string {
  const lines = [
    `RepoRx weekly report — ${input.repoName}`,
    `Period: ${input.periodLabel}`,
    `Health score: ${input.healthScore}/100`,
    "",
  ];
  if (input.topIssues.length > 0) {
    lines.push("Top issues:");
    for (const issue of input.topIssues) {
      lines.push(`- ${issue.title}`);
    }
    lines.push("");
  }
  if (input.pdfAttachment) {
    lines.push(`The full PDF report is attached (${input.pdfAttachment.name}).`);
  } else {
    lines.push("PDF attachment: not available in this run.");
  }
  lines.push("", `View the full report: ${input.reportUrl}`);
  return lines.join("\n");
}
