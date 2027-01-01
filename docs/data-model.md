# RepoRx — Data Model Specification

Status: Specification (v1, 2027-01-01). Drizzle ORM + Turso (libSQL). This is the sketch the implementation migrates from; column additions go through a written spec change, the constraints below are fixed.

## 1. Entity overview

```
orgs 1 ──── * repos 1 ──── * reports
  │ 1            │ 1              │ 1
  │              │                └── pdf blob (pdf_url + pdf_token)
  └── * subscriptions (1 active per org)
         * report_jobs (UNIQUE repo+period+kind)
rate_limits (free-standing)
sessions (auth)
```

## 2. Tables

### orgs

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | `org_` + 16-hex random (not sequential — IDOR surface, security.md §6.1) |
| `owner_account_id` | integer | GitHub account id of the owner (v0.x: only member) |
| `name` | text | display name |
| `plan` | text enum | `'free' \| 'org'` — mirror of the active subscription; updated only server-side on subscription events |
| `stripe_id` | text NULL | Stripe customer id, nullable (NotConfigured deployment leaves it null) |
| `created_at` | integer | epoch ms |

### repos

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | `repo_` + 16-hex random |
| `org_id` | text FK → orgs.id, ON DELETE CASCADE | |
| `gh_owner`, `gh_name` | text | GitHub coordinates (case-preserved; uniqueness case-insensitive) |
| `default_branch` | text | captured at add time; refreshed each run |
| `added_at` | integer | epoch ms; gates first-report eligibility (architecture.md §5.2) |
| `removed_at` | integer NULL | soft removal (report history retained) |

`UNIQUE(org_id, gh_owner, gh_name)` — same repo twice per org is impossible; one repo may exist in many orgs.

### reports

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | `rpt_` + 16-hex random |
| `repo_id` | text FK → repos.id, ON DELETE CASCADE | |
| `period_start` | text | ISO date `YYYY-MM-DD` (Monday, UTC) |
| `period_end` | text | ISO date (Sunday, UTC) |
| `checks_json` | text | full engine output (checks.md §2 shape + `engine_version`, `run_at`, `durations`, `tarball_status`) |
| `summary_md` | text | ≤ 4000 chars markdown (validated) |
| `top_issues_json` | text | ≤ 5 items (checks.md §13) |
| `top_wins_json` | text | ≤ 3 items |
| `health_score` | integer | denormalized 0–100 for cheap trend queries |
| `pdf_url` | text NULL | Blob URL (unguessable token in pathname) |
| `pdf_token` | text NULL | the 128-bit token (separate column so the URL is reconstructable without parsing) |
| `email_status` | text enum | `'pending' \| 'sent' \| 'dry-run' \| 'failed' \| 'skipped'` |
| `created_at` | integer | |

**`UNIQUE(repo_id, period_start)` — the idempotency keystone.** Cron reruns, concurrent workers, and pulse retries all converge here (`ON CONFLICT DO NOTHING`).

Indexes: `reports_repo_period (repo_id, period_start DESC)` (also serves the UNIQUE), `reports_score_trend (repo_id, health_score, created_at)` for trend reads.

### report_jobs (queue)

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | `job_` + 16-hex |
| `org_id`, `repo_id` | text FK | |
| `period_start` | text | |
| `kind` | text enum | `'weekly' \| 'manual'` |
| `status` | text enum | `'pending' \| 'running' \| 'failed' \| 'dead' \| 'done'` |
| `stage` | text enum NULL | last completed stage: `'checks' \| 'llm' \| 'pdf' \| 'store' \| 'persist' \| 'email'` (checkpointing, architecture.md §4.2) |
| `attempts` | integer | |
| `run_at` | integer | earliest claim time (backoff) |
| `locked_at` | integer NULL | staleness window 10 min for re-claim |
| `last_error` | text NULL | message only — no payloads/secrets |

`UNIQUE(repo_id, period_start, kind)` — enqueue dedupe. Index: `jobs_claim (status, run_at)`.

### subscriptions

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | |
| `org_id` | text FK → orgs.id | one active row per org (`UNIQUE(org_id)` on active status enforced app-side) |
| `plan` | text enum | `'free' \| 'org'` |
| `status` | text enum | `'active' \| 'trialing' \| 'past_due' \| 'canceled' \| 'none'` (default `'none'` = no billing configured) |
| `period_end` | integer NULL | subscription period |
| `provider` | text enum | `'stripe' \| 'none'` |
| `provider_ref` | text NULL | Stripe subscription id |

Seeded with `(plan='free', status='none', provider='none')` at org creation — plan gating works with zero Stripe involvement (honest NotConfigured mode).

### sessions

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | 32-byte random; cookie value |
| `account_id` | integer | GitHub account id |
| `login` | text | |
| `gh_token_encrypted` | text | AES-256-GCM (security.md §3.1) |
| `expires_at` | integer | |
| `created_at` | integer | |

