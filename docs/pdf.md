# RepoRx — PDF Specification

Status: Specification (v1, 2027-01-01). Covers the `@react-pdf/renderer` document design, the single-source-of-truth data loader, XSS-safety rules, Blob storage, and the performance budget.

## 1. One source of truth: `lib/report-data.ts`

The dashboard report page, the PDF, and the plain-text email all render from **one** loader:

```ts
// lib/report-data.ts — pure, server-side, no framework imports
interface ReportData {
  reportId: string;
  repo: { owner: string; name: string; isPrivate: boolean };
  org: { name: string; plan: "free" | "org" };
  period: { start: string; end: string };
  healthScore: number;
  checks: Array<{ checkId: string; label: string; status: CheckStatus; score: number;
                  headlineMetric: string; }>;                       // 9 rows, dashboard table == PDF table
  topIssues: Array<{ title: string; detail: string; severity: Severity; checkId: string }>;
  topWins: Array<{ title: string; detail: string }>;
  summary: MarkdownNode[];                                          // parsed summary_md (§4.1)
  trend: Array<{ periodStart: string; score: number }>;             // ≤ 8 prior reports
  generatedAt: string;                                              // ISO
}
async function loadReportData(reportId: string, viewer: Session): Promise<ReportData | NotFound>
```

- `NotFound` is returned for **both** "does not exist" and "exists but not yours" — no existence oracle (security.md §6.1).
- The loader performs the org-membership check itself; callers (RSC page, PDF route, email step) cannot bypass it.
- The PDF and the dashboard receive the **same object**; any divergence is a bug. A golden test renders both from one fixture and asserts identical headline values (score, check rows, issue titles).

## 2. Document design (A4)

`@react-pdf/renderer` declarative tree, with `<Document><Page><View><Text>` only. Built-in Helvetica family only (Helvetica, Helvetica-Bold, Helvetica-Oblique) — no remote font fetch, no user-supplied font paths (determinism + no path injection).

```
Page 1..n, A4, margins 40pt:
┌────────────────────────────────────────────────────────────┐
│ REPORX ▪ Weekly Repo Health            owner/name ▪ private│   header band (per page)
├────────────────────────────────────────────────────────────┤
│  Week of 2026-12-21 → 2026-12-27                           │
│                                                            │
│   ┌──────────┐   Check results (9 rows)                    │
│   │    78    │   check ▏status ▏score ▏headline metric     │
│   │  HEALTH  │   (same rows as dashboard table)            │
│   └──────────┘                                             │
│                                                            │
│  Summary                                                   │
│   ## heading … bullets … **bold** … `code`                  │  ← parsed markdown (§4.1)
│                                                            │
│  Top issues (≤5)                     Top wins (≤3)         │
│   ▸ [critical] title — detail        ▸ title — detail      │
│                                                            │
│  Trend (last 8 weekly scores)  ▁▃▅▇▆▇ (bar row, PDF p.1)   │
├────────────────────────────────────────────────────────────┤
│ Report rpt_xxx ▪ Generated 2026-12-28 06:04 UTC ▪ Page i/n │   footer (per page)
└────────────────────────────────────────────────────────────┘
```

Rules:
- Status/severity colors from a fixed palette constant (`STYLE`), driven by enums — never from report strings.
- Severity badge text is one of the four enum values; the palette map is exhaustive (TS exhaustiveness check).
- Summary section flows to page 2+ if long; tables never split mid-row (`wrap={false}` on rows).
- No images except the bundled static wordmark asset.

## 3. Rendering pipeline

```
loadReportData(id, systemViewer)  →  renderToBuffer(<ReportPdf data={data}/>)
      (server, session-authorized)       (≤10 s budget, pdf.md §6)
  → blob.put(`reports/${reportId}/${token}.pdf`, buffer) → reports.pdf_url
```

- Rendering happens **inside the report job (stage 6)** — never on a GET request (§7).
- Output: PDF 1.4 via `renderToBuffer` (Node runtime, `runtime = 'nodejs'` on any route touching it).
- Re-generation (e.g., after a re-run of an in-progress manual report): the Blob pathname is deterministic per report id + token, so regeneration overwrites the same object; the `pdf_url` on the row is stable.

## 4. PDF XSS-safety rules

