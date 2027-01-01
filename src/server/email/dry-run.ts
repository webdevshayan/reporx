import "server-only";
import { renderEmailBody, type EmailSender, type SendReportEmailInput, type SendResult } from "./contract";

/**
 * DryRunSender (docs/api.md §5): NO network. Writes one structured log line
 * (to-domain only — no full address, no PII beyond the domain) and returns
 * dry-run so the pipeline records email_status='dry-run'. The pipeline is
 * complete and testable end-to-end without email credentials.
 */
export class DryRunSender implements EmailSender {
  readonly name = "dry-run" as const;

  async send(input: SendReportEmailInput): Promise<SendResult> {
    const toDomain = input.to.includes("@") ? input.to.split("@").slice(1).join("@") : "unknown";
    const log = JSON.stringify({
      event: "email_dry_run",
      to_domain_only: toDomain,
      repo: input.repoName,
      period: input.periodLabel,
      score: input.healthScore,
      attachment: input.pdfAttachment ? input.pdfAttachment.name : null,
    });
    console.log(log);
    return { status: "dry-run", log };
  }
}

export function dryRunBodyForTests(input: SendReportEmailInput): string {
  return renderEmailBody(input);
}
