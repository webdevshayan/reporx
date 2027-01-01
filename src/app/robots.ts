import type { MetadataRoute } from "next";
import { appUrl } from "@/lib/env";

/**
 * robots.txt (SEO): public marketing surface is crawlable; everything
 * authenticated or machine-facing is disallowed — /dashboard (session),
 * /signin, /reports (org-gated PDF delivery), /api (health/cron/queue/
 * webhooks), /dashboard/billing.
 */
// Computed per-request: the sitemap URL tracks the runtime origin (APP_URL),
// not whatever env happened to exist at build time.
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  const base = appUrl();
  return {
    rules: [
      {
        userAgent: "*",
        allow: ["/", "/pricing"],
        disallow: ["/api/", "/dashboard", "/dashboard/", "/signin", "/reports/", "/reports"],
      },
    ],
    sitemap: `${base}/sitemap.xml`,
  };
}
