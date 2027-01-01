#!/usr/bin/env node
/**
 * Offline end-to-end smoke (evolves per milestone). M1: boot the schema on a
 * throwaway file DB, assert all tables, exercise one seed cycle, tear down.
 * The full pipeline E2E (mocked GitHub + mocked LLM → checks → summary → PDF
 * → report row → dashboard render) lands with M3/M4 in test/e2e/.
 */
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { STATEMENTS } from "../../src/db/ensureStatements.mjs";

const tmp = mkdtempSync(path.join("/tmp", "reporx-e2e-"));
const dbPath = path.join(tmp, "e2e.db");
const client = createClient({ url: `file:${dbPath}` });

try {
  for (const stmt of STATEMENTS) {
    await client.execute(stmt);
  }
  const res = await client.execute("SELECT name FROM sqlite_master WHERE type='table'");
  const names = new Set(res.rows.map((r) => String(r.name)));
  const expected = ["orgs", "repos", "reports", "report_jobs", "subscriptions", "sessions", "rate_limits"];
  const missing = expected.filter((t) => !names.has(t));
  if (missing.length > 0) {
    console.error(`e2e — missing tables: ${missing.join(", ")}`);
    process.exit(1);
  }
  // Exercise one real insert cycle per core table.
  await client.execute(
    `INSERT INTO orgs (id, owner_account_id, name, plan, created_at) VALUES ('org_e2e0000000000000', 42, 'E2E Org', 'free', ${Date.now()})`,
  );
  await client.execute(
    `INSERT INTO subscriptions (id, org_id, plan, status, provider) VALUES ('sub_e2e0000000000000', 'org_e2e0000000000000', 'free', 'none', 'none')`,
  );
  await client.execute(
    `INSERT INTO repos (id, org_id, gh_owner, gh_name, default_branch, added_at) VALUES ('repo_e2e000000000000', 'org_e2e0000000000000', 'e2e', 'repo', 'main', ${Date.now()})`,
  );
  const org = await client.execute(`SELECT plan FROM orgs WHERE id='org_e2e0000000000000'`);
  if (String(org.rows[0]?.plan) !== "free") {
    console.error("e2e — org plan seed mismatch");
    process.exit(1);
  }
  console.log("e2e — schema boot + seed cycle OK");
} finally {
  client.close();
  rmSync(tmp, { recursive: true, force: true });
}
