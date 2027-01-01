import "server-only";
import React from "react";
import { renderToBuffer } from "@react-pdf/renderer";
import { CAPS } from "@/server/checks/caps";
import { ReportPdf } from "./document";
import type { ReportData } from "@/lib/report-data";

/**
 * renderToBuffer wrapper with the hard ≤10 s budget (docs/pdf.md §6). No
 * network calls during render (built-in fonts, no logo fetch) — CPU-only.
 *
 * Fixer round 3 (production render failure root cause): the deployment
 * bundles pdfkit, which cannot load its standard-font AFM data via relative
 * requires ("Cannot load the standard font \"Helvetica\"…"). The endorsed
 * remedy is to import the font data explicitly and register it BEFORE any
 * document is created — module top-level, idempotent (the registry Map
 * simply overwrites). The document uses Helvetica (+Bold) for text and
 * Courier for inline code; the full 14-font set is registered so react-pdf's
 * variant resolution can never hit an unregistered standard font.
 */
import { registerStdFonts } from "pdfkit";
import courier from "pdfkit/standard-fonts/Courier";
import courierBold from "pdfkit/standard-fonts/CourierBold";
import courierBoldOblique from "pdfkit/standard-fonts/CourierBoldOblique";
import courierOblique from "pdfkit/standard-fonts/CourierOblique";
import helvetica from "pdfkit/standard-fonts/Helvetica";
import helveticaBold from "pdfkit/standard-fonts/HelveticaBold";
import helveticaBoldOblique from "pdfkit/standard-fonts/HelveticaBoldOblique";
import helveticaOblique from "pdfkit/standard-fonts/HelveticaOblique";
import symbol from "pdfkit/standard-fonts/Symbol";
import timesBold from "pdfkit/standard-fonts/TimesBold";
import timesBoldItalic from "pdfkit/standard-fonts/TimesBoldItalic";
import timesItalic from "pdfkit/standard-fonts/TimesItalic";
import timesRoman from "pdfkit/standard-fonts/TimesRoman";
import zapfDingbats from "pdfkit/standard-fonts/ZapfDingbats";

registerStdFonts(
  courier,
  courierBold,
  courierBoldOblique,
  courierOblique,
  helvetica,
  helveticaBold,
  helveticaBoldOblique,
  helveticaOblique,
  symbol,
  timesBold,
  timesBoldItalic,
  timesItalic,
  timesRoman,
  zapfDingbats,
);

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
