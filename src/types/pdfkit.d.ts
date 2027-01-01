declare module "pdfkit" {
  export function registerStdFonts(
    ...fontData: Array<{ name: string }>
  ): void;
  const PDFDocument: unknown;
  export default PDFDocument;
}
