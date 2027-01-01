# RepoRx — Security Specification

Status: Specification (v1, 2027-01-01). Threat model, auth design, LLM payload hygiene, PII rules, cross-org (IDOR) scenarios with mitigations, rate limits, and redaction rules. Each numbered scenario maps to a named test in `test/unit/security/`; the adversarial consolidation verdicts live in [`docs/security-review.md`](security-review.md).

## 1. Assets and trust boundaries

**Assets:** GitHub tokens (operator PAT + per-user PATs), report data (scores, summaries, secret-scan finding locations), PDFs, session cookies, `CRON_SECRET`, webhook secret, LLM key.

**Boundaries:**

```
Browser ──(session cookie, Server Actions)──► Vercel (Next.js RSC/Route Handlers)
                                                ├─► Turso (DB, TLS, token auth)
                                                ├─► GitHub REST (Bearer token, server-side only)
                                                ├─► OpenRouter (LLM API key)
                                                ├─► Vercel Blob (token capability URLs)
                                                └─► Resend (optional; DryRun when unset)
GH Actions heartbeat ──(Bearer CRON_SECRET)──► /api/queue/drain
Vercel cron           ──(Bearer CRON_SECRET)──► /api/cron/weekly
```

- The browser never talks to GitHub/OpenRouter/Turso/Resend/Blob directly. All upstream calls happen in `server/` modules.
- Membership model v0.x: **owner-only**. `orgs.owner_account_id` equals the session's GitHub account id; there are no co-members yet. Every org-scoped query filters on this.

## 2. Secrets handling

1. Secrets are provisioned out-of-band (deployment platform env, or the operator secrets directory). They are **never** committed, echoed, logged, or rendered. `.env.example` carries placeholders only.
2. `server/` modules carry the `server-only` package marker: an accidental import from client code fails the build.
3. CI grep gate (fails the build): no reference to `GH_TOKEN|SESSION_SECRET|CRON_SECRET|LLM_API_KEY|RESEND_API_KEY|DATABASE_AUTH_TOKEN` inside `src/components/`, `src/app/**/page.tsx` client files, or any `'use client'` module.
4. Logging rule: logs carry entity ids and status enums only — never tokens, never check payloads, never LLM payloads. The secret-scan accumulator structurally cannot hold matched values (checks.md §9).

## 3. Auth design

### 3.1 Sessions

- `POST /signin` (server action) with a GitHub PAT: server calls `GET https://api.github.com/user` with that token; on success creates a `sessions` row: `{id (32-byte random), account_id, login, gh_token_encrypted, expires_at = now + 30d}` and sets an httpOnly, Secure, SameSite=Lax cookie `repo_rx_session=<session id>` (opaque id only — the token never touches the cookie).
- `gh_token_encrypted`: AES-256-GCM, key derived from `SESSION_SECRET` via scrypt with a per-session salt; decrypted only inside `server/github` when making user-scoped API calls.
- Server-side GitHub calls use **the session user's token** for user-scoped operations (repo listing, tree/tarball access). The operator `GH_TOKEN` is used only where the user token is unavailable (cron-driven checks of repos already registered).
- Sign-in failures return a generic message; attempts are rate-limited (§7).
- PAT sign-in is gated by `ALLOW_PAT_SIGNIN` (enabled for this deployment; the OAuth App migration below is the follow-up that retires it).

### 3.2 GitHub OAuth follow-up

When a GitHub OAuth App is created (`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`), `/signin` switches to the code flow; sessions table shape is unchanged (token column stores the OAuth access token). The adapter selection is in `server/auth/providers.ts` — documented follow-up, not simulated this session.

### 3.3 Cron and webhook auth

- `/api/cron/weekly` and `/api/queue/drain`: `Authorization: Bearer ${CRON_SECRET}`, compared with `crypto.timingSafeEqual` over fixed-length hashes (never raw string compare). 401 + generic body on mismatch; no rate-limit bypass by claiming cron identity.
- Any future webhook endpoint (`/api/webhooks/stripe`) requires HMAC signature verification with `WEBHOOK_SECRET` before parsing semantics; unsigned/invalid → 400 without processing. Forgery is scenario 6 below.

## 4. LLM payload hygiene (structured metadata ONLY)

The LLM never sees code. The payload is the pure projection defined in checks.md §13, built by `buildLlmPayload(checks)` — a whitelisted mapping with no pass-through of arbitrary fields.

**Verified test** (`llm-payload-shape.test.ts`):
1. Fixture run where every scanned file contains planted canary strings (`CANARY-CODE-7f3a` in file bodies, a canary "secret-looking" string matched by the secret scanner, canary author name/email in a synthetic commit).
2. Assert: serialized payload contains **zero** canary occurrences; payload keys match the schema exactly (Zod strict); payload ≤ 16 KB; every `issues[].code` ∈ registry (checks.md §12); no field of type file-content exists (schema has no such field by construction).
3. The test runs in CI on every PR; the schema test and this test must both pass for the check-engine milestone.

**Prompt-injection posture:** payload fields that originate from repo content are limited to version strings, paths, rule ids, and counts. The system prompt instructs the model to treat payload as data, not instructions; LLM output is Zod-validated, length-capped, and only rendered through the safe markdown path (pdf.md §4) — never as HTML, never as link sources.

## 5. PII hygiene

