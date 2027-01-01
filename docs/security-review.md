# RepoRx — Security Review (adversarial consolidation pass)

Status: **Completed** (2027-01-02). Scope: the full security attack list — IDOR, PDF
token security, PAT encryption, LLM hygiene, cron/queue auth, Stripe webhook,
headers/session. Verdicts per scenario, with the fixes applied this pass and the
tests that pin them. This document is a REVIEW RECORD; the normative spec remains
[`docs/security.md`](security.md).

Method: code read of every auth path + unit tests (`test/unit/security/*`,
`test/unit/db/schema-parity.test.ts`) + a production-mode local run
(`next start`, `NODE_ENV=production`, isolated `file:` DB, PAT sign-in on and off)
exercising the HTTP surface with curl.

## Verdict summary

| # | Scenario | Verdict | Notes |
|---|---|---|---|
| 1 | IDOR: reports/PDF/trend/server actions cross-org | **PASS** (tests added) | Route-level PDF IDOR now pinned end-to-end |
| 2 | PDF token security | **PASS** (test added) | 128-bit token, zero collisions over 1000 draws, pathname binding |
| 3 | PAT encryption + fail-safety | **FIXED** | Tampered session ciphertext no longer 500s — see FIX-3 |
| 4 | LLM hygiene (canary on a REAL captured payload) | **PASS** (test added) | Payload captured from a mocked pipeline run; zero leakage |
| 5 | Cron/queue auth + claim races + self-healing schema + plan gate | **PASS** (tests added, FIX-2) | 10-way drain race = 1 report; FK-safe repair verified with real data |
| 6 | Stripe webhook (unexercised in prod) | **PASS** (route tests added) | Fails closed; no payment-success path exists |
| 7 | Headers/session/flag gate | **PASS** (verified live) | CSP/XFO/nosniff/HSTS on all routes incl. 404s; flag gate verified |

## 1. IDOR (beyond the original 10 scenarios)

Verified by code read + tests:

- **Report detail / trend / PDF all funnel through `loadReportData`**, which joins
  reports → repos → orgs and compares `orgs.owner_account_id` to the session
  account id before returning anything. Foreign and missing both return
  `"not_found"` (no existence oracle). Pinned by `idor.test.ts` (scenarios 1/2/3/5)
  and now by a route-level test.
- **NEW: route-level `/reports/{id}/pdf` IDOR test** (`attack-matrix.test.ts`,
  "attack 1"): invokes the actual route handler with a cross-org session, a no
  session, an owner-with-stored-PDF session, and an owner-with-unstored-PDF
  session. Foreign → 404 with no `Location` header; owner → 302 to the exact Blob
  URL with `Cache-Control: no-store`; unstored → 404 (never generated on GET);
  missing and foreign responses are byte-identical.
- **Server actions** (`addRepo`, `removeRepo`, `runReportNow`): every one resolves
  membership from the SESSION (`orgs.owner_account_id = session.accountId`), never
  from the client-supplied org id. A forged foreign org id → `not_found`; a forged
  foreign repo id → `not_found`. Rate limits key on the org/account id, not the
  client input. Pinned by the ownership-predicate tests in `idor.test.ts`.
- **Session pinning**: there is no client-selectable org context anywhere — the
  dashboard loads ALL orgs owned by the session account, and every action re-derives
  the org from the repo row joined against the session account. Nothing to spoof.
- Report ids are `rpt_` + 16 hex (64 bits, `crypto.getRandomValues`, no modulo bias
  since 256 % 16 = 0). Not enumerable in practice; the PDF token (below) is 128-bit.

## 2. PDF token security

- `newPdfToken()` = `randomBytes(16).toString("hex")` — 128 bits.
- NEW test ("attack 2"): 1000 draws → all match `^[0-9a-f]{32}$`, zero collisions.
- **Token ↔ report binding**: `putReportPdf` uploads to
  `reports/{reportId}/{token}.pdf` (deterministic pathname, verified by a mocked
  `@vercel/blob` put). The route never accepts a token as input — the token only
  rides inside the URL it redirects to, and the redirect only happens after the
  org gate. Enumerating tokens via the route is impossible (no token parameter
  accepted; the route 404s before revealing anything for foreign viewers).
