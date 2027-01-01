# RepoRx — Architecture

Status: Specification (v1, 2027-01-01). This document is the architectural source of truth for RepoRx. Implementation issues reference the sections here by number.

RepoRx is a weekly repo health report delivered as a PDF in your inbox. You add repositories to a workspace (called an **org** throughout the codebase), a scheduled pulse runs a check engine (dependencies, security, hygiene) against each repo, a summary is produced by an LLM **from structured check results only — never raw code**, a PDF is rendered from the **same data the dashboard shows**, the PDF is emailed, and the dashboard keeps the report history plus a trend chart.

---

## 1. Stack

| Layer | Choice | Notes |
|---|---|---|
| Framework | Next.js 15 (App Router) + React 19, TypeScript `strict` | RSC-first; Server Actions for mutations |
| Styling | Tailwind CSS v4 | dashboard + landing only |
| DB | Turso (libSQL) via Drizzle ORM + `@libsql/client` | `DATABASE_URL`/`DATABASE_AUTH_TOKEN`; `file:` fallback for dev/CI |
| Checks | Custom engine in `src/server/checks` | no third-party SAST; bundled advisory list + gitleaks-style regexes |
| GitHub access | REST via `src/server/github` | server-side token only (see security.md) |
| LLM | OpenRouter, `meta-llama/llama-3.3-70b-instruct` (verified working) | `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL` |
| PDF | `@react-pdf/renderer` | declarative, no DOM/HTML (see pdf.md) |
| Blob storage | Vercel Blob (`@vercel/blob`) | unguessable token in pathname |
| Email | Resend via pluggable `EmailSender` | **Resend absent this session** → `DryRunSender` when `RESEND_API_KEY` unset |
| Billing | `StripeAdapter` interface | `NotConfigured` implementation this session; subscriptions table + plan gating are live |
| Validation | Zod | all server-action inputs, all LLM output, all env |
| Tests | Vitest | unit + golden fixtures + security property tests |
| Deploy | GitHub Actions → `vercel pull / build --prod / deploy --prebuilt --prod` | secrets `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` on the repo |
| Cron | Vercel cron (1/day, Hobby cap) + GitHub Actions heartbeat | cron is only a pulse; period logic lives in the app |

## 2. Module map

```
src/
  app/                          # Next.js App Router (pages + route handlers)
    page.tsx                    # landing + pricing anchor
    pricing/page.tsx            # pricing (Stripe NotConfigured notice renders here)
    signin/page.tsx             # sign-in (session auth, see security.md §3)
    dashboard/
      page.tsx                  # orgs + repos + reports overview
      reports/[id]/page.tsx     # single report view + trend chart
      billing/page.tsx          # plan status; Stripe NotConfigured notice
    reports/[id]/pdf/route.ts   # PDF delivery route (org-scoped gate → Blob redirect)
    api/
      health/route.ts           # GET  liveness + DB ping
      cron/weekly/route.ts      # POST pulse: enqueue due weekly reports
      queue/drain/route.ts      # POST claim + run pipeline jobs
  server/
    actions/                    # "use server" actions: createOrg, addRepo, removeRepo, runReportNow
    auth/                       # sessions, sign-in verification, cookie helpers
    checks/                     # check engine (registry, runner, caps, data/advisories.json, data/secret-rules.json)
    report/                     # pipeline orchestrator (stages, checkpointing)
    llm/                        # OpenRouter client + payload builder + output validator
    pdf/                        # @react-pdf document + renderToBuffer wrapper
    email/                      # EmailSender contract; ResendSender | DryRunSender
    stripe/                     # StripeAdapter contract; NotConfigured implementation
    github/                     # REST client (repo meta, trees, tarball, commits) + caps
    db/                         # drizzle schema + client (Turso | file: fallback)
  lib/
    report-data.ts              # ONE source of truth for dashboard + PDF + email text
    period.ts                   # ISO-week period boundaries + due logic
    scoring.ts                  # severity weights, per-check caps, health score
  components/
    dashboard/                  # RSC components; charts are the only 'use client' islands
    charts/                     # trend chart ('use client')
```

