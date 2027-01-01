import "server-only";
import type { EmailSender } from "./contract";
import { DryRunSender } from "./dry-run";
import { ResendSender } from "./resend";

/**
 * Selection logic — EXACTLY as documented (docs/api.md §5):
 * RESEND_API_KEY presence decides the active sender.
 */
export function getEmailSender(): EmailSender {
  return process.env.RESEND_API_KEY ? new ResendSender() : new DryRunSender();
}

export type { EmailSender, SendReportEmailInput, SendResult } from "./contract";
