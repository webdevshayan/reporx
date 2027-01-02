# RepoRx

**Weekly repo health reports as a PDF in your inbox.**

Add the repos you maintain. Every week, RepoRx runs a check engine over each one (dependency advisories, outdated packages, committed secrets, hygiene signals), summarizes the results with an LLM (from **structured check data only, never your code**), renders a one-page PDF from the same data the dashboard shows, and emails it to you. The dashboard keeps the history and a trend chart so you can see the repo getting (or not getting) healthier.

## How it works

```
add repos ─► weekly check run ─► LLM summary (structured results only)
          ─► PDF (@react-pdf/renderer, same data as dashboard)
          ─► email (Resend, or honest dry-run when unset)
          ─► dashboard (report history + trend chart)
```

- **Checks (9):** dependency audit, outdated deps, TODO/FIXME density, test signals, license validity, commit freshness, secret scan (findings redacted to count + path — the matched value never leaves the engine), large files, dependency count. Full spec: [`docs/checks.md`](docs/checks.md).
- **Idempotent weekly pipeline:** a daily cron pulse enqueues reports for repos whose ISO-week period boundary is due; `UNIQUE(repo_id, period_start)` guarantees cron reruns never duplicate. [`docs/architecture.md`](docs/architecture.md).
- **Privacy:** the LLM receives structured check metadata only — no code, no file contents, no secrets, no author emails. Verified by a CI canary test. [`docs/security.md`](docs/security.md).
- **Honest integrations:** no email credentials? Pipeline runs end-to-end with a dry-run sender. No Stripe setup? Pricing and gating are real, checkout is clearly labeled "not configured" — no fake payment success.

## Quickstart

```bash
git clone https://github.com/webdevshayan/reporx.git && cd reporx
npm install
cp .env.example .env.local        # fill DATABASE_URL etc., or leave unset for file: dev DB
npm run db:migrate                # applies Drizzle migrations (file: DB in dev)
npm run dev                       # http://localhost:3000
```

Deploy is push-to-`main` → GitHub Actions → `vercel build --prod / deploy --prebuilt`. The weekly pulse is a single daily Vercel cron hitting `/api/cron/weekly`; a GitHub Actions heartbeat every 30 min drains the queue via `/api/queue/drain`.

## Environment

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` / `DATABASE_AUTH_TOKEN` | yes | Turso (libSQL); `file:./local.db` fallback for dev/CI. `TURSO_AUTH_TOKEN` is accepted as an alias for the auth token |
| `GH_TOKEN` | yes | Operator GitHub PAT — server-side only |
| `SESSION_SECRET` | yes | Session cookie signing + token encryption key |
| `CRON_SECRET` | yes | Bearer auth for cron/queue endpoints |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | yes | OpenRouter (e.g. `meta-llama/llama-3.3-70b-instruct`) |
| `APP_URL` | optional | Public origin for canonical URLs, robots.txt and sitemap.xml (SEO); falls back to `VERCEL_URL`, then localhost |
| `RESEND_API_KEY` / `EMAIL_FROM` | optional | Email delivery; unset → dry-run mode |
| `BLOB_READ_WRITE_TOKEN` / `BLOB_STORE_ID` | optional | Vercel Blob for PDF storage (classic token, or platform-connected store id with OIDC auth) |
| `STRIPE_SECRET_KEY` | optional | Billing; unset → honest `NotConfigured` gating |
| `WEBHOOK_SECRET` | optional | Stripe webhook signature verification (5-min replay window) |
| `ALLOW_PAT_SIGNIN` | optional | PAT sign-in until GitHub OAuth App lands |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | optional | Future OAuth App flow (documented follow-up, unused) |

Full reference with behavior notes: [`.env.example`](.env.example).

## Documentation

| Doc | Contents |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | Stack, module map, RSC rules, pipeline, period/idempotency design |
| [`docs/checks.md`](docs/checks.md) | Every check: inputs, outputs, scoring, caps, LLM payload shape |
| [`docs/pdf.md`](docs/pdf.md) | PDF document design, one-source-of-truth loader, XSS rules, Blob storage |
| [`docs/security.md`](docs/security.md) | Threat model, auth, LLM hygiene, PII, 10 numbered IDOR scenarios, rate limits |
| [`docs/security-review.md`](docs/security-review.md) | Adversarial security review: per-scenario verdicts, fixes, attack tests |
| [`docs/perf-seo-review.md`](docs/perf-seo-review.md) | Performance budgets (measured) + SEO surfaces (robots/sitemap/meta/noindex) |
| [`docs/data-model.md`](docs/data-model.md) | Drizzle schema, indexes, uniqueness constraints |
| [`docs/api.md`](docs/api.md) | Pages, server actions, HTTP API, email sender contract |
| [`docs/release-plan.md`](docs/release-plan.md) | Six milestones v0.1.0 → v0.6.0 with acceptance criteria |

## Behind the code

This project is built AI-assisted, and the git history shows it: some commits were written by coding agents working from a task plan, and the issue tracker mixes agent-opened plan items with human review findings. What stays human: the direction, the tradeoffs, and the sign-off on what ships. Security incidents are documented in SECURITY.md rather than scrubbed.

## License

[MIT](LICENSE) © webdevshayan
