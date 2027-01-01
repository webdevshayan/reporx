/**
 * Idempotent DDL — boot-time schema surface (docs/data-model.md §4 notes:
 * ensureSchema, not drizzle-kit, is what production runs on boot). Every
 * statement is CREATE ... IF NOT EXISTS so it can run on every request in
 * dev, in CI smoke tests, and on the deployed Vercel instance. Mirrors
 * src/db/schema.ts column-for-column (SQLite dialect only).
 */
export const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS orgs (
    id TEXT PRIMARY KEY NOT NULL,
    owner_account_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'free',
    stripe_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS repos (
    id TEXT PRIMARY KEY NOT NULL,
    org_id TEXT NOT NULL,
    gh_owner TEXT NOT NULL,
    gh_name TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    is_private INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL,
    removed_at INTEGER,
    FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY NOT NULL,
    repo_id TEXT NOT NULL,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    checks_json TEXT NOT NULL,
    summary_md TEXT NOT NULL,
    top_issues_json TEXT NOT NULL DEFAULT '[]',
    top_wins_json TEXT NOT NULL DEFAULT '[]',
    health_score INTEGER NOT NULL,
    pdf_url TEXT,
    pdf_token TEXT,
    pdf_status TEXT NOT NULL DEFAULT 'pending',
    email_status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS report_jobs (
    id TEXT PRIMARY KEY NOT NULL,
    org_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    period_start TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    stage TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    run_at INTEGER NOT NULL,
    locked_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY NOT NULL,
    org_id TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'free',
    status TEXT NOT NULL DEFAULT 'none',
    period_end INTEGER,
    provider TEXT NOT NULL DEFAULT 'none',
    provider_ref TEXT,
    FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    account_id INTEGER NOT NULL,
    login TEXT NOT NULL,
    gh_token_encrypted TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS repos_org_repo_uq ON repos (org_id, gh_owner, gh_name)`,
  `CREATE INDEX IF NOT EXISTS repos_org_idx ON repos (org_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS reports_repo_period_uq ON reports (repo_id, period_start)`,
  `CREATE INDEX IF NOT EXISTS reports_trend_idx ON reports (repo_id, health_score, created_at)`,
  `CREATE INDEX IF NOT EXISTS reports_repo_idx ON reports (repo_id, created_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS jobs_repo_period_kind_uq ON report_jobs (repo_id, period_start, kind)`,
  `CREATE INDEX IF NOT EXISTS jobs_claim_idx ON report_jobs (status, run_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS subs_org_active_uq ON subscriptions (org_id)`,
];
