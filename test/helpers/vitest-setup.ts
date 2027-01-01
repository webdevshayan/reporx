/**
 * Vitest global setup — runs before every test file's imports. Provides the
 * env contract app modules expect, so tests never need real credentials.
 * Tests run fully offline: LLM/GitHub/Blob are injected or mocked per test.
 */
import { randomBytes } from "node:crypto";

process.env.DATABASE_URL = `file:/tmp/reporx-vitest-${process.pid}-${randomBytes(4).toString("hex")}.db`;
process.env.SESSION_SECRET ??= "vitest-session-secret-vitest-session-secret-32b";
process.env.CRON_SECRET ??= "vitest-cron-secret";
process.env.LLM_BASE_URL ??= "http://127.0.0.1:9"; // tests inject fetchImpl; never hit
process.env.LLM_API_KEY ??= "vitest-llm-key-not-real";
process.env.LLM_MODEL ??= "test/model";
process.env.GH_TOKEN ??= "vitest-gh-token-not-real";
process.env.ALLOW_PAT_SIGNIN ??= "1";