Rules of the map: `components/` may import from `lib/` but never from `server/`. `server/` modules are marked with the `server-only` package so any accidental client import fails the build. `app/` is the only layer allowed to import from both.

## 3. React Server Component rules

1. **Server Components by default.** Every page and data-rendering component is an RSC. `'use client'` is allowed only in `components/charts/` and small form shells (signin form, org/repo add forms, `runReportNow` button).
2. **Secrets never cross the RSC boundary.** GitHub tokens, session rows, `DATABASE_*`, `LLM_*`, `RESEND_*` are read only inside `server/` modules. Props passed to client components are plain derived data (numbers, strings, arrays) assembled by server loaders. A CI grep test asserts no token-bearing module is imported from `components/` or `app/` client files (see security.md §4).
3. **Data loading is server-side** in RSC bodies via `lib/report-data.ts` — no client-side fetching of report data, no `tRPC`/SWR on the dashboard.
4. **Mutations are Server Actions** from `server/actions/` only. Every action: (a) Zod-validates input, (b) resolves the session, (c) resolves org membership **from the session, never from client-provided ids** (IDOR rule — security.md §6), (d) enforces plan gating and rate limits, (e) calls `revalidatePath` on success.
5. **Dynamic rendering.** `/dashboard/**` and `/signin` render dynamically (session-dependent). The landing page is static. `/reports/[id]/pdf` is a Route Handler, not a page.
6. **No direct DB access from `app/`.** Pages import loaders from `lib/`; `lib/` imports the Drizzle client from `server/db/`. This keeps one query surface and makes the audit easy.

## 4. Report pipeline

### 4.1 Flow

```
Vercel cron (daily 06:00 UTC)  ──► POST /api/cron/weekly      (pulse: enqueue due reports)
GH Actions heartbeat (30 min)  ──► POST /api/queue/drain      (claim + run jobs)
runReportNow (user action)     ──► enqueue report_jobs(kind='manual')
                                         │
                                         ▼
                    report_jobs row (UNIQUE(repo_id, period_start, kind))
                                         │  claim: UPDATE … SET status='running'
                                         │         WHERE id=? AND status='pending'
                                         ▼
              pipeline(repo, period) — stages, checkpointed on job row:
   1  github.meta()        default branch, repo visibility, HEAD sha
   2  github.trees()       recursive tree (file sizes) — large_files, dep_count inputs
   3  github.tarball()     archive download, caps 50 MB download / 200 MB decompressed
   4  checks.run()         9 checks → checks[] + health score (checks.md §2–§12)
   5  llm.summarize()      structured checks JSON in → validated {summary_md, top_issues, top_wins}
   6  pdf.render()         shared report-data loader → @react-pdf buffer (≤10 s budget)
   7  blob.put()           reports/{reportId}/{32-hex-token}.pdf → pdf_url
   8  report insert        INSERT … ON CONFLICT (repo_id, period_start) DO NOTHING
   9  email.send()         EmailSender → email_status ('sent' | 'dry-run' | 'failed')
                          job → done   (any stage failed → job failed, attempts++)
```

### 4.2 Stage checkpointing

`report_jobs.stage` records the last completed stage (`checks|llm|pdf|store|persist|email`). A job that times out (serverless budget, see §7) or crashes is re-claimable after `locked_at` staleness (10 min); on re-claim the pipeline resumes at the saved stage instead of restarting. This keeps each drain invocation short and makes recovery real rather than best-effort.

### 4.3 Failure semantics