### rate_limits

| Column | Type | Notes |
|---|---|---|
| `key` | text PK | e.g. `runReportNow:{orgId}` (security.md §7) |
| `window_start` | integer | |
| `count` | integer | |

## 3. Drizzle sketch

```ts
import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";

export const orgs = sqliteTable("orgs", {
  id: text("id").primaryKey(),
  ownerAccountId: integer("owner_account_id").notNull(),
  name: text("name").notNull(),
  plan: text("plan", { enum: ["free", "org"] }).notNull().default("free"),
  stripeId: text("stripe_id"),
  createdAt: integer("created_at").notNull(),
});

export const repos = sqliteTable("repos", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  ghOwner: text("gh_owner").notNull(),
  ghName: text("gh_name").notNull(),
  defaultBranch: text("default_branch").notNull().default("main"),
  addedAt: integer("added_at").notNull(),
  removedAt: integer("removed_at"),
}, (t) => [
  uniqueIndex("repos_org_repo_uq").on(t.orgId, t.ghOwner, t.ghName),
  index("repos_org_idx").on(t.orgId),
]);

export const reports = sqliteTable("reports", {
  id: text("id").primaryKey(),
  repoId: text("repo_id").notNull().references(() => repos.id, { onDelete: "cascade" }),
  periodStart: text("period_start").notNull(),
  periodEnd: text("period_end").notNull(),
  checksJson: text("checks_json").notNull(),
  summaryMd: text("summary_md").notNull(),
  topIssuesJson: text("top_issues_json").notNull().default("[]"),
  topWinsJson: text("top_wins_json").notNull().default("[]"),
  healthScore: integer("health_score").notNull(),
  pdfUrl: text("pdf_url"),
  pdfToken: text("pdf_token"),
  emailStatus: text("email_status", { enum: ["pending","sent","dry-run","failed","skipped"] })
    .notNull().default("pending"),
  createdAt: integer("created_at").notNull(),
}, (t) => [
  uniqueIndex("reports_repo_period_uq").on(t.repoId, t.periodStart),
  index("reports_trend_idx").on(t.repoId, t.createdAt),
]);

export const reportJobs = sqliteTable("report_jobs", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  repoId: text("repo_id").notNull(),
  periodStart: text("period_start").notNull(),
  kind: text("kind", { enum: ["weekly", "manual"] }).notNull(),
  status: text("status", { enum: ["pending","running","failed","dead","done"] }).notNull().default("pending"),
  stage: text("stage", { enum: ["checks","llm","pdf","store","persist","email"] }),
  attempts: integer("attempts").notNull().default(0),
  runAt: integer("run_at").notNull(),
  lockedAt: integer("locked_at"),
  lastError: text("last_error"),
  createdAt: integer("created_at").notNull(),
}, (t) => [
  uniqueIndex("jobs_repo_period_kind_uq").on(t.repoId, t.periodStart, t.kind),
  index("jobs_claim_idx").on(t.status, t.runAt),
]);

export const subscriptions = sqliteTable("subscriptions", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  plan: text("plan", { enum: ["free", "org"] }).notNull().default("free"),
  status: text("status", { enum: ["active","trialing","past_due","canceled","none"] })
    .notNull().default("none"),
  periodEnd: integer("period_end"),
  provider: text("provider", { enum: ["stripe", "none"] }).notNull().default("none"),
  providerRef: text("provider_ref"),
}, (t) => [uniqueIndex("subs_org_active_uq").on(t.orgId)]);

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  accountId: integer("account_id").notNull(),
  login: text("login").notNull(),
  ghTokenEncrypted: text("gh_token_encrypted").notNull(),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const rateLimits = sqliteTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: integer("window_start").notNull(),
  count: integer("count").notNull(),
});
```

## 4. Notes and policies

- **Random text ids** everywhere (`org_`, `repo_`, `rpt_`, `job_` prefixes): no sequential-id oracle for cross-org guessing (defense-in-depth alongside authorization — security.md §6.1).
- **Denormalized `health_score`** on reports: the trend chart is a bounded single-index scan over `(repo_id, created_at)` without parsing JSON blobs.
- **JSON columns are validated on write** (Zod parse of `checks_json` and `top_*_json` in the pipeline) and on read in the loader; corrupt rows surface as 404 with a `check_json_corrupt` note rather than a 500.
- **Migrations**: drizzle-kit `generate` → SQL files committed under `drizzle/`; CI applies them to a `file:` DB as a smoke test; production applies on deploy.
- **Retention**: reports retained indefinitely in v0.x (small JSON rows); PDF blobs deletable via follow-up cleanup job (90-day retention target documented, not enforced this milestone).
- **No PII columns** beyond GitHub account id/login and the owner's report-recipient email (stored on `orgs` as a follow-up column; v0.x uses the GitHub public profile email at send time without persisting it — security.md §5).
