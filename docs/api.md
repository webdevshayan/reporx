# RepoRx — Pages, Actions, and API Specification

Status: Specification (v1, 2027-01-01). Page map, server-action contracts, HTTP API contracts, and the email sender abstraction.

## 1. Auth model

- **Pages/Server Actions:** session cookie `repo_rx_session` (opaque session id; security.md §3.1). Unauthenticated visitors to `/dashboard/**` redirect to `/signin`.
- **Machine endpoints:** `Authorization: Bearer ${CRON_SECRET}` (timing-safe compare) for `/api/cron/weekly` and `/api/queue/drain`.
- **Public:** `GET /`, `/pricing`, `GET /api/health`.

## 2. Pages

| Route | Rendering | Purpose | Data dependencies |
|---|---|---|---|
| `/` | static | Pitch + CTA to sign in | — |
| `/pricing` | static | Plan tiers (Free: 1 repo / Org: $29/mo, 25 repos). Upgrade buttons render the honest "Stripe not configured in this deployment" notice via the `NotConfigured` adapter | `server/stripe` availability |
| `/signin` | dynamic | PAT sign-in form (OAuth path is the documented follow-up) | rate limit `signin:{ip}` |
| `/dashboard` | dynamic (RSC) | Org card(s) + repo list (add/remove) + latest report per repo + report history list | `lib/report-data` loaders |
| `/dashboard/reports/{id}` | dynamic | Full report view: score, checks table (9 rows), summary (safe markdown), top issues/wins, **trend chart** (last 8 weekly scores), PDF link | report loader (org-scoped; 404 on foreign ids) |
| `/dashboard/billing` | dynamic | Plan status (plan, status, period_end), usage (repos used/limit), Stripe `NotConfigured` notice, upgrade button disabled state | subscriptions row |
| `/reports/{id}/pdf` | route handler | Org-scoped PDF delivery → 302 to Blob (pdf.md §7) | report row + membership check |

Dashboard mutations live as Server Actions invoked from client-island forms/buttons; every action follows the five-step contract in architecture.md §3 (validate → session → membership-from-session → gate → revalidate).

## 3. Server actions (`src/server/actions/`)

All inputs are Zod-validated; all errors are typed action errors rendered as friendly UI messages (never raw infra errors).

### `createOrg({ name })`
- Validates: `name` 1–64 chars.
- Rate limit: `createOrg:{account}` 3/24h.
- Effect: insert `orgs` row (`owner_account_id` = session account) + seed `subscriptions` row `(free, none, none)`. revalidate `/dashboard`.

### `addRepo({ ghOwner, ghName })`
- Validates: `ghOwner`/`ghName` GitHub-slug-shaped.
- Org resolved from session (never from input — security.md §6.2).
- Checks: repo exists and is accessible **with the session user's token**; `UNIQUE(org_id, gh_owner, gh_name)` conflict → friendly duplicate error.
- Plan gate (server-side): Free plan caps **1 repo per org**; Org plan caps 25. Over-limit → plan-gate error.
- Rate limit: `addRepo:{org}` 10/h.
- Effect: insert `repos` (default_branch resolved via GitHub API), revalidate `/dashboard`.

### `removeRepo({ repoId })`
- Validates repo belongs to the session's org (loader join; miss → 404-equivalent error).
- Effect: set `removed_at` (soft removal; report history retained, cron skips removed repos), revalidate `/dashboard`. Blob cleanup is a follow-up.

### `runReportNow({ repoId })`
- Validates repo belongs to the session's org; plan gate re-checked; rate limit `runReportNow:{org}` 5/h (security.md §6.9).
- Effect: enqueue `report_jobs(repoId, current_in_progress_period_start, kind='manual')` via `ON CONFLICT DO NOTHING` (architecture.md §5.3); UI reflects "queued"; revalidate.

## 4. HTTP API

Common envelope: JSON, `Content-Type: application/json`. Machine endpoints return `401 {"error":"unauthorized"}` on auth failure (generic body).