- Any stage failure: job → `failed` with `last_error` (message only, no secrets/payloads), `attempts++`, exponential backoff on `run_at`.
- No partial report row is ever written; the report row is written **once, atomically** at stage 8.
- Poison jobs (5 attempts): `status='dead'`, surfaced on the dashboard org card. The next daily pulse still tries to enqueue (it is idempotent), but a dead job for the same (repo, period, kind) blocks re-enqueue until manually cleared — prevents silent infinite retries.
- The LLM is never a hard dependency: if OpenRouter fails twice, the pipeline writes a **deterministic fallback summary** assembled from check metrics (same shape, template text) and proceeds to PDF/email. `checks_json` always exists; `summary_md` always exists.

## 5. Period boundary + idempotency

### 5.1 Periods

- A period is an **ISO week: Monday 00:00:00 UTC → Sunday 23:59:59 UTC**. `period_start` is the Monday (date), `period_end` is the Sunday (date). All boundary math lives in `lib/period.ts` (pure functions, unit-tested, no ambient timezone dependence — everything UTC).
- **Weekly reports cover the completed previous week.** When the daily pulse runs at 06:00 UTC, the completed period is the week that ended the previous day.

### 5.2 Pulse logic (cron is only a pulse)

`/api/cron/weekly` does exactly this:

1. Compute `P` = the most recent **completed** period.
2. For every repo whose org has reports enabled and whose `added_at < P.period_end`:
   - If a `reports` row with `(repo_id, period_start = P.start)` exists → skip (idempotent skip).
   - Else, if an active (`pending|running|failed`) `report_jobs` row with `(repo_id, P.start, 'weekly')` exists → skip (queue dedupe).
   - Else → `INSERT INTO report_jobs … ON CONFLICT (repo_id, period_start, kind) DO NOTHING`.
3. Return `{period_start, enqueued, skipped_existing_report, skipped_existing_job, dead_blocked}`.

Because the pulse runs **daily** against a **weekly** boundary, a report that failed yesterday is retried today automatically. The cron schedule (1/day on Vercel Hobby) is therefore sufficient: scheduling intelligence lives in `lib/period.ts`, not in cron configuration.

### 5.3 Manual runs

`runReportNow` targets the **current in-progress period** (`kind='manual'`). Snapshot semantics: "what would the report say right now". It never collides with weekly rows (different `period_start`) and the pulse never targets the in-progress period, so manual and weekly runs cannot duplicate each other.

### 5.4 Idempotency layers (each is independently sufficient)

1. **Enqueue dedupe** — `UNIQUE(repo_id, period_start, kind)` on `report_jobs` + `ON CONFLICT DO NOTHING`. Two concurrent pulses enqueue one job.
2. **Claim guard** — optimistic `UPDATE report_jobs SET status='running', locked_at=now WHERE id=? AND status='pending'`; the driver checks the affected-row count. Only one worker wins; losers move on.
3. **Report uniqueness** — `UNIQUE(repo_id, period_start)` on `reports`; the insert uses `ON CONFLICT DO NOTHING`. If a concurrent worker finished first, the loser discards its result and completes its job.
4. **Email guard** — email sends only after the report row is committed, and only when `email_status IN ('pending','failed')`. A rerun of stage 9 never double-sends.

Net guarantee: **cron may fire any number of times, at any concurrency; each (repo, period) yields at most one report row and at most one email.**

## 6. Configuration & secrets

| Env | Required | Used by | Notes |
|---|---|---|---|
| `DATABASE_URL`, `DATABASE_AUTH_TOKEN` | yes | `server/db` | Turso. `file:./local.db` fallback when unset (dev/CI) |
| `GH_TOKEN` | yes (operator) | `server/github` | classic PAT, repo+workflow scope; server-side only. User sessions carry their own token (security.md §3) |
| `SESSION_SECRET` | yes | `server/auth` | HMAC signing + AES-GCM key derivation for stored session tokens |
| `CRON_SECRET` | yes | cron/drain routes | Bearer compare, timing-safe (security.md §8) |
| `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` | yes | `server/llm` | OpenRouter |
| `RESEND_API_KEY`, `EMAIL_FROM` | optional | `server/email` | **absent this session** → `DryRunSender` |
| `BLOB_READ_WRITE_TOKEN` | optional* | `server/pdf` store | absent → PDF stage writes nothing, report marks `pdf_status='skipped'` honestly |
| `STRIPE_SECRET_KEY` | optional | `server/stripe` | absent → `NotConfigured` adapter; pricing page shows honest notice |
| `ALLOW_PAT_SIGNIN` | optional | `server/auth` | PAT sign-in enabled until a GitHub OAuth App exists (follow-up) |

