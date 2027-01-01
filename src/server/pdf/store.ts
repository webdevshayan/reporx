import "server-only";
import { randomBytes } from "node:crypto";
import { HAS_BLOB_TOKEN, requireEnv } from "@/lib/env";

/**
 * Blob storage (docs/pdf.md §5): pathname `reports/{reportId}/{token}.pdf`
 * where token is 128-bit crypto-random, generated once per report and stored
 * on the row. When no Blob credentials are present the stage is skipped
 * honestly (report.pdf_status='skipped') — local/dev degrades, production
 * activates by env presence.
 *
 * Fixer round 3 (production pdf_status='failed' root cause): platform-
 * connected stores issue a v2-format BLOB_READ_WRITE_TOKEN that the
 * @vercel/blob client cannot parse for a store id (it splits the token on
 * "_"; the v2 envelope is base64 JSON with none) and that the Blob API
 * rejects as a Bearer credential. The correct auth for platform-connected
 * stores is OIDC: the client picks up the runtime-injected VERCEL_OIDC_TOKEN
 * plus BLOB_STORE_ID when NO explicit token is passed. So we only pass an
 * explicit token when it is a classic v1 read-write token (local dev);
 * otherwise auth resolves itself.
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
  const envToken = process.env.BLOB_READ_WRITE_TOKEN ?? "";
  const storeId = process.env.BLOB_STORE_ID ?? "";
  const options: Parameters<typeof put>[2] = {
    access: "public",
    contentType: "application/pdf",
    addRandomSuffix: false, // deterministic pathname — regeneration overwrites
  };
  if (envToken.startsWith("vercel_blob_rw_") && !storeId) {
    // Classic v1 read-write token (local/dev): usable as a Bearer credential.
    options.token = requireEnv("BLOB_READ_WRITE_TOKEN");
  } else if (storeId) {
    // Platform-connected store: OIDC (runtime-injected VERCEL_OIDC_TOKEN) +
    // BLOB_STORE_ID. Passing the v2 token explicitly would force the broken
    // readWrite branch (no store id encodable in the v2 envelope).
    options.storeId = storeId;
  }
  const blob = await put(`reports/${reportId}/${token}.pdf`, buffer, options);
  return { url: blob.url, token };
}
