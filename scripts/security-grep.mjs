#!/usr/bin/env node
/**
 * Security grep gates (release-plan M6 acceptance 6, docs/security.md §2.3,
 * docs/pdf.md §4.1). Fails the build on violations. All matches reported
 * without echoing the surrounding content.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

let files;
try {
  files = execSync("git ls-files -z", { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
} catch {
  console.error("security-grep: not inside a git worktree; aborting");
  process.exit(1);
}

const GATES = [
  {
    name: "secret env names outside allowlisted files",
    re: /\b(GH_TOKEN|SESSION_SECRET|CRON_SECRET|LLM_API_KEY|RESEND_API_KEY|DATABASE_AUTH_TOKEN|BLOB_READ_WRITE_TOKEN|STRIPE_SECRET_KEY|WEBHOOK_SECRET)\b/,
    include: (f) =>
      f.startsWith("src/components/") ||
      f.startsWith("src/lib/markdown.ts"),
    // src/lib/env.ts and src/server/** legitimately reference the NAMES (never
    // values); the gate targets client-reachable surfaces only.
    exclude: () => false,
  },
  {
    name: "raw-HTML escape hatches in src/",
    re: /dangerouslySetInnerHTML|dangerouslyAllowSVG/,
    include: (f) => f.startsWith("src/"),
    exclude: () => false,
  },
  {
    name: "HTML markdown pipelines anywhere in the PDF path or app",
    re: /from ["'](marked|markdown-it|rehype-|remark-|micromark)["']/,
    include: (f) => f.startsWith("src/"),
    exclude: () => false,
  },
  {
    name: "dynamic Font.register (must be absent; built-in Helvetica only)",
    re: /Font\.register/,
    include: (f) => f.startsWith("src/"),
    exclude: () => false,
  },
  {
    name: "eval/new Function in src/",
    re: /\beval\(|new Function\(/,
    include: (f) => f.startsWith("src/"),
    exclude: () => false,
  },
];

let violations = 0;
for (const file of files) {
  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  for (const gate of GATES) {
    if (!gate.include(file) || gate.exclude(file)) continue;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (gate.re.test(lines[i])) {
        violations += 1;
        console.error(`SECURITY GATE FAIL [${gate.name}] in ${file}:${i + 1} (match redacted)`);
      }
    }
  }
}

if (violations > 0) {
  console.error(`security-grep — ${violations} violation(s)`);
  process.exit(1);
}
console.log("security-grep — clean");
