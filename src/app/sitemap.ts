import type { MetadataRoute } from "next";
import { appUrl } from "@/lib/env";

/**
 * sitemap.xml (SEO): the two public pages only. Gated routes
 * (/dashboard, /signin, /reports/*) never appear — they are noindex and
 * robots-disallowed.
 */
// Computed per-request so <loc> reflects the runtime origin (APP_URL).
export const dynamic = "force-dynamic";

export default function sitemap(): MetadataRoute.Sitemap {
  const base = appUrl();
  return [
    {
      url: `${base}/`,
      lastModified: new Date(),
      changeFrequency: "weekly",
      priority: 1,
    },
    {
      url: `${base}/pricing`,
      lastModified: new Date(),
      changeFrequency: "monthly",
      priority: 0.8,
    },
  ];
}
