import "server-only";
import { requireEnv } from "@/lib/env";
import { renderEmailBody, type EmailSender, type SendReportEmailInput, type SendResult } from "./contract";

/**
 * ResendSender (docs/api.md §5): sends via Resend REST (POST /emails with
 * attachment). Ships but stays UNEXERCISED this session — RESEND_API_KEY is
 * absent, so getEmailSender() returns DryRunSender.
 */
export class ResendSender implements EmailSender {
  readonly name = "resend" as const;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly apiKey: string | null = null,
  ) {}

  async send(input: SendReportEmailInput): Promise<SendResult> {
    let apiKey: string;
    try {
      apiKey = this.apiKey ?? requireEnv("RESEND_API_KEY");
    } catch {
      return { status: "failed", error: "resend_not_configured" };
    }
    const from = process.env.EMAIL_FROM ?? "RepoRx <reports@reporx.invalid>";

    const payload: Record<string, unknown> = {
      from,
      to: [input.to],
      subject: `RepoRx weekly report — ${input.repoName} (${input.periodLabel})`,
      text: renderEmailBody(input),
    };
    if (input.pdfAttachment) {
      payload.attachments = [
        { filename: input.pdfAttachment.name, content: input.pdfAttachment.base64 },
      ];
    }

    try {
      const res = await this.fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return { status: "failed", error: `resend_http_${res.status}` };
      }
      const json = (await res.json()) as { id?: string };
      return { status: "sent", providerRef: json.id ?? "unknown" };
    } catch (error) {
      return { status: "failed", error: error instanceof Error ? error.name : "resend_error" };
    }
  }
}
