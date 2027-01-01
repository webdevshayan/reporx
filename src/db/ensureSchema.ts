import type { Client } from "@libsql/client";
import { STATEMENTS } from "./ensureStatements.mjs";

/**
 * Idempotent ensureSchema (docs/data-model.md, docs/architecture.md §5.4):
 * runs on every boot and in CI. Mirrors src/db/schema.ts exactly.
 */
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
}