*Blob is configured on the deployed Vercel project; code treats it as optional so local/dev runs degrade honestly.

Secrets are provisioned out-of-band (deployment platform or a secrets directory on the operator machine); they are **never** committed, echoed, or logged. `.env.example` lists keys with placeholder values only.

## 7. Runtime budget on serverless

- One drain invocation claims **one** job and enforces a **45 s wall budget** (leaves headroom under a 60 s function limit). If the budget is exhausted mid-pipeline, the stage boundary is checkpointed and the job returns to `pending` with `run_at=now+1min`; the next heartbeat resumes it.
- Stage budgets: checks 20 s (tarball caps enforce the rest), LLM 15 s (two tries, then fallback), PDF 10 s (hard — pdf.md §6), blob+persist+email 10 s.
- Backlog drains across heartbeats: 30 min heartbeat × 1 job ≈ throughput ceiling of 48 jobs/h; acceptable for ≤ a few hundred repos. A scale-up follow-up widens the claim batch instead of parallelizing inside one invocation.

## 8. Deployment topology

- **Push to `main` → GitHub Actions** runs lint/typecheck/tests, then `vercel pull → vercel build --prod → vercel deploy --prebuilt --prod` with repo secrets `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`. No other deploy path is supported.
- **Vercel cron** (Hobby: 1/day max): `{"crons":[{"path":"/api/cron/weekly","schedule":"0 6 * * *"}]}` — the pulse.
- **GitHub Actions heartbeat** (every 30 min): `curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" $APP_URL/api/queue/drain` — the worker.
- DB: Turso `reporx-shayanali.aws-ap-south-1.turso.io` (already attached to Vercel project). Local/CI dev uses the `file:` fallback.
- Environments: production only in v0.x; previews disabled until a preview DB story exists (follow-up).

## 9. Billing design (honest, no fake success)

- Source of truth for entitlements: `subscriptions` row per org (`plan`, `status`) mirrored to `orgs.plan` on change. Plan gating (free = 1 repo per org, `org` = up to 25) is enforced **server-side** in `addRepo` and again in the job runner (defense in depth).
- `StripeAdapter` interface: `createCheckoutSession(org, priceId)`, `createPortalSession(org)`, `verifyWebhook(payload, sig)`. This session ships **`NotConfigured`**: every method returns `{configured: false}` / throws `BillingNotConfigured`, which the UI renders as an honest notice ("Billing is not configured in this deployment — plans are fixed to Free. Real checkout is a documented follow-up."). No simulated payment success anywhere.
- The pricing page displays plan tiers; the upgrade button is disabled with the notice when the adapter is not configured. Webhook ingestion (`/api/webhooks/stripe`, HMAC-verified with the webhook secret) is specified in api.md but ships only with the real integration.

## 10. Explicit non-goals (v0.x)

- No code analysis beyond the defined checks; no raw code ever leaves the check engine (checks.md §13).
- No multi-user org membership (owner-only in v0.x; invites are a follow-up).
- No inline PDF generation on GET — PDFs are produced in the pipeline only (pdf.md §7).
- No payment success simulation; real Stripe checkout is a documented follow-up.

## 11. Follow-ups (tracked as issues)

GitHub OAuth App sign-in; Resend live sender; Stripe checkout + webhooks; org member invites; per-user repo-install GitHub App (replaces PAT-based repo access); preview environments.