- Revocation: reports are retained after repo removal (history contract); there is
  no revoke feature in v0.x, so "revoked report → dead token" is not applicable.
  The Blob URL is public-after-token by design (docs/pdf.md §5) and is only ever
  disclosed to the owning org's session.
- Route sets `Cache-Control: no-store` on both the 404 and the 302 (no proxy
  caching of authorized redirects).

## 3. PAT encryption at rest — 1 fix applied

- AES-256-GCM, per-session salt, scrypt(N=2^14) key derivation. Ciphertext format
  `v1.<salt>.<iv>.<ct>.<tag>`. Envelope roundtrip + malformed rejection covered by
  tests; tampered ciphertext fails GCM auth (auth.test.ts).
- **FIX-3 (this pass)**: `getSessionById` called `decryptSecret` unguarded. A
  tampered/corrupt row (or a rotated `SESSION_SECRET` — which invalidates ALL
  sessions) made EVERY authenticated route throw → persistent 500s instead of a
  clean sign-out. Now: decrypt failure → structured ids-only log line
  (`session_token_decrypt_failed`) + `null` → the user is treated as signed out.
  Pinned by the "tampered ciphertext → null (no throw)" test and verified live:
  a tampered session cookie gets `307 → /signin` (not a 500).
- Pipeline path: `resolveJobGithubToken` (now exported as the documented seam)
  already caught decrypt failures and fell back to `GH_TOKEN`; pinned by the
  "undecryptable stored PAT → operator fallback" test, and the no-token-anywhere
  case fails with the stable `github_auth_missing` code (no token material in the
  persisted error state).
- PAT never appears in: logs (grep of the live server log), summaries, PDFs (PII
  sweep inflates PDF streams and asserts), error messages (crypto envelope errors
  are value-free), or cookies (the cookie carries the opaque 64-hex session id).

## 4. LLM hygiene — verified on a REAL captured payload

- NEW test ("attack 4") runs the FULL pipeline with a mocked GitHub tarball that
  contains (a) a unique source-code canary string, (b) a realistic committed
  credential, and an owner account with a public email — then CAPTURES the actual
  JSON body sent to the mocked LLM endpoint:
  - source canary: **absent**; any file content: absent;
  - author email/identity: **absent**;
  - committed secret VALUE: **absent**; the finding ships only
    `{rule_id (aws_access_key), path (index.ts), count}` + severity/code rows;
  - the payload is exactly the whitelisted Zod-validated projection
    (`engine_version`, `repo{name,is_private}`, `period`, `health_score`, `checks[]`
    with `metrics`/`issues`).
- The original canary fixtures (`llm-capture.json`, `payload.test.ts`,
  `hardening.test.ts` PII sweep incl. inflated-PDF sweep) all still pass.

## 5. Cron/queue auth, claim races, self-healing schema, plan gate

- **Bearer auth**: `verifyCronSecret` timing-safe compare with length-mismatch
  compare-then-reject (timing-flat). Missing `CRON_SECRET` → 401 (fails closed).
  Live-verified: no bearer → 401, wrong bearer → 401, correct bearer → 200.
  Failures are rate-limited per IP (`cronfail:20/15min`).
- **Replay**: the static bearer has no replay window by design (documented);
  the webhook path where replay matters is §6.
- **Claim races**: `claimNextJob`'s optimistic `UPDATE … WHERE status='pending'`
  is the claim guard — 10 concurrent claims → exactly 1 winner (existing test),
  and NEW: **10 concurrent full drains** → exactly 1 `done`, exactly 1 report row,
  exactly 1 done job. No double-charge is possible (billing is NotConfigured; the
  drain does not touch Stripe at all).
