# RepoRx — Release Plan

Status: Specification (v1, 2027-01-01). Six milestones, each with scope and testable acceptance criteria. Each milestone ships to production (main → Actions → Vercel) and leaves the app honestly functional — no milestone depends on absent integrations (Resend/Stripe run in dry-run/NotConfigured modes until wired).

| Milestone | Version | Theme | Depends on |
|---|---|---|---|
| M1 | v0.1.0 | Scaffold + CI + deploy | — |
| M2 | v0.2.0 | Check engine + tests | M1 |
| M3 | v0.3.0 | Report pipeline (LLM + PDF) | M2 |
| M4 | v0.4.0 | Dashboard + trends | M3 |
| M5 | v0.5.0 | Cron + email dry-run + idempotency | M4 |
| M6 | v0.6.0 | Security + plan gating + hardening | M5 |

---

## M1 — v0.1.0 Scaffold + CI

**Scope:** Next.js 15 App Router scaffold (TS strict, Tailwind v4, `server-only` markers, Zod env validation that hard-fails on missing `DATABASE_URL` and tolerates optional keys); Drizzle wired to Turso with `file:` dev fallback; full schema from data-model.md v1; `GET /api/health`; CI workflow (lint + typecheck + vitest); Vercel prebuilt production deploy workflow.

**Acceptance criteria:**
1. Push to `main` produces a green CI run (lint, typecheck, tests) and a production deploy.
2. `GET /api/health` on production returns `{"ok":true,"db":"up"}`.
3. `npm run db:generate && npm run db:migrate` works against the Turso URL; CI applies migrations to a `file:` DB as a smoke test.
4. Missing `DATABASE_URL` locally → dev server boots on `file:./local.db` with a startup log line.
5. No secret material appears in the repo (`git grep` gate for secret env names outside allowlisted files).

## M2 — v0.2.0 Check engine + tests

**Scope:** check engine skeleton (registry, runner, severity weights, caps, status enum); all 9 checks per checks.md; GitHub client + tarball fetch with caps (50 MB/200 MB); bundled `advisories.json` + `secret-rules.json`; fixture repos + golden tests; LLM payload builder (pure projection).

**Acceptance criteria:**
1. `runChecks(ctx)` returns the exact §2 shape for each check on golden fixtures (schema test passes).
2. Caps enforced: a >50 MB fixture tarball is refused (`tarball_status='too_large'`) and trees-based checks still run; a >200 MB decompressed fixture truncates with a note.
3. Secret scan: fixture with a planted `AKIA…` key returns `{rule_id, path, count}` and the serialized output contains **zero** occurrences of the key value.
4. Canary test: planted `CANARY-CODE-*` strings in scanned files never appear in `buildLlmPayload` output; payload ≤ 16 KB; all issue codes ∈ registry.
5. Health score matches the formula for a constructed worst-case fixture (deterministic assertion).
6. Engine runs offline (no registry/network) without crashing — degradation notes present, statuses `error|skipped` where applicable.

## M3 — v0.3.0 Report pipeline (LLM + PDF)

**Scope:** pipeline orchestrator with stage checkpointing; OpenRouter client (structured-input-only, Zod-validated output, 2 tries + deterministic fallback); `lib/report-data.ts` loader; `@react-pdf` document; Blob storage with unguessable tokens; `pdf_url` persistence.

**Acceptance criteria:**
1. A seeded job for a fixture repo completes: checks → summary → PDF → `pdf_url` set → report row written once.
2. LLM output contract enforced: malformed model output → validated fallback summary is written; report row always has non-empty `summary_md`.
3. PDF parity test: dashboard loader and PDF from one fixture assert identical score/check rows/issue titles.
4. Markdown safety test: adversarial `summary_md` samples produce no link targets except the constructed repo URL, no control chars, bounded lengths.
5. PDF determinism test: same fixture → byte-identical buffers; worst-case fixture renders < 10 s in CI.
6. Blob pathname contains a 32-hex token; `pdf_token` column populated; regeneration overwrites the same object.
7. OpenRouter failure (unreachable key/endpoint) → pipeline still completes with fallback summary (LLM is never a hard dependency).

