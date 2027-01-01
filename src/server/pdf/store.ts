import "server-only";
import { randomBytes } from "node:crypto";
import { HAS_BLOB_TOKEN, requireEnv } from "@/lib/env";

/**
 * Blob storage (docs/pdf.md §5): pathname `reports/{reportId}/{token}.pdf`
 * where token is 128-bit crypto-random, generated once per report and stored
 * on the row. When BLOB_READ_WRITE_TOKEN is absent the stage is skipped
 * honestly (report.pdf_status='skipped') — local/dev degrades, production
 * activates by env presence.
 */
export interface PdfStoreResult {
  url: string;
  token: string;
}

export function newPdfToken(): string {
  return randomBytes(16).toString("hex"); // 128-bit
}

export async function putReportPdf(
  reportId: string,
  buffer: Buffer,
  token: string,
): Promise<PdfStoreResult | null> {
  if (!HAS_BLOB_TOKEN()) return null;
  const { put } = await import("@vercel/blob");
  const blob = await put(`reports/${reportId}/${token}.pdf`, buffer, {
    access: "public",
    contentType: "application/pdf",
    token: requireEnv("BLOB_READ_WRITE_TOKEN"),
    addRandomSuffix: false, // deterministic pathname — regeneration overwrites
  });
  return { url: blob.url, token };
}