`react-pdf` renders a declarative React tree into a PDF byte stream — there is **no DOM, no HTML parsing, no `<script>` execution**. The realistic risks are content confusion, link injection, and font/path injection. RepoRx's rules make those impossible:

### 4.1 Markdown rendering of `summary_md`

`summary_md` (LLM output — treat as untrusted) is parsed by a **minimal renderer** (`lib/markdown.ts`, ~100 lines, no dependencies) into a typed AST, rendered as styled `<Text>/<View>` nodes:

- Supported: `# ## ###` headings, `- ` / `* ` / `1. ` lists, `**bold**`, `` `code` ``, blank-line paragraphs. Everything else renders as literal text.
- Every string node passes through control-char stripping (`[\u0000-\u001F\u007F]` → removed) before entering the tree.
- The parser never `eval`s, never builds HTML, never uses regex replacement on user text as markup.
- **Forbidden patterns (CI grep test asserts absence):**
  - Any `dangerouslySetInnerHTML`, `dangerouslyAllowSVG`, or equivalent escape hatches — react-pdf has none, but the rule applies repo-wide.
  - Rendering user/LLM markdown through any HTML pipeline (`marked`, `markdown-it`, `rehype-*`) anywhere in the PDF path.
  - `Font.register` with a dynamic URL/path.
  - `<Link src={...}>` with non-constant or non-`https:` sources from report data. Links in PDFs are limited to the repo URL (constructed from verified owner/name fields) — LLM text never supplies link targets.

### 4.2 Data-layer guarantees

- All strings reaching the PDF originate from the structured `checks_json` projection or validated LLM output (checks.md §13) — lengths capped, enums typed.
- `metrics` values are rendered via `String()` of typed numbers — no raw object serialization of check output into the document.

## 5. Storage — Vercel Blob

- Pathname: `reports/{reportId}/{token}.pdf` where `token = randomBytes(16).toString('hex')` (128-bit, crypto-random) generated **once per report row** and stored on the row (`pdf_token` column). The full public URL lands in `reports.pdf_url`.
- Access model: Vercel Blob objects are public-with-unguessable-URL. The 128-bit token is the **capability**; the app route (§7) adds a **second, org-scoped gate** in front. Security.md §6.3/§6.4 treat the combination as the mitigation for cross-org PDF access and enumeration.
- `pdf_url` is rendered in the UI only inside org-member views; it is never included in emails to non-member addresses (v0.x emails go to the owner account only), never in logs.
- Deletion: removing a repo from an org queues blob deletion of its report PDFs (follow-up issue; v0.x keeps history after removal and marks repo `removed_at`).

## 6. Performance budget

- **PDF generation ≤ 10 s** (hard budget in the pipeline; typical document is < 2 s at ~30–60 KB). A budget breach marks the stage failed; the job retries with checkpointing (architecture.md §4.2). The route **never** generates on demand to pay this cost.
- Document size is bounded by construction: summary ≤ 4000 chars, issues ≤ 5 rows, wins ≤ 3, checks table = fixed 9 rows, trend ≤ 8 points.
- No network calls during render (fonts are built-in, logo is bundled) — render time is CPU-only and predictable.

## 7. Delivery route: `GET /reports/{id}/pdf`

1. Resolve session; `loadReportData`-style membership check (via the loader's auth path, not a parallel query).
2. If `pdf_url` is null → `404` (not "generating": PDFs are job-produced; if missing it means the job hasn't reached stage 6 — the report row also carries `pdf_status` so the dashboard can show "PDF pending").
3. If authorized and `pdf_url` exists → `302` redirect to the Blob URL, `Cache-Control: no-store` on the route (the Blob URL itself is the cached capability).
4. No inline generation on GET, ever.

## 8. Golden tests

1. **Parity test:** dashboard page and PDF rendered from one fixture assert identical score/check rows/issue titles (§1).
2. **Markdown safety test:** adversarial `summary_md` samples (script tags, event handlers, `[x](javascript:...)` links, control chars, 100 KB paragraphs) → assert rendered AST contains no link targets except the constructed repo URL, no control chars, bounded length.
3. **Determinism test:** same fixture → two buffers → identical bytes (fixed palette/fonts/ordering).
4. **Budget test:** worst-case fixture (4000-char summary + max rows) renders under 10 s in CI.