## M4 — v0.4.0 Dashboard + trends

**Scope:** session auth (PAT sign-in behind `ALLOW_PAT_SIGNIN`, sessions table, encrypted token); dashboard pages (orgs, repos, reports list); report detail page; trend chart (client island); server actions (`createOrg`, `addRepo`, `removeRepo`, `runReportNow`); `/reports/{id}/pdf` route.

**Acceptance criteria:**
1. Unauthenticated `/dashboard` → redirect to `/signin`; sign-in with a valid PAT creates a session; invalid PAT → generic error + rate limit after 5 attempts/15 min per IP.
2. addRepo/createOrg/removeRepo/runReportNow all enforce the action contract (validate → session → membership-from-session → gate → revalidate); forged org ids in payloads have no effect (IDOR test §6.2).
3. Foreign report id on `/dashboard/reports/{id}` and `/reports/{id}/pdf` → 404 (tests for scenarios 1, 3, 5).
4. Trend chart renders last ≤ 8 weekly scores for a repo; empty state handled.
5. PDF route redirects to Blob for members and 404s otherwise; `Cache-Control: no-store` on the route.
6. No secrets/tokens in any RSC payload (CI grep gate + serialization test on dashboard output).

## M5 — v0.5.0 Cron + email dry-run + idempotency

**Scope:** `lib/period.ts` boundary logic; `/api/cron/weekly` pulse; `/api/queue/drain` with optimistic claim + checkpoint resume; `vercel.json` cron; Actions heartbeat workflow; `EmailSender` abstraction with `ResendSender` + `DryRunSender`; dead-letter handling.

**Acceptance criteria:**
1. Idempotency test: 10 concurrent pulses for the same period enqueue exactly one job per repo; 10 concurrent drains on one job produce exactly one report row (`UNIQUE(repo_id, period_start)` + claim guard verified under concurrency).
2. Pulse math: given `now` at N test dates, the computed completed period is correct across month/year boundaries (property test over 500 random dates).
3. Retry semantics: injected failure at each stage → job `failed`, attempts++, backoff set, resume continues from the saved stage; 5 failures → `dead` and pulse reports `dead_blocked`.
4. Drain endpoint requires Bearer `CRON_SECRET` (timing-safe compare test); wrong secret → 401.
5. With `RESEND_API_KEY` unset: pipeline completes and `email_status='dry-run'` with one structured log line, no network calls (mocked fetch asserts zero external email calls).
6. A report row for a completed period exists after exactly one pulse cycle for each eligible repo; running the pulse again changes nothing (snapshot comparison of table state).
7. `runReportNow` produces a `kind='manual'` job for the in-progress period that never collides with the weekly row (integration test).

## M6 — v0.6.0 Security + plan gating + hardening

**Scope:** per-org rate limits; IDOR test suite (all 10 scenarios); plan gating (free = 1 repo, org = 25) enforced in actions + job runner; `/pricing` and `/dashboard/billing` with Stripe `NotConfigured` notice; `StripeAdapter` interface + `NotConfigured` implementation; PII hygiene pass; security grep gates; SECURITY.md.

**Acceptance criteria:**
1. All 10 IDOR scenario tests green (security.md §6) — cross-org reads/adds/PDF/trend/webhook-forgery/cron/plan-bypass/flood/cookie.
2. Rate limits: each key fires its 429-equivalent action error after the documented threshold and resets after the window (clock-injected tests).
3. Free-plan org cannot add a 2nd repo via API, UI, or a forged action payload; job runner skips queued work for over-plan orgs (defense in depth test).
4. `/pricing` renders tiers; upgrade path shows the honest "Stripe not configured" notice and performs **no** payment action; `NotConfigured` adapter returns `{configured:false}` for every method.
5. PII sweep: fixture payloads + rendered PDFs contain no author names/emails (automated sweep over serialized report + PDF text extraction).
6. Security grep gates (token references, raw-HTML escape hatches, dynamic font registration) run in CI and fail on violations.
7. Full pipeline e2e on production data: one real repo → report visible on dashboard, PDF downloadable by owner, email dry-run logged, weekly pulse idempotent across two consecutive days.
