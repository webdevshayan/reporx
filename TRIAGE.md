# Issue triage — 2027-01-02

Every open issue was classified against the code at main (tip of 2027-01-02) during a fleet audit. Delivered plan items are marked CLOSE — they will be closed with a comment after this PR merges. Review findings are KEEP with their evidence.

## KEEP (1)

| # | title | why |
|---|-------|-----|
| #33 | Bug: react-pdf/renderer React 19 peer-dependency compatibility risk | Verified unfixed at tip: package.json pins `@react-pdf/renderer` ^4.3.1 alongside `react` ^19.1.1 — the peer-dependency conflict risk is real and unresolved. |

## CLOSE (33 — delivered, verified at tip)

Build-plan items delivered (spot-checked: #31 → test/unit/security/idor.test.ts all cross-org IDOR scenarios; #29 → test/unit/queue/idempotency.test.ts cron-rerun idempotency).

- #1 — Infra: scaffold Next.js 15 App Router app (TS strict, Tailwind v4, Zod env validation)
- #2 — Infra: wire Drizzle ORM to Turso with file: dev fallback + GET /api/health
- #3 — Infra: CI workflow — lint + typecheck + vitest on PR and main
- #4 — Infra: Vercel prebuilt production deploy via GitHub Actions (push main only)
- #5 — Schema: Drizzle tables — orgs, repos, reports, report_jobs, subscriptions, sessions, rate_limits + indexes
- #6 — Check engine skeleton: registry, runner, severity weights, per-check caps, status enum
- #7 — Check: dependency audit — lockfile parse + bundled advisory list + npm audit fallback; composer/cargo presence
- #8 — Check: outdated deps — package.json ranges vs lockfile resolution age
- #9 — Check: hygiene — TODO/FIXME density, license validity (SPDX allowlist), commit freshness
- #10 — Check: test-coverage signals — test dirs + runner config presence
- #11 — Check: secret scan (gitleaks-style) with mandatory redaction — counts + paths only
- #12 — Check: large files >500KB (git trees) + dependency count (lockfile)
- #13 — GitHub client module + tarball fetch with hard caps
- #14 — Fixture repos + golden tests for the check engine
- #15 — Report pipeline orchestrator: claim job → checks → LLM → PDF → store → persist → email
- #16 — OpenRouter LLM client: structured-input-only, Zod-validated output, retry + deterministic fallback
- #17 — Security test: LLM payload contains structured check metadata ONLY (canary assertion)
- #18 — PDF document with @react-pdf/renderer mirroring the dashboard (same loader)
- #19 — Perf: PDF generation budget ≤10s and bounded document size
- #20 — Store PDF to Vercel Blob with unguessable tokens; persist pdf_url on the report row
- #21 — Shared report-data loader — ONE source of truth for dashboard, PDF, and email
- #22 — Auth: sessions table + PAT sign-in behind ALLOW_PAT_SIGNIN (OAuth migration path)
- #23 — Dashboard: orgs + repos + report history pages with add/remove/run-now actions
- #24 — Report detail page + trend chart (last 8 weekly scores)
- #25 — GET /reports/{id}/pdf route: org-scoped gate → 302 to Blob (never generates on GET)
- #26 — Period-boundary pulse logic + report job queue with optimistic claim
- #27 — Security: /api/cron/weekly + /api/queue/drain with CRON_SECRET (timing-safe compare)
- #28 — EmailDelivery abstraction: ResendSender + DryRunSender selected by RESEND_API_KEY presence
- #29 — Idempotency + concurrency tests: cron reruns never duplicate reports or emails
- #30 — Security: per-org rate limits via rate_limits table (atomic upsert helper)
- #31 — Security: IDOR test suite — all 10 cross-org scenarios from the threat model
- #32 — Feature: plan gating (free=1 repo, org=25) + pricing page + billing page with Stripe NotConfigured notice
- #34 — Docs: ops runbook — secrets handling, cron/heartbeat ops, token rotation, Turso notes
