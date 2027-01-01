import "server-only";
import React from "react";
import { renderToBuffer } from "@react-pdf/renderer";
import { CAPS } from "@/server/checks/caps";
import { ReportPdf } from "./document";
import type { ReportData } from "@/lib/report-data";

/**
 * renderToBuffer wrapper with the hard ≤10 s budget (docs/pdf.md §6). No
 * network calls during render (built-in fonts, no logo fetch) — CPU-only.
 */
export async function renderReportPdf(data: ReportData): Promise<Buffer> {
  const element = React.createElement(ReportPdf, { data });
  const work = renderToBuffer(
    element as unknown as Parameters<typeof renderToBuffer>[0],
  );
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("pdf_budget_exceeded")), CAPS.pdfBudgetMs),
  );
  const buffer = await Promise.race([work, timeout]);
  return Buffer.from(await buffer);
}
