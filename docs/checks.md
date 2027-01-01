# RepoRx — Check Engine Specification

Status: Specification (v1, 2027-01-01). Every check's inputs, algorithm, outputs, severity mapping, caps, and the exact JSON shapes are defined here. The engine implementation must match this document; golden fixture tests assert the shapes.

## 1. Run context

One check run is scoped to `(repo, branch, period)` and is given a **run context**:

```ts
interface CheckContext {
  repo: { ghOwner: string; ghName: string; defaultBranch: string; isPrivate: boolean };
  github: GitHubClient;          // server-side token; see security.md §3
  trees: TreeEntry[];            // GET /repos/{o}/{r}/git/trees/{branch}?recursive=1
  tarball: TarballReader | null; // lazily opened archive; null if caps rejected
  files: FileFetcher;            // raw file fetch by path (contents API, ≤1 MB/file)
  now: number;                   // epoch ms; injected so tests are deterministic
}
```

### 1.1 Caps (hard limits, enforced before any check sees data)

| Cap | Value | Behavior on breach |
|---|---|---|
| Tarball download size | ≤ 50 MB | refuse tarball checks; record `tarball_status='too_large'`; trees/commit checks still run |
| Decompressed bytes (tar entries) | ≤ 200 MB cumulative | stop extracting; `tarball_status='truncated'`; checks run on extracted prefix |
| File count in tar | ≤ 20,000 entries | stop; `tarball_status='truncated'` |
| Per-file text scan size | ≤ 1 MB | skip file for text scans (counted in `metrics.files_skipped`) |
| Files fetched via API | ≤ 50 per run | beyond that, checks relying on fetch degrade with a note |
| Check wall budget | 20 s per run | on breach, remaining checks → `status='error'`, note `budget_exceeded` |
| LLM payload size | ≤ 16 KB serialized | builder trims issue rows lowest-severity-first until under cap |

`node_modules`, `dist`, `build`, `vendor`, `.git`, lockfile-derived caches, `*.min.*`, and binary extensions are excluded from text scans.

### 1.2 Severity model and health score

| Severity | Deduction per issue |
|---|---|
| critical | 25 |
| high | 10 |
| medium | 5 |
| low | 2 |

Per-check **deduction cap** (a check cannot sink the score alone):

| Check | Cap |
|---|---|
| dependency_audit | 40 |
| secret_scan | 40 |
| outdated_deps | 25 |
| todo_fixme | 10 |
| test_signals | 15 |
| license_validity | 15 |
| commit_freshness | 10 |
| large_files | 10 |
| dependency_count | 5 |

`health_score = max(0, 100 − Σ_check min(check_cap, Σ_issue severity_weight))`.

Every check result carries `status ∈ pass|warn|fail|error|skipped`:
- `error` = infrastructure failure (API down, budget), **not the repo's fault**, excluded from scoring.
- `skipped` = not applicable (e.g., no JS ecosystem for dependency checks), excluded from scoring.
- `warn` / `fail` map to issues present; both score.

## 2. Universal check-result shape

```jsonc
{
  "check_id": "dependency_audit",        // stable identifier, see §12
  "status": "warn",                      // pass | warn | fail | error | skipped
  "score": 65,                           // 100 - min(cap, sum of deductions) for this check
  "metrics": { },                        // check-specific, numbers/strings/enums only
  "issues": [                            // ordered critical → low; capped per check
    {
      "severity": "high",
      "code": "ADVISORY",                // stable issue code, §12
      "subject": "lodash@4.17.20",       // identifiers only: pkg@version, rule id @ path, etc.
      "message": "Known advisory affects installed version. Fixed in 4.17.21."
    }
  ],
  "notes": ["npm registry unreachable; aged from lockfile resolution dates"], // degradation notes
  "duration_ms": 812
}
```

Hard invariants (asserted by a schema test in CI):
- `metrics` values are numbers, booleans, or short enum strings — never file contents.
- `issues[].subject`/`message` are built from whitelisted fields (versions, paths, rule ids, counts) — never file line content.
- Every issue `code` appears in the registry table §12. Unknown codes fail the schema test.

## 3. Check: `dependency_audit`

**Purpose:** known-vulnerability signal for the resolved dependency tree.

