import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // @react-pdf/renderer must run in the Node runtime outside the bundler
  // graph (docs/pdf.md §3): rendering is CPU-only, no network, no fonts.
  // pdfkit + fontkit are externalized alongside it so their AFM/ICC data
  // files are traced into the serverless bundle (fixer round 3).
  serverExternalPackages: ["@react-pdf/renderer", "pdfkit", "@react-pdf/font", "fontkit"],
  async headers() {
    // Repo-wide security headers (docs/security.md §6.10). CSP allows inline
    // scripts/styles because Next hydrates via inline bootstrap tags;
    // frame-ancestors 'none' forbids clickjacking of dashboard surfaces.
    const securityHeaders = [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
      {
        key: "Content-Security-Policy",
        value: [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self'",
          "connect-src 'self'",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ].join("; "),
      },
    ];
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