- **Self-healing ensureSchema — hardened (FIX-2)**:
  - the round-2 signature check (substring probes) could not detect extra columns
    and mis-detected via substrings; the check is now **exact parity** against
    `PRAGMA table_info`: column-set equality AND primary-key composition equality,
    both derived from the DDL itself;
  - **FK-safe rebuild**: repairing a referenced parent table used to risk
    `DROP TABLE` failures under `foreign_keys=ON` (file: mode); FK enforcement is
    now suspended around the swap per the official SQLite recipe and restored
    after (best-effort on remote transports);
  - **index restoration**: a repaired table's indexes were dropped with it and not
    re-created until the next process boot (ensureSchema is memoized) — now the
    index statements re-run immediately after each rebuild;
  - data preservation verified three ways: crafted composite-PK `rate_limits` with
    rows; foreign-shaped `orgs` with child `repos` rows; and a **live copy of the
    shared sandbox DB** (orgs drift injected: extra `legacy` column, missing
    `plan`/`stripe_id` → repair fired, all org/repo/report rows preserved 1→1,
    foreign non-app tables like `reviews` untouched).
- **Plan gate bypass**: a forged over-plan org (free plan, 2 repos, queued job) →
  job marked `dead` with `plan_gate_over_limit`, **zero GitHub calls** (mocked
  fetch that throws proves it), no report row. Pinned by test ("attack 5").

## 6. Stripe webhook (unexercised in production — verified locally)

- NEW route-level tests ("attack 6") against the real handler:
  - unsigned → 400 `invalid_signature`;
  - forged with an attacker secret → 400 `invalid_signature`;
  - expired (>5 min replay window, both directions) → 400 `invalid_signature`;
  - tampered body → 400 `invalid_signature`;
  - secret unset → 400 `webhooks_not_configured` (fails closed BEFORE parsing);
  - validly signed with billing unconfigured → 400 `webhooks_not_configured`,
    and the subscriptions table is byte-identical before/after (zero state change).
- **No payment-success path exists**: `NotConfiguredStripeAdapter` throws
  `BillingNotConfigured` for checkout/portal; nothing in the codebase writes a
  plan upgrade except the seed in `createOrg` (free/none).

## 7. Headers / session / flag gate — verified live

- Security headers on ALL routes (incl. 404s and API routes), live-checked:
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`,
  `Permissions-Policy: camera=(), microphone=(), geolocation=()`,
  `Strict-Transport-Security: max-age=63072000; includeSubDomains`, and the CSP
  (`default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`,
  `form-action 'self'`, `base-uri 'self'`; `'unsafe-inline'` for scripts/styles is
  the documented Next-hydration allowance).
- Session: 32-byte hex opaque id; httpOnly + SameSite=Lax + Secure-in-production +
  path=/; 30-day expiry enforced server-side (expired → null → signed out).
  Live: garbage session id → `307 → /signin`.
- `ALLOW_PAT_SIGNIN=0` (explicit override verified live): `/signin` renders the
  disabled gate instead of the form; the action itself returns
  `auth: "Token sign-in is disabled"` regardless of UI (defense in depth — the
  flag is re-checked inside `signIn`).

## Fixes applied this pass

| Fix | Commit subject | Tests |
|---|---|---|
| FIX-1 | drizzle migration parity (`reports.pdf_status`, `repos.is_private` missing from `0000_init.sql`); parity test now actually parses both DDL sources (backticked identifiers defeated the old regex — it was vacuously green) | `schema-parity.test.ts` (BOTH-sources-parsed guard, per-table column parity, index parity) |
| FIX-2 | ensureSchema: exact column+PK parity, FK-safe rebuild, index restoration after repair | `schema-parity.test.ts` (FK-safe parent rebuild with child rows; foreign tables untouched) |
| FIX-3 | session decrypt failure → clean sign-out instead of persistent 500 | `attack-matrix.test.ts` attack 3 |
| — | `resolveJobGithubToken` exported as the documented test seam | `attack-matrix.test.ts` attack 3 |

No security issue was left unfixed; no issue numbers needed beyond the commits.