**Inputs:** `package.json` (deps + devDeps), lockfile (`package-lock.json` v2/v3, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml` — installed-version extraction per format), bundled advisory list `src/server/checks/data/advisories.json`, optional `npm audit`.

**Algorithm:**
1. Extract `{name → installedVersion}` from the lockfile (all dependency kinds).
2. Match against the **bundled advisory list** — curated entries of well-known GHSA advisories:
   `{ pkg, ghsa, severity: critical|high|moderate|low, vulnerable: "<1.2.3", title, fix_in }`. Semver-range match on installed version.
3. Optional live pass: `npm audit --package-lock-only --json --offline=false` executed in a scratch dir against the fetched lockfile, 10 s timeout. If it fails or the registry is unreachable → **fall back to bundled list only**, add note `audit_degraded:bundled_only`. The bundled list is the offline floor; the live pass refines it.
4. Non-npm ecosystems: if `composer.lock` or `Cargo.lock` is present, emit an `info`-level issue `ECOSYSTEM_DETECTED` ("Composer/Cargo project detected — deep audit is a follow-up") and set the corresponding metric. Presence checks only in v0.x.

**Metrics:** `{ ecosystem: "npm"|"composer"|"cargo"|"none", advisories: {critical, high, moderate, low}, fix_available: number, source: "live"|"bundled" }`

**Issues:** one per matched advisory (cap 25 rows; remainder aggregated into one `ADVISORY_MORE` issue with a count). `subject = "pkg@installedVersion"`, `message` includes fix hint only (`fix_in`), never advisory text bodies.

## 4. Check: `outdated_deps`

**Purpose:** how far the lockfile resolution lags published releases.

**Inputs:** package.json ranges, lockfile resolutions (from §3), npm registry metadata (`https://registry.npmjs.org/{pkg}` — `dist-tags.latest`, `time` map). Registry responses are cached per-run; failure degrades gracefully.

**Algorithm:**
1. For each direct dependency (runtime deps first): `installed` from lockfile, `latest` from registry.
2. Classify gap: `major | minor | patch | none` (semver compare).
3. **Registry-unreachable degradation:** fall back to *lockfile resolution age* — `now − time[installed]` (the `time` map bundled in the lockfile for npm; for yarn/pnpm, fall back to advisory list only and note it). Gap classes become: `resolved_age > 730d` → `major`-equivalent, `> 365d` → `minor`, else none.
4. Severity mapping: ≥3 major-behind → high issue `DEPS_MAJORS_AHEAD` (aggregated, subject = top 5 package names); 1–2 majors → medium; ≥6 minors → medium; patch-only → low; resolved-age degradation > 730d → medium `DEPS_STALE_LOCK`.

**Metrics:** `{ total_direct, outdated_major, outdated_minor, outdated_patch, oldest_resolved_age_days }`

**Caps:** max 25 issue rows; registry calls capped at 120 packages/run (rest noted, not scored).

## 5. Check: `todo_fixme`

**Purpose:** unfinished-work density.

**Inputs:** tarball text files (extensions: `ts,tsx,js,jsx,mjs,cjs,py,rb,go,rs,java,kt,swift,c,h,cpp,hpp,cs,php,vue,svelte,sql,md,yaml,yml,toml`).

**Algorithm:** regex `\b(TODO|FIXME|HACK|XXX)\b` per line, per file, within caps (§1.1). Comments and strings are not distinguished (density signal only).

**Metrics:** `{ total, by_marker: {TODO, FIXME, HACK, XXX}, files_with_hits }`

**Issues:** density thresholds — `total > 50` → low `TODO_DENSITY`; `> 200` → medium. Aggregated only: **no file paths, no matched lines** in output (keeps payload code-free and small).

## 6. Check: `test_signals`

**Purpose:** does the repo have tests and a runner at all (presence signal, not coverage numbers).

**Inputs:** trees + fetched config files.

**Algorithm:**
1. Test files: paths matching `(^|/)(test|tests|__tests__)/` or `*.test.* | *.spec.*` (in-tree, not vendor).
2. Runner configs (fetch ≤5 files): `jest.config.*`, `vitest.config.*`, `playwright.config.*`, `pytest.ini`, `pyproject.toml` (`[tool.pytest]`), `phpunit.xml*`, `go.mod` (+ `*_test.go` count from trees), `Cargo.toml` (`[dev-dependencies]`).
3. Coverage config: `nyc`/`istanbul`/`vitest --coverage` flags in devDeps, `.codecov.yml`, `coverage` scripts.

**Scoring:** no test files at all → fail, one high issue `NO_TESTS`. Tests but no runner config → warn, medium `NO_RUNNER_CONFIG`. Tests + runner → pass. Coverage configured → note (not scored).

**Metrics:** `{ test_files: number, runners: string[], coverage_configured: boolean }`

## 7. Check: `license_validity`

**Purpose:** an OSS-valid license exists and is recognizable.

**Inputs:** trees entries matching `^LICENSE|LICENSE\.|COPYING|COPYING\.|LICENCE` (≤2 fetched), plus `package.json.license` field if present.

**Algorithm:**
1. `SPDX-License-Identifier:` line in the file → exact match against the bundled SPDX allowlist (`MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, GPL-2.0-only, GPL-3.0-only, LGPL-2.1-only, LGPL-3.0-only, MPL-2.0, AGPL-3.0-only, Unlicense, CC0-1.0`).
2. No SPDX line → signature-phrase heuristic (bundled list of `Permission is hereby granted, free of charge` / `Apache License` / etc.) → `detected_via: "heuristic"`.
3. No license file and no `package.json.license` → high issue `LICENSE_MISSING`.
4. File present but unrecognized → medium issue `LICENSE_UNRECOGNIZED` (subject = file name only).

**Metrics:** `{ file: string | null, spdx: string | null, detected_via: "spdx"|"heuristic"|"field"|"none" }`

## 8. Check: `commit_freshness`

**Purpose:** is the project alive.

**Inputs:** `GET /repos/{owner}/{repo}/commits?sha={branch}&per_page=1` → latest commit `committer.date` (fallback `author.date`).

**Algorithm:** `days_since_last = floor((now − date) / 86400000)`. Severity: `> 180d` → high `REPO_DORMANT`; `> 90d` → medium; `> 30d` → low; else pass.

**Metrics:** `{ last_commit_days: number }`

**PII rule:** only the day-count crosses the boundary. Author names, emails, login strings are **not** included for this check (counts-by-login exists only as a future commit-activity metric for **public** repos — security.md §5).

## 9. Check: `secret_scan`

**Purpose:** detect committed credentials. **Findings are never included raw — ever.**

**Inputs:** tarball text files (§1.1 extensions **plus** `.env*`, `.pem`, `.p12`, `id_rsa*`, `*.key`), bundled rules `src/server/checks/data/secret-rules.json` (gitleaks-style, ~25 rules):

| Rule id (examples) | Pattern class |
|---|---|
| `aws_access_key` | `AKIA[0-9A-Z]{16}` |
| `stripe_live_key` | `(sk|rk)_live_[0-9a-zA-Z]{16,}` |
| `github_token` | `gh[pousr]_[0-9A-Za-z]{36}` |
| `openai_key` | `sk-[A-Za-z0-9_-]{40,}` |
| `slack_token` | `xox[baprs]-` |
| `gcp_service_account` | `"type": "service_account"` in `.json` |
| `private_key_block` | `-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----` |
| `jwt` | `eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.` |
| `sendgrid`/`twilio`/`mailgun`/`square`/`generic_secret_assign` | vendor prefixes / high-entropy assignment (`entropy ≥ 3.5` Shannon on the value, length ≥ 20) |

Placeholder allowlist (never reported): `YOUR_API_KEY`, `xxxx`, `example`, `changeme`, `<token>`, `xxx…`, values inside `docs/`/`*.md` matched against known sample fixtures.

**Algorithm:** per (rule, file) accumulate match count. No line numbers, no snippets, no values are retained by the engine — the accumulator stores `{rule_id, path, count}` only.

**Redaction rules (hard):**
1. Output contains `{rule_id, path, count}` per finding group. Never the matched value, never line content, never line numbers.
2. Cap 10 rows in the report payload; the total count in `metrics.findings` is always exact.
3. `subject = "<rule_id> @ <path>"` — path is repo-relative; the path itself is never truncated into ambiguity beyond being a path (a path is not a secret).
4. If the engine itself is extended in future to add context, the accumulator type (`SecretFinding`) must not gain a value/snippet field — enforced by a type-level test.

**Scoring:** each finding group = critical (deduction 25 each, capped at check cap 40). `status='fail'` iff `findings > 0`.

**Metrics:** `{ findings: number, by_rule: Record<rule_id, count>, files_scanned: number }`

## 10. Check: `large_files`

**Purpose:** repo-weight hygiene.

**Inputs:** trees (`type=blob`, `size`).

**Algorithm:** size > 500 KB → row `{path, size_bytes}`. Severity per file: `> 10 MB` → high, `> 2 MB` → medium, `> 500 KB` → low. Cap 10 rows, remainder aggregated.

**Metrics:** `{ count: number, largest_bytes: number }`

## 11. Check: `dependency_count`

**Purpose:** tree size visibility.

**Inputs:** package.json (direct deps + devDeps), lockfile package count.

**Algorithm:** `direct = deps count`, `dev_direct = devDeps count`, `transitive = lockfile package entries`. Threshold: `transitive > 800` → low issue `HEAVY_TREE`.

**Metrics:** `{ direct, dev_direct, transitive, lockfile_type: "package-lock"|"yarn"|"pnpm"|"none" }`

## 12. Registry table (check ids ↔ issue codes)

| check_id | issue codes |
|---|---|
| `dependency_audit` | `ADVISORY`, `ADVISORY_MORE`, `ECOSYSTEM_DETECTED` |
| `outdated_deps` | `DEPS_MAJORS_AHEAD`, `DEPS_MINORS_AHEAD`, `DEPS_PATCH_LAG`, `DEPS_STALE_LOCK` |
| `todo_fixme` | `TODO_DENSITY` |
| `test_signals` | `NO_TESTS`, `NO_RUNNER_CONFIG` |
| `license_validity` | `LICENSE_MISSING`, `LICENSE_UNRECOGNIZED` |
| `commit_freshness` | `REPO_DORMANT`, `COMMIT_LAG` |
| `secret_scan` | `SECRET_FOUND`, `SECRET_FOUND_MORE` |
| `large_files` | `LARGE_FILE` |
| `dependency_count` | `HEAVY_TREE` |

## 13. LLM payload shape (structured results ONLY)

The payload handed to the LLM is a pure-function projection `buildLlmPayload(checks)` — the **only** fields that exist:

```jsonc
{
  "engine_version": "1",
  "repo": { "name": "owner/name", "is_private": true },   // name + visibility only
  "period": { "start": "2026-12-21", "end": "2026-12-27" },
  "health_score": 78,
  "checks": [
    {
      "check_id": "dependency_audit",
      "status": "warn",
      "score": 65,
      "metrics": { "advisories": { "critical": 1, "high": 2, "moderate": 0, "low": 0 }, "fix_available": 2 },
      "issues": [ { "severity": "critical", "code": "ADVISORY", "subject": "lodash@4.17.20", "message": "Known advisory affects installed version. Fixed in 4.17.21." } ]
    }
  ]
}
```

Exclusion contract (asserted by a canary test, security.md §4): the payload contains **no** file contents, diffs, matched secrets, line snippets, author names/emails, or tarball-derived text beyond paths/versions/counts. If a fixture plant `CANARY-CODE-…` strings into every scanned file, the serialized payload must contain zero canary occurrences.

LLM output contract (`llm.summarize`), Zod-validated:

```jsonc
{
  "summary_md": "string ≤ 4000 chars, markdown: headings/bullets/bold/inline-code only",
  "top_issues": [ { "title": "≤120 chars", "detail": "≤300 chars", "severity": "critical|high|medium|low", "check_id": "…" } ],   // ≤ 5
  "top_wins":   [ { "title": "≤120 chars", "detail": "≤300 chars" } ]                                                              // ≤ 3
}
```

Validation: two tries, then deterministic fallback (`summary_md` assembled from metrics; `top_issues` = top-scoring issues verbatim; `top_wins` = passing checks). Fallback text is template-only — never model output that failed validation.
