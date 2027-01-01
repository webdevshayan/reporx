#!/usr/bin/env node
/**
 * Secrets scanner (release-plan M1 acceptance 5 + M6 acceptance 6): fails
 * when a token-shaped string appears in any git-tracked file. Test fixtures
 * contain only synthetic/plant credentials (documented dummy values), so no
 * allowlist entries are needed for them.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** .env.example carries placeholder values only (all-x shapes by convention). */
const SKIPPED_FILES = new Set([".env.example"]);

const PATTERNS = [
  { name: "OpenRouter key", re: /sk-or-(?:v\d-)?[A-Za-z0-9_-]{16,}/ },
  { name: "OpenAI key", re: /sk-proj-[A-Za-z0-9_-]{16,}/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/ },
  { name: "GitHub fine-grained", re: /github_pat_[A-Za-z0-9_]{20,}/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "Stripe secret key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: "Vercel blob token", re: /vercel_blob_rw_[A-Za-z0-9_/+=-]{20,}/ },
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

let files;
try {
  files = execSync("git ls-files -z", { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
} catch {
  console.error("scan: not inside a git worktree; aborting");
  process.exit(1);
}

let violations = 0;
for (const file of files) {
  if (SKIPPED_FILES.has(file)) continue;
  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    continue; // deleted in worktree
  }
  for (const { name, re } of PATTERNS) {
    if (re.test(content)) {
      violations += 1;
      console.error(`SECRETS SCAN FAIL [${name}] in ${file} (match redacted)`);
    }
  }
}

if (violations > 0) {
  console.error(`scan:secrets — ${violations} violation(s)`);
  process.exit(1);
}
console.log(`scan:secrets — clean (${files.length} tracked files)`);
