# RepoRx — Performance + SEO Review

Status: **Completed** (2027-01-02). Measured numbers are from the local sandbox
(`test/unit/perf/budgets.test.ts` logs them on every run); budgets are the
documented ceilings. SEO work covers the public pages only.

## Performance

### Budgets (all PASS, measured with mocked network; see `test/unit/perf/budgets.test.ts`)

| Metric | Budget | Measured (local, mocked) | Where pinned |
|---|---|---|---|
| Full pipeline incl. in-request drain | ≤ 60 s function budget (45 s wall cap inside) | **1.25 s** (incl. a simulated 1.2 s LLM round-trip; actual local pipeline compute ≈ 50 ms) | `perf/budgets.test.ts` "pipeline_wall_ms" |
| PDF render (full report, 7-point trend) | ≤ 10 s | **≈ 75–90 ms**, 4.5 KB output | `perf/budgets.test.ts` "pdf_render_ms" |
| Trend query with 12 seeded periods (8+ requested) | ≤ 2 s, returns ≤ 8 | **≈ 1–3 ms**, exactly 8 rows (newest 8, oldest→newest) | `perf/budgets.test.ts` "trend_query_ms" |
| Report page loader (trend + full assembly) | ≤ 2 s | **≈ 2 ms** | `perf/budgets.test.ts` "report_page_loader_ms" |
| Dashboard loader, 2 orgs × 25 repos | ≤ 2 s local; flat query count | **≈ 2–3 ms** | `perf/budgets.test.ts` "dashboard_loader_ms" |
| Drain endpoint heartbeat window | ≤ 60 s (`maxDuration=60`, heartbeat every 30 min) | one job per invocation, pipeline self-caps at 45 s (wall breach → released to pending) | `CAPS.drainWallBudgetMs`, `api/queue/drain` |

### FIX applied: dashboard N+1 (the one material perf finding)

`loadDashboardData` previously issued **2 queries per org + 3 queries per repo**
(with an Org-plan workspace of 25 repos: ~77 round-trips against remote Turso at
~40–60 ms RTT each → several seconds of dashboard render). It is now **batched to
a flat 7 queries regardless of repo count**:

1. orgs for the account;
2. all repos for all of the account's orgs (`IN`);
3. all reports for all repos (one ordered scan; latest picked per repo in JS) —
   also yields per-repo report counts in the same pass;
4. latest job status per repo (`GROUP BY repo_id` + SQLite `MAX(created_at)`
   bare-column semantics);
5. dead-job counts per org (`GROUP BY`);
6. latest dead-job error per org (`MAX(run_at)` bare-column);
7. (the org query above = 7 total).

Correctness is pinned by the perf test (latest report wins, counts, active-job
indicator, dead-letter surfacing per org) and by the existing dashboard flows.
Local file-DB timing is ~2–3 ms; against Turso the round-trip count is what
matters and it is now O(1) in repo count.

### Other observations (no action needed at MVP scale)

- Trend query rides `reports_trend_idx (repo_id, health_score, created_at)`; the
  `lt(period_start)` + `ORDER BY created_at DESC LIMIT 8` scan is bounded by the
  repo's report history (a few rows/week at most).
- The pipeline's per-stage wall budget (45 s) and the stage cache in `/tmp` keep
  any single drain inside the heartbeat window; a platform cut leaves the job
  `running` and the 10-minute stale-lock re-claim resumes it.
- PDF render is CPU-only (built-in fonts), measured well inside 10 s at 2× the
  real report's content volume.

## SEO (public pages only: `/` and `/pricing`)

Implemented this pass (there was NO robots.txt, sitemap.xml, OG/twitter, or
canonical before):

| Item | Status | Notes |
|---|---|---|
| Title / description | PASS | Root layout default + template (`%s · RepoRx`); pricing has its own title/description |
| Canonical | PASS | `/` and `/pricing` export `alternates.canonical`; rendered `<link rel="canonical">` verified live |
| OpenGraph | PASS | Root defaults (og:title/description/url/site_name/type) + page-level og:url; rendered tags verified live |
| Twitter card | PASS | `summary` card with title/description, rendered tag verified live |
| robots.txt | PASS | `src/app/robots.ts` — Allow `/` + `/pricing`, Disallow `/api/`, `/dashboard`, `/dashboard/`, `/signin`, `/reports/`, `/reports`; dynamic (runtime APP_URL) |
| sitemap.xml | PASS | `src/app/sitemap.ts` — exactly the two public pages; dynamic (runtime APP_URL) |
| noindex on gated pages | PASS | dashboard layout (`/dashboard`, `/dashboard/billing`, `/dashboard/reports/*`) + `/signin` export `robots: {index:false, follow:false}`; rendered `<meta name="robots" content="noindex, nofollow">` verified live |
| Semantic headings | PASS | render test: exactly one `<h1>` on `/` and `/pricing`, feature sections as `<h2>` |
| Origin resolution | — | `appUrl()`: `APP_URL` → `VERCEL_PROJECT_PRODUCTION_URL` → `VERCEL_URL` → localhost. **For the prerendered `/` and `/pricing` metadata, APP_URL is a build-time input** (Vercel builds with project env; robots/sitemap are runtime-dynamic). |
| Render test | PASS | `test/unit/seo/meta.test.tsx` pins metadata exports (og/twitter/canonical/noindex), robots/sitemap shape, and server-renders both public pages asserting the single `<h1>` |

### Env-contract parity (quality review item)

`README` env table ↔ `.env.example` ↔ `env.ts` reads are now aligned:
`ALLOW_PAT_SIGNIN`, `APP_URL`, `BLOB_STORE_ID` (platform-connected store),
`WEBHOOK_SECRET`, `EMAIL_FROM`, `GITHUB_CLIENT_ID/SECRET` (future), and
`TURSO_AUTH_TOKEN` accepted as an alias for `DATABASE_AUTH_TOKEN`.

## Quality gates (this pass)

- `npm run typecheck` — clean.
- `npm run lint` — clean.
- `npm run build` — green; route table: robots.txt + sitemap.xml now ƒ (dynamic).
- `npm test` — 209 tests, green ×3 (flake sweep, forked/isolated workers).
- `npm run scan:secrets` — clean (132 tracked files).
- `npm run db:smoke` — migration applies; all 7 tables present (the fixed
  `0000_init.sql` now matches the runtime DDL).
- `node scripts/security-grep.mjs` — clean.