- Author emails and author names are **excluded** from: check outputs, the LLM payload, reports (`checks_json`/`summary_md`/`top_*`), PDFs, and emails.
- Commit-activity metrics may include **public login names only**, and only when `repo.is_private = false`; the v0.x `commit_freshness` check includes no identities at all (checks.md §8).
- Email addresses stored in the system: the owner account's GitHub public email if available (used as the report recipient) and session metadata; never rendered into report content.
- PDFs contain no request/actor metadata beyond the org name and repo identity.

## 6. Cross-org (IDOR) threat model — numbered scenarios

All ids are unguessable-or-authorized; default responses are `404` (not `403`) so existence is never disclosed. Tests live in `src/__tests__/security/idor.test.ts`.

1. **Report detail across orgs** — Org A requests `/dashboard/reports/{id}` of Org B's report (numeric-ish id guessing).
   *Mitigation:* loader joins `reports → repos → orgs` and filters `orgs.owner_account_id = session.account_id`; miss → 404. *Test:* seeded two-org fixture, cross-org fetch → 404.
2. **Repo add to a foreign org** — `addRepo({orgId: B, ...})` called by A's session (forged client input).
   *Mitigation:* server action derives the org from the session and ignores client-supplied org ids entirely; inputs carry no `orgId` at all — the action resolves the session's org. *Test:* forged-payload action call → operates on (or fails against) the caller's org only.
3. **PDF route across orgs** — `GET /reports/{id}/pdf` for B's report by A.
   *Mitigation:* route performs the same membership check before redirecting to Blob; miss → 404. *Test:* cross-org PDF request → 404, no redirect emitted.
4. **pdf_url enumeration** — Blob URLs are public-with-token; attacker tries to enumerate B's PDFs.
   *Mitigation:* pathname token is 128-bit crypto-random per report (`pdf_token`), never sequential, never derivable from report id; `pdf_url` rendered only in member views and never in logs/emails-to-non-members. *Test:* token length/entropy + "no pdf_url in non-member render" assertion.
5. **Trend/summary data via report id** — chart data endpoint or RSC payload for B's reports guessed by id.
   *Mitigation:* trend queries scope `repo → org → owner`; RSC props never include other orgs' rows. *Test:* trend series for a foreign repo returns empty/404.
6. **Webhook forgery** — attacker POSTs fake billing/ingest events to a future webhook route.
   *Mitigation:* HMAC signature verification with `WEBHOOK_SECRET` before any state change; unsigned → 400; replay window enforced (timestamp tolerance 5 min). *Test:* forged signature → 400 and zero state change.
7. **Cron auth bypass** — unauthenticated caller triggers drain/weekly (or hammers them to starve the queue).
   *Mitigation:* Bearer `CRON_SECRET`, timing-safe compare; failures rate-limited per IP; drain accepts ≤1 job/invocation so abuse cannot widen blast radius. *Test:* wrong/missing secret → 401; timing-safe compare unit test.
8. **Plan gating bypass** — A on Free fakes `plan: 'org'` in action input, or client-side gating is trusted.
   *Mitigation:* plan is read from `subscriptions` server-side in `addRepo` **and** re-checked in the job runner before running queued work; action inputs have no plan field. *Test:* free-org 2nd repo → action error; forged job row → runner skips with note.
9. **Rate-limit bypass via queue flood** — repeated `runReportNow` enqueues hundreds of manual jobs.
   *Mitigation:* per-org rate limit on `runReportNow` (§7) + single active manual job per (repo, period, kind) via the UNIQUE constraint. *Test:* 6th action in an hour → 429-equivalent action error.
10. **Session/cookie attacks** — cookie theft via XSS or CSRF on actions.
    *Mitigation:* no client-rendered raw HTML anywhere (pdf.md §4 applies repo-wide); cookie is httpOnly+Secure+SameSite=Lax; Server Actions are POST-only with Next.js origin checks; sessions expire in 30d and are single-cookie (id only, no embedded token). *Test:* header assertions in auth test suite.

## 7. Rate limits (per org / per subject)

Table `rate_limits(key TEXT PK, window_start INTEGER, count INTEGER)`; helper `rateLimit(key, limit, windowMs)` — atomic upsert + compare-and-set (SQLite-compatible, works on Turso).

| Key pattern | Limit | Window |
|---|---|---|
| `signin:{ip}` | 5 | 15 min |
| `createOrg:{account}` | 3 | 24 h |
| `addRepo:{org}` | 10 | 1 h |
| `removeRepo:{org}` | 30 | 1 h |
| `runReportNow:{org}` | 5 | 1 h |
| `cronfail:{ip}` | 20 | 15 min |

Over-limit → action error with a human-readable message (not a raw 429 to the UI). Limits are enforced in the action layer; the job runner enforces plan gates independently.

## 8. Secret-scan output redaction (restated — report contract)

Reports (dashboard, PDF, email) show for secret findings: **count + rule id + repo-relative path**, capped at 10 rows, exact total in the headline metric. They never show: matched values, line content, line numbers, entropy values of matches, or any snippet. The engine's accumulator type makes violations a compile-time error (checks.md §9). This rule applies to the LLM payload too — the model cannot leak what it never received.

## 9. Vulnerability disclosure

SECURITY.md (follow-up issue) with a private contact; no security-fix details in public issues — tracked with the `security` label and referenced by scenario number only.
