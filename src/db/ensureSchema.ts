import type { Client } from "@libsql/client";
import { STATEMENTS } from "./ensureStatements.mjs";

/**
 * Idempotent ensureSchema (docs/data-model.md, docs/architecture.md §5.4):
 * runs on every boot and in CI. Mirrors src/db/schema.ts exactly.
 *
 * Second bug fix (fixer round 2): CREATE TABLE IF NOT EXISTS cannot heal a
 * pre-existing table with a FOREIGN shape (e.g. a shared sandbox database
 * where `rate_limits` was created with a composite PRIMARY KEY
 * (key, window_start)). The app's INSERT … ON CONFLICT(key) then fails with
 * "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint".
 * After the CREATE pass, every app table's shape is verified against its
 * expected signature and mismatched tables are rebuilt in place (data
 * preserved column-wise).
 */

/** Expected shape signatures (substrings of the intended sqlite_master.sql). */
const TABLE_SIGNATURES: Record<string, string[]> = {
  orgs: ["id TEXT PRIMARY KEY", "owner_account_id INTEGER NOT NULL", "name TEXT NOT NULL", "created_at INTEGER NOT NULL"],
  repos: ["id TEXT PRIMARY KEY", "org_id TEXT NOT NULL", "gh_owner TEXT NOT NULL", "gh_name TEXT NOT NULL", "added_at INTEGER NOT NULL"],
  reports: ["id TEXT PRIMARY KEY", "repo_id TEXT NOT NULL", "period_start TEXT NOT NULL", "checks_json TEXT NOT NULL", "health_score INTEGER NOT NULL"],
  report_jobs: ["id TEXT PRIMARY KEY", "org_id TEXT NOT NULL", "repo_id TEXT NOT NULL", "period_start TEXT NOT NULL", "kind TEXT NOT NULL", "attempts INTEGER NOT NULL DEFAULT 0"],
  subscriptions: ["id TEXT PRIMARY KEY", "org_id TEXT NOT NULL", "plan TEXT NOT NULL DEFAULT 'free'"],
  sessions: ["id TEXT PRIMARY KEY", "account_id INTEGER NOT NULL", "gh_token_encrypted TEXT NOT NULL"],
  // The exact bug this repair exists for: key must be the sole PRIMARY KEY so
  // ON CONFLICT(key) has a matching unique constraint.
  rate_limits: ["key TEXT PRIMARY KEY", "window_start INTEGER NOT NULL", "count INTEGER NOT NULL"],
};

const APP_TABLES = Object.keys(TABLE_SIGNATURES);

async function repairMismatchedTables(client: Client): Promise<void> {
  const rows = await client.execute(
    `SELECT name, sql FROM sqlite_master WHERE type = 'table'`,
  );
  const present = new Map<string, string>();
  for (const row of rows.rows) {
    present.set(String(row.name), String(row.sql ?? ""));
  }

  for (const table of APP_TABLES) {
    const existing = present.get(table);
    if (existing === undefined) continue; // missing → CREATE IF NOT EXISTS covers it
    const expected = TABLE_SIGNATURES[table] ?? [];
    const ok = expected.every((sig) => existing.includes(sig));
    if (ok) continue;

    // Rebuild: new table → copy overlapping columns → drop → rename.
    console.error(
      JSON.stringify({ event: "schema_repair", table, reason: "foreign_or_stale_shape" }),
    );
    const createSql = STATEMENTS.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`));
    if (!createSql) continue;
    const tmpName = `${table}__reporx_repair`;
    await client.execute(createSql.replace(`IF NOT EXISTS ${table} (`, `${tmpName} (`));
    const cols = (await client.execute(`PRAGMA table_info(${tmpName})`)).rows.map(
      (c) => String(c.name),
    );
    const shared = cols
      .filter((c) =>
        existing.toLowerCase().includes(c.toLowerCase()),
      )
      .map((c) => `"${c}"`);
    if (shared.length > 0) {
      await client.execute(
        `INSERT OR IGNORE INTO "${tmpName}" (${shared.join(", ")}) SELECT ${shared.join(", ")} FROM "${table}"`,
      );
    }
    await client.execute(`DROP TABLE "${table}"`);
    await client.execute(`ALTER TABLE "${tmpName}" RENAME TO "${table}"`);
  }
}

export async function ensureSchema(client: Client): Promise<void> {
  client.execute("PRAGMA foreign_keys = ON").catch(() => {
    // PRAGMA support varies by transport; FK cascades are also enforced
    // application-side.
  });
  try {
    await client.execute("PRAGMA journal_mode = WAL");
  } catch {
    // WAL unsupported on some remote transports — harmless.
  }
  for (const stmt of STATEMENTS) {
    await client.execute(stmt);
  }
  await repairMismatchedTables(client);
}