### `GET /api/health`
Auth: none. Response `200`:
```json
{ "ok": true, "db": "up", "version": "0.1.0", "time": "2027-01-01T06:00:00Z" }
```
DB ping is a `SELECT 1` with 3 s timeout; `db: "down"` still returns `200` with `ok:false` (liveness ≠ readiness; monitors can key off either). No secrets or env echoes.

### `POST /api/cron/weekly`
Auth: `Bearer CRON_SECRET`. Body: none.
Behavior: the pulse of architecture.md §5.2 — compute completed period, enqueue missing weekly reports (idempotent).
Response `200`:
```json
{ "period_start": "2026-12-21",
  "enqueued": 12, "skipped_existing_report": 34, "skipped_existing_job": 2, "dead_blocked": 0 }
```
Safe to call any number of times (idempotent enqueue). `VERCEL.json` cron hits this daily at 06:00 UTC.

### `POST /api/queue/drain`
Auth: `Bearer CRON_SECRET`. Body: none (optional `{"max":1}` capped at 1).
Behavior: claim one due job (`status='pending' AND run_at<=now`, optimistic claim; stale `running` with `locked_at` older than 10 min re-claimable), run the pipeline with stage checkpointing and the 45 s budget (architecture.md §4.2, §7).
Response `200`:
```json
{ "claimed": 1, "job_id": "job_ab12…", "status": "done", "stage": "email",
  "report_id": "rpt_cd34…", "duration_ms": 38211 }
```
or `{ "claimed": 0 }` when idle; failed job → `{ "claimed": 1, "status": "failed", "attempts": 2, "next_run_at": … }`. GitHub Actions heartbeat (30 min) calls this.

## 5. Email sender abstraction

```ts
// server/email/contract.ts
export interface SendReportEmailInput {
  to: string;                    // owner account's report-recipient address
  repoName: string;              // "owner/name"
  periodLabel: string;           // "2026-12-21 → 2026-12-27"
  healthScore: number;
  topIssues: Array<{ title: string }>;      // titles only — no findings detail in email body
  pdfAttachment: { name: string; base64: string } | null;   // null when pdf absent
  reportUrl: string;             // dashboard deep link
}
export interface EmailSender {
  readonly name: "resend" | "dry-run";
  send(input: SendReportEmailInput): Promise<
    { status: "sent"; providerRef: string } |
    { status: "dry-run"; log: string } |
    { status: "failed"; error: string }>;
}
export function getEmailSender(): EmailSender;   // chosen by RESEND_API_KEY presence
```

Selection logic (exactly):

```ts
export function getEmailSender(): EmailSender {
  return process.env.RESEND_API_KEY ? new ResendSender() : new DryRunSender();
}
```

- **ResendSender** — sends via Resend REST (`POST /emails` with attachment), `from` = `EMAIL_FROM`. Sets `email_status='sent'` (+ provider ref) or `'failed'`.
- **DryRunSender** — **no network**. Writes one structured log line (`{"event":"email_dry_run","to_domain_only":…,"report_id":…}`, with no full address) and the pipeline records `email_status='dry-run'`. The pipeline is complete and testable end-to-end without email credentials; the dashboard shows the honest "dry-run" state.
- Both senders receive the **same input contract** and are covered by the same unit tests (input validation, no PII beyond the recipient, attachment correctness).

## 6. `vercel.json` (cron config)

```json
{ "crons": [{ "path": "/api/cron/weekly", "schedule": "0 6 * * *" }] }
```

Single daily cron (Hobby cap). All other scheduling is pulse logic in-app; the Actions heartbeat provides drain frequency.

## 7. Error handling conventions

- Route handlers: `401` unauthorized (generic), `404` not-found-or-not-yours (no existence oracle), `402/422`-range replaced by `200` with `ok:false` + reason for machine endpoints (cron callers need solid parseable results), `500` with generic body (details in logs only, ids-only).
- Actions: typed `ActionError { code: "validate" | "auth" | "plan_gate" | "rate_limited" | "conflict" | "not_found" | "internal", message: string (human, safe) }`.
