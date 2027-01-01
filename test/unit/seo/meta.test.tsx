import * as React from "react";
import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// The root layout imports Tailwind CSS; the project PostCSS config (Tailwind
// v4) is not loadable inside vitest, and the markup under test is not
// CSS-dependent — stub the stylesheet.
vi.mock("@/app/globals.css", () => ({}));
import robotsRoute from "@/app/robots";
import sitemapRoute from "@/app/sitemap";
import { metadata as rootLayoutMetadata } from "@/app/layout";
import { metadata as landingMetadata, default as LandingPage } from "@/app/page";
import { metadata as pricingMetadata, default as PricingPage } from "@/app/pricing/page";
import { metadata as dashboardLayoutMetadata } from "@/app/dashboard/layout";
import { metadata as signinMetadata } from "@/app/signin/page";

/**
 * SEO review (public pages only): metadata presence, canonical URLs,
 * robots/sitemap shape, noindex on gated pages, semantic headings.
 * Metadata exports are the single source the Next <head> renderer consumes —
 * asserting them here pins title/description/OG/twitter/canonical presence.
 */

describe("robots.txt", () => {
  it("allows the public pages and disallows gated + machine routes", () => {
    const robots = robotsRoute();
    expect(robots.sitemap).toMatch(/\/sitemap\.xml$/);
    const rule = Array.isArray(robots.rules) ? robots.rules[0] : robots.rules;
    expect(rule?.disallow).toEqual(
      expect.arrayContaining(["/api/", "/dashboard", "/signin", "/reports/"]),
    );
    expect(rule?.allow).toEqual(expect.arrayContaining(["/", "/pricing"]));
  });
});

describe("sitemap.xml", () => {
  it("lists exactly the two public pages", () => {
    const entries = sitemapRoute();
    expect(entries.map((e) => new URL(e.url).pathname).sort()).toEqual(["/", "/pricing"]);
    expect(entries.every((e) => e.url.startsWith("http"))).toBe(true);
  });
});

describe("metadata presence (meta tags Next renders into <head>)", () => {
  it("root layout carries title, description, OpenGraph and twitter card", () => {
    const m = rootLayoutMetadata as import("next").Metadata;
    expect(m.title).toBeDefined();
    expect(m.description).toMatch(/repo health/i);
    expect(m.metadataBase).toBeInstanceOf(URL);
    expect(m.openGraph?.title).toBeDefined();
    expect(m.openGraph?.description).toBeDefined();
    expect(m.openGraph?.siteName).toBe("RepoRx");
    expect(m.openGraph?.url).toBeDefined();
    expect((m.twitter as { card?: string }).card).toBe("summary");
    expect(m.twitter?.title).toBeDefined();
  });

  it("landing page has a canonical URL and OG overrides", () => {
    const m = landingMetadata as import("next").Metadata;
    expect(m.alternates?.canonical).toBe("/");
    expect(m.openGraph?.url).toBe("/");
    expect(m.openGraph?.title).toBeDefined();
  });

  it("pricing page has its own title/description/canonical/OG", () => {
    const m = pricingMetadata as import("next").Metadata;
    expect(m.title).toBe("Pricing");
    expect(m.description).toMatch(/\$29|Free/);
    expect(m.alternates?.canonical).toBe("/pricing");
    expect(m.openGraph?.title).toBe("RepoRx pricing");
  });

  it("gated pages are noindex (dashboard via layout, signin explicitly)", () => {
    const dashboard = dashboardLayoutMetadata as import("next").Metadata;
    const dashboardRobots = dashboard.robots as { index: boolean; follow: boolean };
    expect(dashboardRobots.index).toBe(false);
    expect(dashboardRobots.follow).toBe(false);
    const signin = signinMetadata as import("next").Metadata;
    const signinRobots = signin.robots as { index: boolean; follow: boolean };
    expect(signinRobots.index).toBe(false);
    expect(signinRobots.follow).toBe(false);
  });
});

describe("semantic headings (public pages render server-side)", () => {
  it("landing page renders exactly one <h1> with the value proposition", () => {
    const html = renderToStaticMarkup(<LandingPage />);
    const h1s = html.match(/<h1[\s>]/g) ?? [];
    expect(h1s).toHaveLength(1);
    expect(html).toContain("Weekly repo health reports");
    expect(html).toMatch(/<h2[\s>]/); // feature sections are h2
  });

  it("pricing page renders exactly one <h1> and the plan names", () => {
    const html = renderToStaticMarkup(<PricingPage />);
    const h1s = html.match(/<h1[\s>]/g) ?? [];
    expect(h1s).toHaveLength(1);
    expect(html).toContain("Pricing");
    expect(html).toContain("Free");
    expect(html).toContain("Org");
  });
});
