import { createClient, type Client } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import { ensureSchema } from "@/db/ensureSchema";
import * as schema from "@/db/schema";

/**
 * Per-file isolated SQLite (release-plan M5 acceptance 1: idempotency under
 * concurrency). Call BEFORE importing app modules that capture env at boot.
 * __setClientForTests re-points the app singleton so ALL code paths run
 * against the same isolated file.
 */
export function setProcessEnvForDb(filePath: string): void {
  process.env.DATABASE_URL = `file:${filePath}`;
}

export interface TestDb {
  client: Client;
  db: LibSQLDatabase<typeof schema>;
  rawSql<T = unknown>(sql: string, params?: unknown[]): Promise<T[]>;
}

let counter = 0;

export async function createTestDb(): Promise<TestDb> {
  counter += 1;
  const filePath = `/tmp/reporx-test-${process.pid}-${Date.now()}-${counter}-${Math.random()
    .toString(36)
    .slice(2, 8)}.db`;
  setProcessEnvForDb(filePath);
  const client = createClient({ url: `file:${filePath}` });
  await ensureSchema(client);
  const db = drizzle(client, { schema });
  const { __setClientForTests } = await import("@/db");
  __setClientForTests(client);
  return {
    client,
    db,
    async rawSql<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await client.execute({ sql, args: params as never[] });
      return res.rows as T[];
    },
  };
}

/** Seed helpers shared by pipeline/idempotency/security suites. */
export function hexId(prefix: string, len = 16): string {
  const chars = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < len; i++) {
    s += chars[Math.floor(Math.random() * 16)];
  }
  return `${prefix}${s}`;
}

export async function seedOrg(
  db: TestDb,
  opts: { name: string; ownerAccountId: number; plan?: "free" | "org" },
): Promise<string> {
  const id = hexId("org_");
  const now = Date.now();
  await db.rawSql(
    `INSERT INTO orgs (id, owner_account_id, name, plan, created_at) VALUES (?, ?, ?, ?, ?)`,
    [id, opts.ownerAccountId, opts.name, opts.plan ?? "free", now],
  );
  await db.rawSql(
    `INSERT INTO subscriptions (id, org_id, plan, status, provider) VALUES (?, ?, ?, ?, ?)`,
    [hexId("sub_"), id, opts.plan ?? "free", "none", "none"],
  );
  return id;
}

export async function seedRepo(
  db: TestDb,
  orgId: string,
  opts: { ghOwner: string; ghName: string; defaultBranch?: string; addedAt?: number },
): Promise<string> {
  const id = hexId("repo_");
  await db.rawSql(
    `INSERT INTO repos (id, org_id, gh_owner, gh_name, default_branch, added_at) VALUES (?, ?, ?, ?, ?, ?)`,
    [id, orgId, opts.ghOwner, opts.ghName, opts.defaultBranch ?? "main", opts.addedAt ?? Date.now()],
  );
  return id;
}
