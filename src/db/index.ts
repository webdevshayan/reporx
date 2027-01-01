import "server-only";
import { createClient, type Client } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import { DATABASE_URL, DATABASE_AUTH_TOKEN, assertDatabaseConfigured } from "@/lib/env";
import { ensureSchema } from "./ensureSchema";
import * as schema from "./schema";

/**
 * Singleton libSQL client + Drizzle (docs/architecture.md §1). libsql:// runs
 * in production (Turso); file: URLs power local dev/CI with zero
 * provisioning. Never crashes the process at import time — callers get a
 * rejected promise they convert to honest responses.
 */
export type RepoRxDb = LibSQLDatabase<typeof schema>;

let client: Client | null = null;
let drizzleDb: RepoRxDb | null = null;
let readyPromise: Promise<Client> | null = null;

export function getClient(): Client {
  if (!client) {
    client = createClient({
      url: DATABASE_URL,
      authToken: DATABASE_URL.startsWith("libsql://") ? DATABASE_AUTH_TOKEN : undefined,
    });
  }
  return client;
}

export function getDb(): RepoRxDb {
  if (!drizzleDb) {
    drizzleDb = drizzle(getClient(), { schema });
  }
  return drizzleDb;
}

/** Await once before the first DB touch in any entry point. Memoized. */
export function ensureDb(): Promise<Client> {
  if (!readyPromise) {
    readyPromise = (async () => {
      assertDatabaseConfigured(); // hard-fail bare production runs at first DB access, never at build
      // Observability (fixer round 2): log WHICH database resolved, once.
      // Process env beats .env files — operators must see the effective URL
      // (file paths only; never the auth token).
      console.log(
        JSON.stringify({
          event: "db_ready",
          url: DATABASE_URL.startsWith("libsql://") ? DATABASE_URL.split("?")[0] : DATABASE_URL,
        }),
      );
      const c = getClient();
      if (DATABASE_URL.startsWith("file:")) {
        // Ensure the parent directory exists for file paths.
        const fs = await import("node:fs");
        const path = await import("node:path");
        const filePath = DATABASE_URL.slice("file:".length);
        const dir = path.dirname(
          filePath === "" || filePath === ":memory:" ? "/tmp" : filePath,
        );
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch {
          // already exists or unwritable — the client call will surface it
        }
      }
      await ensureSchema(c);
      return c;
    })();
  }
  return readyPromise;
}

/**
 * Test hook: re-point the singleton at a test client. All pipeline/queue/
 * loader code goes through getDb()/getClient(), so offline integration tests
 * run deterministically against per-file isolated SQLite databases.
 */
export function __setClientForTests(c: Client): void {
  client = c;
  drizzleDb = drizzle(c, { schema });
  readyPromise = Promise.resolve(c);
}

export { schema };
