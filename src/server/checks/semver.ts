import "server-only";

/**
 * Minimal semver helpers for the check engine (docs/checks.md §3–§4).
 * Handles plain `major.minor.patch` (+ optional -prerelease). No range
 * parsing beyond the `vulnerable` comparators the bundled advisory list uses
 * (`<x.y.z`, `<=x.y.z`, `>=x.y.z`).
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

export function parseSemver(v: string): SemVer | null {
  const m = SEMVER_RE.exec(v.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  };
}

/** Compare a vs b: -1, 0, 1. Prereleases sort before the release. */
export function compareSemver(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va && !vb) return a === b ? 0 : a < b ? -1 : 1;
  if (!va) return -1;
  if (!vb) return 1;
  for (const key of ["major", "minor", "patch"] as const) {
    if (va[key] !== vb[key]) return va[key] < vb[key] ? -1 : 1;
  }
  if (va.prerelease === vb.prerelease) return 0;
  if (va.prerelease === null) return 1; // release > prerelease
  if (vb.prerelease === null) return -1;
  return va.prerelease < vb.prerelease ? -1 : va.prerelease > vb.prerelease ? 1 : 0;
}

/**
 * Match an installed version against an advisory `vulnerable` comparator:
 * "<1.2.3" | "<=1.2.3" | ">=1.2.3" | "=1.2.3". Unparseable comparators never
 * match (fail closed, no false vulnerabilities).
 */
export function matchesVulnerableRange(installed: string, vulnerable: string): boolean {
  const m = /^(<=|>=|<|=)?\s*(.+)$/.exec(vulnerable.trim());
  if (!m) return false;
  const op = m[1] ?? "=";
  const target = m[2] ?? "";
  if (parseSemver(target) === null) return false;
  const cmp = compareSemver(installed, target);
  switch (op) {
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    case ">=":
      return cmp >= 0;
    case "=":
      return cmp === 0;
    default:
      return false;
  }
}

export type GapClass = "major" | "minor" | "patch" | "none";

/** Classify how far `installed` lags `latest` (docs/checks.md §4). */
export function classifyGap(installed: string, latest: string): GapClass {
  const a = parseSemver(installed);
  const b = parseSemver(latest);
  if (!a || !b) return "none";
  if (compareSemver(installed, latest) >= 0) return "none";
  if (b.major > a.major) return "major";
  if (b.minor > a.minor) return "minor";
  return "patch";
}
