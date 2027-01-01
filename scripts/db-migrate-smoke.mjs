#!/usr/bin/env node
/**
 * Migration smoke test (release-plan M1 acceptance 3): applies the committed
 * drizzle/*.sql migration files in journal order to a throwaway file: SQLite
 * database, then verifies every table exists. Runs fully offline.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { mkdtempSync } from "node:fs";

const repoRoot = process.cwd();
const drizzleDir = path.join(repoRoot, "drizzle");

let journal;
try {
  journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta", "_journal.json"), "utf8"));
} catch {
  console.error("db:smoke — no drizzle journal found; run `npm run db:generate` first");
  process.exit(1);
}

const tmp = mkdtempSync(path.join("/tmp", "reporx-db-smoke-"));
const dbPath = path.join(tmp, "smoke.db");
const client = createClient({ url: `file:${dbPath}` });

let applied = 0;
for (const entry of journal.entries) {
  const file = path.join(drizzleDir, entry.tag + ".sql");
  const sql = readFileSync(file, "utf8");
  // Split on drizzle's statement-break marker; execute each statement.
  for (const stmt of sql.split("--> statement-breakpoint")) {
    const trimmed = stmt.trim();
    if (!trimmed) continue;
    await client.execute(trimmed);
  }
  applied += 1;
}

const expectedTables = [
  "orgs",
  "repos",
  "reports",
  "report_jobs",
  "subscriptions",
  "sessions",
  "rate_limits",
];
const res = await client.execute("SELECT name FROM sqlite_master WHERE type='table'");
const names = new Set(res.rows.map((r) => String(r.name)));
const missing = expectedTables.filter((t) => !names.has(t));
if (missing.length > 0) {
  console.error(`db:smoke — missing tables after migration: ${missing.join(", ")}`);
  process.exit(1);
}
client.close();
console.log(`db:smoke — ${applied} migration(s) applied to ${dbPath}; all ${expectedTables.length} tables present`);
