CREATE TABLE `orgs` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_account_id` integer NOT NULL,
	`name` text NOT NULL,
	`plan` text DEFAULT 'free' NOT NULL,
	`stripe_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `rate_limits` (
	`key` text PRIMARY KEY NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `report_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`period_start` text NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`stage` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`run_at` integer NOT NULL,
	`locked_at` integer,
	`last_error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_repo_period_kind_uq` ON `report_jobs` (`repo_id`,`period_start`,`kind`);--> statement-breakpoint
CREATE INDEX `jobs_claim_idx` ON `report_jobs` (`status`,`run_at`);--> statement-breakpoint
CREATE TABLE `reports` (
	`id` text PRIMARY KEY NOT NULL,
	`repo_id` text NOT NULL,
	`period_start` text NOT NULL,
	`period_end` text NOT NULL,
	`checks_json` text NOT NULL,
	`summary_md` text NOT NULL,
	`top_issues_json` text DEFAULT '[]' NOT NULL,
	`top_wins_json` text DEFAULT '[]' NOT NULL,
	`health_score` integer NOT NULL,
	`pdf_url` text,
	`pdf_token` text,
	`pdf_status` text DEFAULT 'pending' NOT NULL,
	`email_status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reports_repo_period_uq` ON `reports` (`repo_id`,`period_start`);--> statement-breakpoint
CREATE INDEX `reports_trend_idx` ON `reports` (`repo_id`,`health_score`,`created_at`);--> statement-breakpoint
CREATE INDEX `reports_repo_idx` ON `reports` (`repo_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `repos` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`gh_owner` text NOT NULL,
	`gh_name` text NOT NULL,
	`default_branch` text DEFAULT 'main' NOT NULL,
	`is_private` integer DEFAULT 0 NOT NULL,
	`added_at` integer NOT NULL,
	`removed_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repos_org_repo_uq` ON `repos` (`org_id`,`gh_owner`,`gh_name`);--> statement-breakpoint
CREATE INDEX `repos_org_idx` ON `repos` (`org_id`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` integer NOT NULL,
	`login` text NOT NULL,
	`gh_token_encrypted` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`plan` text DEFAULT 'free' NOT NULL,
	`status` text DEFAULT 'none' NOT NULL,
	`period_end` integer,
	`provider` text DEFAULT 'none' NOT NULL,
	`provider_ref` text,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subs_org_active_uq` ON `subscriptions` (`org_id`);