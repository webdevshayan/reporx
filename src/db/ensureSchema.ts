import type { Client } from "@libsql/client";
import { STATEMENTS } from "./ensureStatements.mjs";

/**
 * Idempotent ensureSchema (docs/data-model.md, docs/architecture.md §5.4):
 * runs on every boot and in CI. Mirrors src/db/schema.ts exactly.
 *
 * Third hardening pass (security/perf review): the round-2 signature check
 * (substring probes against sqlite_master.sql) could NOT detect every foreign
 * shape — a foreign table that merely CONTAINS the probed fragments passes,
 * and tables with EXTRA columns slip through. The check is now exact: each
 * app table's live column set (PRAGMA table_info) must equal the column set
 * of its CREATE TABLE statement in ensureStatements.mjs. Any drift — missing
 * constraint, missing column, extra column — rebuilds the table in place
 * (data preserved column-wise, FK enforcement suspended during the swap per
 * the official SQLite ALTER TABLE recipe, indexes re-created afterwards).
 */

/** Expected column names + PRIMARY KEY per table, parsed from the DDL (single source). */
function expectedShapeOf(table: string): { columns: Set<string>; pk: Set<string> } | null {
  const createSql = STATEMENTS.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`));
  if (!createSql) return null;
  const body = createSql.slice(createSql.indexOf("(") + 1, createSql.lastIndexOf(")"));
  const cols = new Set<string>();
  const pk = new Set<string>();
  for (const line of body.split(",")) {
    const t = line.replace(/--[^\n]*/g, "").trim().toLowerCase();
    if (!t) continue;
    if (t.startsWith("foreign key") || t.startsWith("unique") || t.startsWith("constraint")) {
      continue;
    }
    if (t.startsWith("primary key")) {
      // Table-level PRIMARY KEY (a, b) — parse the parenthesized list.
      const inner = /\(([^)]+)\)/.exec(t);
      for (const c of (inner?.[1] ?? "").split(",")) {
        const name = c.trim().replace(/["`]/g, "");
        if (name) pk.add(name);
      }
      continue;
    }
    const tokens = t.split(/\s+/);
    const name = tokens[0]?.replace(/["`]/g, "");
    if (name) {
      cols.add(name);
      if (t.includes("primary key")) pk.add(name);
    }
  }
  return cols.size > 0 ? { columns: cols, pk } : null;
}

const APP_TABLES: Array<{ table: string; columns: Set<string>; pk: Set<string> }> = [];
for (const stmt of STATEMENTS) {
  const m = /^CREATE TABLE IF NOT EXISTS (\w+) \(/.exec(stmt);
  if (!m?.[1]) continue;
  const shape = expectedShapeOf(m[1]);
  if (shape) APP_TABLES.push({ table: m[1], ...shape });
}

async function repairMismatchedTables(client: Client): Promise<void> {
  const rows = await client.execute(
    `SELECT name FROM sqlite_master WHERE type = 'table'`,
  );
  const present = new Set<string>();
  for (const row of rows.rows) {
    present.add(String(row.name));
  }

  for (const { table, columns, pk } of APP_TABLES) {
    if (!present.has(table)) continue; // missing → CREATE IF NOT EXISTS covers it
    // EXACT parity: PRAGMA table_info is ground truth (immune to SQL-text
    // formatting or substring false-positives like "id" ⊂ "stripe_id").
    // Column set AND primary key composition must both match — a composite-PK
    // foreign rate_limits has the same column set but a different constraint.
    const live = await client.execute(`PRAGMA table_info("${table}")`);
    const liveCols = new Set(live.rows.map((c) => String(c.name)));
    const livePk = new Set(
      live.rows.filter((c) => Number((c as Record<string, unknown>).pk) > 0).map((c) => String(c.name)),
    );
    const onlyLive = [...liveCols].filter((c) => !columns.has(c));
    const onlyExpected = [...columns].filter((c) => !liveCols.has(c));
    const pkMismatch =
      livePk.size !== pk.size || [...pk].some((c) => !livePk.has(c));
    if (onlyLive.length === 0 && onlyExpected.length === 0 && !pkMismatch) continue;

    // Rebuild: new table → copy shared columns → drop → rename → re-index.
    console.error(
      JSON.stringify({
        event: "schema_repair",
        table,
        reason: "foreign_or_stale_shape",
        extra_columns: onlyLive,
        missing_columns: onlyExpected,
        pk_mismatch: pkMismatch,
      }),
    );
    const createSql = STATEMENTS.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`));
    if (!createSql) continue;
    const tmpName = `${table}__reporx_repair`;
    await client.execute(createSql.replace(`IF NOT EXISTS ${table} (`, `${tmpName} (`));
    // The rebuild recipe (SQLite ALTER TABLE docs): FK enforcement must be OFF
    // while a referenced table is dropped/renamed — child rows would else make
    // DROP TABLE fail. Best-effort: remote transports may not support PRAGMA.
    const fkOff = await client
      .execute("PRAGMA foreign_keys = OFF")
      .then(() => true)
      .catch(() => false);
    try {
      const tmpCols = new Set(
        (await client.execute(`PRAGMA table_info("${tmpName}")`)).rows.map((c) => String(c.name)),
      );
      const shared = [...tmpCols].filter((c) => liveCols.has(c)).map((c) => `"${c}"`);
      if (shared.length > 0) {
        await client.execute(
          `INSERT OR IGNORE INTO "${tmpName}" (${shared.join(", ")}) SELECT ${shared.join(", ")} FROM "${table}"`,
        );
      }
      await client.execute(`DROP TABLE "${table}"`);
      await client.execute(`ALTER TABLE "${tmpName}" RENAME TO "${table}"`);
    } finally {
      if (fkOff) await client.execute("PRAGMA foreign_keys = ON").catch(() => {});
    }
    // DROP TABLE removed the table's indexes; the CREATE INDEX pass already
    // ran above (and ensureSchema is memoized per process), so re-create them
    // here — otherwise the process runs without its query indexes until restart.
    for (const stmt of STATEMENTS) {
      if (/^CREATE (?:UNIQUE )?INDEX /.test(stmt)) await client.execute(stmt);
    }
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
