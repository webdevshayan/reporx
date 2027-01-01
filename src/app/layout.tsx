import type { Metadata } from "next";
import "./globals.css";
import { appUrl } from "@/lib/env";

const base = appUrl();

export const metadata: Metadata = {
  metadataBase: new URL(base),
  title: {
    default: "RepoRx — weekly repo health reports",
    template: "%s · RepoRx",
  },
  description:
    "Weekly repo health reports as a PDF in your inbox: dependency advisories, committed secrets, hygiene signals — summarized by an LLM from structured check data only, never your code.",
  openGraph: {
    type: "website",
    siteName: "RepoRx",
    url: base,
    title: "RepoRx — weekly repo health reports",
    description:
      "Weekly repo health reports as a PDF in your inbox: dependency advisories, committed secrets, hygiene signals — summarized by an LLM from structured check data only, never your code.",
  },
  twitter: {
    card: "summary",
    title: "RepoRx — weekly repo health reports",
    description:
      "Weekly repo health reports as a PDF in your inbox: dependency advisories, committed secrets, hygiene signals — summarized by an LLM from structured check data only, never your code.",
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}
