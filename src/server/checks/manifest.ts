import "server-only";
import type { CheckContext } from "./types";

/**
 * package.json + lockfile extraction for the dependency checks
 * (docs/checks.md §3, §4, §11). Installed versions come from the lockfile;
 * direct deps from package.json.
 */

export interface PackageJsonInfo {
  name: string | null;
  license: string | null;
  deps: Record<string, string>;
  devDeps: Record<string, string>;
  raw: Record<string, unknown> | null;
}

export type LockfileType = "package-lock" | "yarn" | "pnpm" | "none";

export interface LockfileInfo {
  type: LockfileType;
  /** name → installed version (all dependency kinds). */
  installed: Map<string, string>;
  /** Number of package entries in the lockfile (transitive count). */
  packageCount: number;
  /** npm `time` map when the lockfile bundles one (version → ISO date). */
  timeMap: Record<string, string> | null;
}

/** Read a repo-root file from the tarball, falling back to the contents API. */
export async function readRootFile(ctx: CheckContext, path: string): Promise<string | null> {
  if (ctx.tarball) {
    const file = ctx.tarball.files.find(
      (f) => f.path === path || f.path.endsWith(`/${path}`),
    );
    if (file) return file.text;
  }
  if (ctx.files.fetchCount() >= 50) return null;
  return ctx.files.fetch(path);
}

export function parsePackageJson(text: string | null): PackageJsonInfo {
  if (!text) return { name: null, license: null, deps: {}, devDeps: {}, raw: null };
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const deps = (raw.dependencies as Record<string, string> | undefined) ?? {};
    const devDeps = (raw.devDependencies as Record<string, string> | undefined) ?? {};
    return {
      name: typeof raw.name === "string" ? raw.name : null,
      license: typeof raw.license === "string" ? raw.license : null,
      deps: typeof deps === "object" ? deps : {},
      devDeps: typeof devDeps === "object" ? devDeps : {},
      raw,
    };
  } catch {
    return { name: null, license: null, deps: {}, devDeps: {}, raw: null };
  }
}

/** package-lock.json v2/v3 / npm-shrinkwrap.json: packages map. */
function parsePackageLock(json: Record<string, unknown>): LockfileInfo {
  const installed = new Map<string, string>();
  const packages = (json.packages as Record<string, { version?: string }> | undefined) ?? {};
  let count = 0;
  for (const [key, entry] of Object.entries(packages)) {
    if (key === "") continue; // root entry
    if (!entry?.version) continue;
    count += 1;
    const name = key.replace(/^node_modules\//, "").split("/node_modules/").pop() ?? key;
    // Last-wins on duplicates (nested installs); top-level wins for direct deps.
    const version = entry.version;
    if (version === undefined) continue;
    if (!installed.has(name) || key.split("/node_modules/").length === 1) {
      installed.set(name, version);
    }
  }
  const timeMap = (json.time as Record<string, string> | undefined) ?? null;
  return { type: "package-lock", installed, packageCount: count, timeMap };
}

/** yarn.lock v1: `name@range:` blocks with `version "x"`. */
function parseYarnLock(text: string): LockfileInfo {
  const installed = new Map<string, string>();
  let count = 0;
  let currentNames: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.length > 0 && !line.startsWith(" ") && line.endsWith(":")) {
      currentNames = [];
      for (const rawSpec of line.slice(0, -1).split(", ")) {
        const spec = rawSpec.replace(/^"+|"+$/g, "");
        const at = spec.lastIndexOf("@");
        if (at > 0) currentNames.push(spec.slice(0, at));
      }
      continue;
    }
    const versionMatch = /^  version "?([^"\s]+)"?\s*$/.exec(line);
    const version = versionMatch?.[1];
    if (version && currentNames.length > 0) {
      count += 1;
      for (const name of currentNames) {
        if (!installed.has(name)) installed.set(name, version);
      }
      currentNames = [];
    }
  }
  return { type: "yarn", installed, packageCount: count, timeMap: null };
}

/** pnpm-lock.yaml: `packages:` section entries `name@version:`. */
function parsePnpmLock(text: string): LockfileInfo {
  const installed = new Map<string, string>();
  let count = 0;
  let inPackages = false;
  for (const line of text.split("\n")) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && /^[A-Za-z]/.test(line)) inPackages = false;
    if (!inPackages) continue;
    const m = /^ {2}\/?([^:\s]+):\s*$/.exec(line);
    const spec = m?.[1];
    if (!spec) continue;
    const at = spec.lastIndexOf("@");
    if (at <= 0) continue;
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1).split("(")[0];
    if (!version || !/^\d/.test(version)) continue;
    count += 1;
    if (!installed.has(name)) installed.set(name, version);
  }
  return { type: "pnpm", installed, packageCount: count, timeMap: null };
}

export async function loadManifest(ctx: CheckContext): Promise<{
  pkg: PackageJsonInfo;
  lock: LockfileInfo;
  hasComposer: boolean;
  hasCargo: boolean;
}> {
  const pkgJson = parsePackageJson(await readRootFile(ctx, "package.json"));
  let lock: LockfileInfo = { type: "none", installed: new Map(), packageCount: 0, timeMap: null };

  const lockfileText =
    (await readRootFile(ctx, "package-lock.json")) ??
    (await readRootFile(ctx, "npm-shrinkwrap.json"));
  if (lockfileText) {
    try {
      lock = parsePackageLock(JSON.parse(lockfileText) as Record<string, unknown>);
    } catch {
      lock = { type: "none", installed: new Map(), packageCount: 0, timeMap: null };
    }
  } else {
    const yarnLock = await readRootFile(ctx, "yarn.lock");
    if (yarnLock) lock = parseYarnLock(yarnLock);
    else {
      const pnpmLock = await readRootFile(ctx, "pnpm-lock.yaml");
      if (pnpmLock) lock = parsePnpmLock(pnpmLock);
    }
  }

  const hasComposer = Boolean(await readRootFile(ctx, "composer.lock"));
  const hasCargo = Boolean(await readRootFile(ctx, "Cargo.toml"));
  return { pkg: pkgJson, lock, hasComposer, hasCargo };
}
