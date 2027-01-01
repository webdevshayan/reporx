import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "RepoRx — weekly repo health reports",
  description:
    "Weekly repo health reports as a PDF in your inbox: dependency advisories, committed secrets, hygiene signals — summarized by an LLM from structured check data only, never your code.",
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
