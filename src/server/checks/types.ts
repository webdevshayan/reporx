import "server-only";
import type { CheckStatus, Severity } from "@/lib/checks-enum";

/**
 * Check-engine types (docs/checks.md §1–§2). Every check result carries the
 * universal shape; `metrics` values are numbers/booleans/short enum strings/
 * Record<string,number> — never file contents (schema test asserts this).
 */

export type { Severity, CheckStatus };
export type CheckId =
  | "dependency_audit"
  | "outdated_deps"
  | "todo_fixme"
  | "test_signals"
  | "license_validity"
  | "commit_freshness"
  | "secret_scan"
  | "large_files"
  | "dependency_count";

export type AdvisorySeverity = "critical" | "high" | "moderate" | "low";

export type CheckMetricValue = number | boolean | string | null | Record<string, number>;

export interface CheckIssue {
  severity: Severity;
  code: string; // must appear in the registry table, checks.md §12
  subject: string; // identifiers only: pkg@version, rule id @ path, pkg names
  message: string; // fix hints / counts — never file line content
}

export interface CheckResult {
  check_id: CheckId;
  status: CheckStatus;
  score: number; // 100 - min(cap, sum of deductions) for this check
  metrics: Record<string, CheckMetricValue>;
  issues: CheckIssue[]; // ordered critical → low
  notes: string[]; // degradation notes
  duration_ms: number;
}

/** Tree entry from GET /repos/{o}/{r}/git/trees/{branch}?recursive=1. */
export interface TreeEntry {
  path: string;
  type: "blob" | "tree";
  size?: number;
}

/** A decoded, text-scan-eligible file from the tarball (within caps). */
export interface TarFile {
  path: string;
  size: number;
  text: string;
}

export type TarballStatus = "ok" | "too_large" | "truncated" | "absent";

export interface TarballData {
  status: TarballStatus;
  files: TarFile[]; // decoded text files only
  totalEntries: number;
  filesSkipped: number; // binary or >1MB text-scan cap
  decompressedBytes: number;
}

/**
 * The secret-scan accumulator (docs/checks.md §9): the type structurally
 * cannot hold matched values, snippets, or line positions — enforced by a
 * compile-time test in secret-scan.ts.
 */
export interface SecretFinding {
  readonly ruleId: string;
  readonly path: string;
  count: number;
}

export type RepoAuthStatus = "ok" | "unauthorized" | "forbidden" | "missing" | "unknown";

export interface RepoMeta {
  ghOwner: string;
  ghName: string;
  defaultBranch: string;
  isPrivate: boolean;
  exists: boolean;
  /** Why the meta lookup failed, when it did (401 vs 403 vs 404 vs other). */
  authStatus: RepoAuthStatus;
}

export interface GitHubClient {
  /** Repo coordinates + default branch + visibility. */
  repoMeta(owner: string, name: string): Promise<RepoMeta>;
  /** Recursive tree (paths + sizes). */
  trees(owner: string, name: string, branch: string): Promise<TreeEntry[]>;
  /**
   * Download + decode the archive within caps (50 MB download / 200 MB
   * decompressed / 20k entries). Returns null when the download-size cap
   * refuses it (checks.md §1.1) — trees-based checks still run.
   */
  tarball(owner: string, name: string, branch: string): Promise<TarballData | null>;
  /** Latest commit date on the branch (ISO string), committer.date fallback author.date. */
  latestCommitDate(owner: string, name: string, branch: string): Promise<string | null>;
}

/** Raw file fetch by path (contents API, ≤1 MB/file, ≤50 per run). */
export interface FileFetcher {
  fetch(path: string): Promise<string | null>;
  fetchCount(): number;
}

export interface RegistryMeta {
  latest: string;
  time: Record<string, string> | null; // ISO per version, npm `time` map when available
}

/** npm registry metadata client (injected so tests run fully offline). */
export interface RegistryClient {
  /** Returns null on any failure (unreachable, rate limited) — degrade gracefully. */
  meta(pkg: string): Promise<RegistryMeta | null>;
  packagesQueried(): number;
}

export interface CheckContext {
  repo: { ghOwner: string; ghName: string; defaultBranch: string; isPrivate: boolean };
  github: GitHubClient;
  trees: TreeEntry[];
  tarball: TarballData | null;
  files: FileFetcher;
  now: number;
  registry: RegistryClient | null; // absent → outdated_deps degrades
}
