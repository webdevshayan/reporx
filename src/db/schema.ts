import { sqliteTable, text, integer, uniqueIndex, index } from "drizzle-orm/sqlite-core";

/**
 * Schema per docs/data-model.md v1. Random text ids everywhere (org_, repo_,
 * rpt_, job_ prefixes) — no sequential-id oracle for cross-org guessing
 * (security.md §6.1). Denormalized health_score on reports serves cheap
 * trend reads. UNIQUE(repo_id, period_start) on reports is the idempotency
 * keystone (architecture.md §5.4).
 */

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
  // Visibility captured from GitHub at add time and refreshed each run
  // (security.md §5 keys PII policy off repo.is_private).
  isPrivate: integer("is_private").notNull().default(0),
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
  // pdf.md §7: the row carries pdf_status so the dashboard can show
  // "PDF pending" vs the honest "skipped" (Blob token absent).
  pdfStatus: text("pdf_status", { enum: ["pending", "stored", "skipped", "failed"] })
    .notNull()
    .default("pending"),
  emailStatus: text("email_status", {
    enum: ["pending", "sent", "dry-run", "failed", "skipped"],
  }).notNull().default("pending"),
  createdAt: integer("created_at").notNull(),
}, (t) => [
  uniqueIndex("reports_repo_period_uq").on(t.repoId, t.periodStart),
  index("reports_trend_idx").on(t.repoId, t.healthScore, t.createdAt),
  index("reports_repo_idx").on(t.repoId, t.createdAt),
]);

export const reportJobs = sqliteTable("report_jobs", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  repoId: text("repo_id").notNull(),
  periodStart: text("period_start").notNull(),
  kind: text("kind", { enum: ["weekly", "manual"] }).notNull(),
  status: text("status", {
    enum: ["pending", "running", "failed", "dead", "done"],
  }).notNull().default("pending"),
  stage: text("stage", { enum: ["checks", "llm", "pdf", "store", "persist", "email"] }),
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
  status: text("status", {
    enum: ["active", "trialing", "past_due", "canceled", "none"],
  }).notNull().default("none"),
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
