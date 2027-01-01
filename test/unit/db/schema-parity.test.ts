import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { createClient, type Client } from "@libsql/client";
import { ensureSchema } from "@/db/ensureSchema";
import { STATEMENTS } from "@/db/ensureStatements.mjs";
import { rateLimit, RATE_LIMITS } from "@/server/ratelimit";
import { enqueueReportJob } from "@/server/report/queue";
import { __setClientForTests } from "@/db";
import { createTestDb } from "../../helpers/testdb";

/**
 * Fixer-round-2 tests: the production sign-in/run-now 500s traced to
 * (a) a foreign-shaped rate_limits table (composite PK) that CREATE IF NOT
 * EXISTS could not heal, and (b) schema drift between DDL sources. These
 * tests pin both.
 */

function freshClient(path: string): Client {
  return createClient({ url: `file:${path}` });
}

describe("ensureSchema repairs foreign table shapes (round-2 root cause)", () => {
  it("rebuilds a rate_limits table created with a foreign composite PK, then the upsert works", async () => {
    const path = `/tmp/reporx-fixer-${Date.now()}-a.db`;
    const client = freshClient(path);
    // The EXACT foreign schema found in the shared sandbox DB (custom.db):
    await client.execute(`CREATE TABLE rate_limits (
      key TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (key, window_start)
    )`);

    await ensureSchema(client); // boot-time repair must fire here
    __setClientForTests(client);

    const now = Date.UTC(2027, 0, 1, 0, 0, 0);
    const first = await rateLimit("signin:1.2.3.4", RATE_LIMITS.signin.limit, RATE_LIMITS.signin.windowMs, now);
    expect(first.allowed).toBe(true);
    const second = await rateLimit("signin:1.2.3.4", RATE_LIMITS.signin.limit, RATE_LIMITS.signin.windowMs, now);
    expect(second.allowed).toBe(true);
    expect(second.count).toBe(2); // same key increments — ON CONFLICT(key) matched
    const shape = await client.execute(`SELECT sql FROM sqlite_master WHERE type='table' AND name='rate_limits'`);
    expect(String(shape.rows[0]?.sql)).toContain("key TEXT PRIMARY KEY");
    client.close();
  });

  it("re-creates a dropped UNIQUE index on report_jobs (old-schema DB idempotency)", async () => {
    const path = `/tmp/reporx-fixer-${Date.now()}-b.db`;
    const client = freshClient(path);
    await ensureSchema(client);
    await client.execute(`DROP INDEX jobs_repo_period_kind_uq`); // simulate old DB

    await ensureSchema(client); // re-run on the existing DB
    __setClientForTests(client);

    const inserted = await enqueueReportJob("org_x", "repo_x", "2026-12-28", "weekly");
    expect(inserted).toBe(true);
    const again = await enqueueReportJob("org_x", "repo_x", "2026-12-28", "weekly");
    expect(again).toBe(false); // dedupe restored
    client.close();
  });

  it("preserves rows when repairing (column-wise copy)", async () => {
    const path = `/tmp/reporx-fixer-${Date.now()}-c.db`;
    const client = freshClient(path);
    await client.execute(`CREATE TABLE rate_limits (
      key TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (key, window_start)
    )`);
    await client.execute(`INSERT INTO rate_limits (key, window_start, count) VALUES ('keep:me', 123, 7)`);
    await ensureSchema(client);
    const rows = await client.execute(`SELECT key, count FROM rate_limits`);
    expect(rows.rows.length).toBe(1);
    expect(rows.rows[0]?.key).toBe("keep:me");
    client.close();
  });

  it("fresh-DB sign-in chain through the REAL limiter (coordinator repro)", async () => {
    const path = `/tmp/reporx-fixer-${Date.now()}-d.db`;
    const client = freshClient(path);
    await ensureSchema(client);
    __setClientForTests(client);
    // The exact steps the sign-in action takes on a virgin database:
    const limiter = await rateLimit("signin:203.0.113.5", RATE_LIMITS.signin.limit, RATE_LIMITS.signin.windowMs);
    expect(limiter.allowed).toBe(true);
    const { createSession } = await import("@/server/auth/session");
    const sessionId = await createSession({ id: 4321, login: "qa" }, "token-under-test");
    const session = await (await import("@/server/auth/session")).getSessionById(sessionId);
    expect(session?.login).toBe("qa");
    client.close();
  });
});

describe("production parity: ensureStatements.mjs vs drizzle/0000_init.sql", () => {
  function normalize(sql: string): string {
    return sql
      .replace(/--[^\n]*/g, "")
      .replace(/[`"]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  /** Column set per table from a CREATE TABLE statement. */
  function columnsOf(sql: string): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    const re = /CREATE TABLE (?:IF NOT EXISTS )?(\w+) \(([\s\S]*?)\n\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sql)) !== null) {
      const table = m[1] ?? "";
      const body = m[2] ?? "";
      const cols = new Set<string>();
      for (const line of body.split(",")) {
        const t = normalize(line);
        if (t.startsWith("foreign key") || t.startsWith("unique index")) continue;
        cols.add(t);
      }
      out.set(table, cols);
    }
    return out;
  }

  it("every app table has IDENTICAL column definitions in both DDL sources", () => {
    const drizzleSql = readFileSync(new URL("../../../drizzle/0000_init.sql", import.meta.url), "utf8");
    const statementsSql = STATEMENTS.filter((s) => s.startsWith("CREATE TABLE")).join("\n\n");

    const a = columnsOf(drizzleSql);
    const b = columnsOf(statementsSql);
    for (const [table, cols] of a) {
      if (!b.has(table)) continue; // drizzle emits __new_ shadow tables; compare shared tables
      const other = b.get(table);
      if (other === undefined) continue;
      const onlyA = [...cols].filter((c) => !other.has(c));
      const onlyB = [...other].filter((c) => !cols.has(c));
      expect({ table, onlyA, onlyB }).toEqual({ table, onlyA: [], onlyB: [] });
    }
  });

  it("the unique indexes match the idempotency keystone (repo+period, jobs triple, rate key)", () => {
    const statementsText = STATEMENTS.join("\n");
    expect(statementsText).toContain("CREATE UNIQUE INDEX IF NOT EXISTS reports_repo_period_uq ON reports (repo_id, period_start)");
    expect(statementsText).toContain("CREATE UNIQUE INDEX IF NOT EXISTS jobs_repo_period_kind_uq ON report_jobs (repo_id, period_start, kind)");
    expect(statementsText).toContain("CREATE UNIQUE INDEX IF NOT EXISTS repos_org_repo_uq ON repos (org_id, gh_owner, gh_name)");
    // rate_limits PK is declared inline as key TEXT PRIMARY KEY (upsert target).
    const rateTable = STATEMENTS.find((s) => s.includes("CREATE TABLE IF NOT EXISTS rate_limits")) ?? "";
    expect(rateTable).toContain("key TEXT PRIMARY KEY");
  });
});
