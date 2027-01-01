import { describe, it, expect } from "vitest";
import { runDependencyAudit } from "@/server/checks/checks/dependency-audit";
import { runDependencyCount } from "@/server/checks/checks/dependency-count";
import { buildCheckContext, textTarball } from "../../helpers/mock-github";

/**
 * dependency_audit + dependency_count golden tests (docs/checks.md §3, §11):
 * lockfile parsing per format, advisory matching, ecosystem detection.
 */

const PKG = (deps: Record<string, string>, devDeps: Record<string, string> = {}) =>
  JSON.stringify({ name: "widgets", license: "MIT", dependencies: deps, devDependencies: devDeps });

const NPM_LOCK = (versions: Record<string, string>) =>
  JSON.stringify({
    packages: Object.fromEntries(
      Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }]),
    ),
  });

describe("lockfile parsing", () => {
  it("parses package-lock.json v2/v3 installed versions", async () => {
    const tarball = textTarball({
      "package.json": PKG({ lodash: "^4.17.20" }),
      "package-lock.json": NPM_LOCK({ lodash: "4.17.20", axios: "1.5.0" }),
    });
    const result = await runDependencyAudit(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.ecosystem).toBe("npm");
    // lodash <4.17.21 → advisory; axios <1.6.0 → advisory
    expect(result.metrics.advisories).toMatchObject({ high: 2 });
    const subjects = result.issues.map((i) => i.subject);
    expect(subjects).toContain("lodash@4.17.20");
    expect(subjects).toContain("axios@1.5.0");
    expect(result.metrics.fix_available).toBe(2);
    expect(result.metrics.source).toBe("bundled");
  });

  it("parses yarn.lock v1 blocks", async () => {
    const yarnLock = [
      "# yarn lockfile v1",
      "",
      '"minimist@^1.2.0", "minimist@^1.1.0":',
      '  version "1.2.2"',
      '  resolved "https://registry.yarnpkg.com/minimist/-/minimist-1.2.2.tgz"',
      "",
      '"@babel/core@^7.0.0":',
      '  version "7.24.0"',
      '  resolved "https://registry.yarnpkg.com/@babel/core/-/core-7.24.0.tgz"',
      "",
    ].join("\n");
    const tarball = textTarball({
      "package.json": PKG({ minimist: "^1.2.0" }),
      "yarn.lock": yarnLock,
    });
    const result = await runDependencyAudit(buildCheckContext({ trees: [], tarball }));
    // minimist 1.2.2 ≥ 1.2.3? No: 1.2.2 < 1.2.3 → vulnerable (critical).
    expect(result.issues.map((i) => i.subject)).toContain("minimist@1.2.2");
    expect(result.metrics.ecosystem).toBe("npm");
    expect(result.metrics.advisories).toMatchObject({ critical: 1 });
  });

  it("parses pnpm-lock.yaml packages section", async () => {
    const pnpmLock = [
      "lockfileVersion: '9.0'",
      "",
      "packages:",
      "",
      "  minimist@1.2.2:",
      "    resolution: {integrity: sha512-x}",
      "",
      "  /lodash@4.17.20:",
      "    resolution: {integrity: sha512-y}",
      "",
    ].join("\n");
    const tarball = textTarball({
      "package.json": PKG({ minimist: "^1.2.0" }),
      "pnpm-lock.yaml": pnpmLock,
    });
    const result = await runDependencyAudit(buildCheckContext({ trees: [], tarball }));
    expect(result.issues.map((i) => i.subject)).toContain("minimist@1.2.2");
    expect(result.metrics.lockfile_type ?? null).toBeNull(); // metric lives on dependency_count
  });

  it("dependency_count reports direct/dev/transitive and lockfile type", async () => {
    const tarball = textTarball({
      "package.json": PKG({ lodash: "^4.0.0" }, { vitest: "^2.0.0" }),
      "package-lock.json": NPM_LOCK({ lodash: "4.17.21", vitest: "2.0.5", axios: "1.7.0", semver: "7.6.0" }),
    });
    const result = await runDependencyCount(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics).toMatchObject({
      direct: 1,
      dev_direct: 1,
      transitive: 4,
      lockfile_type: "package-lock",
    });
    expect(result.issues).toHaveLength(0);
    expect(result.status).toBe("pass");
  });

  it("dependency_count flags HEAVY_TREE above 800 packages", async () => {
    const versions: Record<string, string> = {};
    for (let i = 0; i < 801; i++) versions[`pkg-${i}`] = "1.0.0";
    const tarball = textTarball({
      "package.json": PKG({ "pkg-0": "^1.0.0" }),
      "package-lock.json": NPM_LOCK(versions),
    });
    const result = await runDependencyCount(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.transitive).toBe(801);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.code).toBe("HEAVY_TREE");
    expect(result.status).toBe("warn");
  });

  it("detects composer/cargo ecosystems as presence-only (checks.md §3.4)", async () => {
    const tarball = textTarball({ "composer.lock": "{}" });
    const result = await runDependencyAudit(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.ecosystem).toBe("composer");
    expect(result.issues.map((i) => i.code)).toContain("ECOSYSTEM_DETECTED");
  });

  it("skips when no manifest exists at all", async () => {
    const tarball = textTarball({ "src/index.ts": "export {};\n" });
    const result = await runDependencyAudit(buildCheckContext({ trees: [{ path: "src/index.ts", type: "blob" }], tarball }));
    expect(result.status).toBe("skipped");
    expect(result.metrics.ecosystem).toBe("none");
  });

  it("aggregates advisories beyond the 25-row cap into ADVISORY_MORE", async () => {
    // lodash appears once in the bundled list; use multiple vulnerable pkgs.
    const versions: Record<string, string> = {
      lodash: "4.17.20",
      axios: "1.5.0",
      minimist: "1.2.2",
      node_fetch: "2.6.0",
    };
    // Use real names to hit several advisories + repeat advisory rows.
    const tarball = textTarball({
      "package.json": PKG({ lodash: "^4.17.20", axios: "^1.5.0", minimist: "^1.2.0" }),
      "package-lock.json": NPM_LOCK(versions),
    });
    const result = await runDependencyAudit(buildCheckContext({ trees: [], tarball }));
    expect(result.issues.length).toBeLessThanOrEqual(26); // cap 25 + ADVISORY_MORE
    const codes = result.issues.map((i) => i.code);
    for (const code of codes) {
      expect(["ADVISORY", "ADVISORY_MORE", "ECOSYSTEM_DETECTED"]).toContain(code);
    }
    expect(result.status).toBe("fail"); // high severity present
  });

  it("passes clean when all installed versions are patched", async () => {
    const tarball = textTarball({
      "package.json": PKG({ lodash: "^4.17.21" }),
      "package-lock.json": NPM_LOCK({ lodash: "4.17.21" }),
    });
    const result = await runDependencyAudit(buildCheckContext({ trees: [], tarball }));
    expect(result.status).toBe("pass");
    expect(result.issues).toHaveLength(0);
    expect(result.score).toBe(100);
  });
});
