import type {
  CheckContext,
  FileFetcher,
  GitHubClient,
  RegistryClient,
  RegistryMeta,
  RepoMeta,
  TarballData,
  TreeEntry,
} from "@/server/checks/types";

/**
 * Offline check-engine fixture harness (release-plan M2): deterministic
 * GitHub/registry doubles so every check test runs with zero network.
 */

export interface MockRepoFixture {
  defaultBranch?: string;
  isPrivate?: boolean;
  trees: TreeEntry[];
  tarball?: TarballData | null;
  files?: Record<string, string>;
  latestCommitDate?: string | null;
  registry?: Record<string, { latest: string; time?: Record<string, string> } | null>;
}

export class MockGitHubClient implements GitHubClient {
  constructor(private fixture: MockRepoFixture) {}

  async repoMeta(owner: string, name: string): Promise<RepoMeta> {
    return {
      ghOwner: owner,
      ghName: name,
      defaultBranch: this.fixture.defaultBranch ?? "main",
      isPrivate: this.fixture.isPrivate ?? false,
      exists: true,
      authStatus: "ok",
    };
  }

  async trees(): Promise<TreeEntry[]> {
    return this.fixture.trees;
  }

  async tarball(): Promise<TarballData | null> {
    return this.fixture.tarball ?? null;
  }

  async latestCommitDate(): Promise<string | null> {
    return this.fixture.latestCommitDate ?? null;
  }
}

export class MockFileFetcher implements FileFetcher {
  private count = 0;
  constructor(private files: Record<string, string> = {}) {}

  async fetch(path: string): Promise<string | null> {
    this.count += 1;
    return this.files[path] ?? null;
  }

  fetchCount(): number {
    return this.count;
  }
}

export class MockRegistryClient implements RegistryClient {
  private count = 0;
  constructor(private table: Record<string, { latest: string; time?: Record<string, string> } | null>) {}

  async meta(pkg: string): Promise<RegistryMeta | null> {
    const entry = this.table[pkg];
    if (entry === undefined) return null;
    this.count += 1;
    if (entry === null) return null;
    return { latest: entry.latest, time: entry.time ?? null };
  }

  packagesQueried(): number {
    return this.count;
  }
}

export function buildCheckContext(fixture: MockRepoFixture, now = Date.UTC(2026, 11, 28, 6, 0, 0)): CheckContext {
  return {
    repo: {
      ghOwner: fixture.defaultBranch !== undefined ? "acme" : "acme",
      ghName: "widgets",
      defaultBranch: fixture.defaultBranch ?? "main",
      isPrivate: fixture.isPrivate ?? false,
    },
    github: new MockGitHubClient(fixture),
    trees: fixture.trees,
    tarball: fixture.tarball ?? null,
    files: new MockFileFetcher(fixture.files ?? {}),
    now,
    registry: fixture.registry ? new MockRegistryClient(fixture.registry) : null,
  };
}

/** Build a tarball fixture from plain {path: content} text files. */
export function textTarball(
  files: Record<string, string>,
  status: TarballData["status"] = "ok",
): TarballData {
  const entries = Object.entries(files);
  return {
    status,
    files: entries.map(([path, text]) => ({
      path,
      size: Buffer.byteLength(text),
      text,
    })),
    totalEntries: entries.length,
    filesSkipped: 0,
    decompressedBytes: entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0),
  };
}
