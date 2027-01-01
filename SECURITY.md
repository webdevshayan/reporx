# Security Policy

## Reporting a vulnerability

Report security issues privately: open a GitHub security advisory for
`webdevshayan/reporx` (Security tab → Report a vulnerability), or contact the
maintainer directly through their GitHub profile. Please do not open public
issues for security fixes — they are tracked with the `security` label and
referenced by scenario number only (docs/security.md §9).

You can expect an initial response within 7 days. Please include reproduction
steps and the affected scenario number from `docs/security.md` where possible.

## Supported versions

Only the latest release line (`v0.x`, `main`) receives security fixes.

## Security model summary

- **Secrets**: GitHub tokens encrypted at rest (AES-256-GCM, scrypt-derived
  from `SESSION_SECRET`); the cookie carries an opaque session id only; all
  upstream credentials live in `server/` modules marked `server-only`.
- **Auth**: session cookie (httpOnly, Secure, SameSite=Lax, 30-day expiry);
  PAT sign-in gated by `ALLOW_PAT_SIGNIN`; OAuth App is the migration path.
- **Cross-org isolation**: every org-scoped query filters on the session's
  account id; foreign/missing ids are indistinguishable 404s; PDFs behind
  128-bit tokens plus an org-scoped gate.
- **Machine endpoints**: `CRON_SECRET` bearer with timing-safe comparison;
  webhook signature verification with a 5-minute replay window.
- **LLM hygiene**: the model receives structured check metadata only — no
  code, no secrets, no author identities — enforced by type design and a CI
  canary test.
- **Secret scan redaction**: findings carry `{rule_id, path, count}` only;
  matched values never leave the engine (compile-time guard).

Full details: [`docs/security.md`](docs/security.md).
