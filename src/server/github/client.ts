import "server-only";
import { CAPS, parseTar } from "@/server/checks/caps";
import { gunzipCapped } from "@/server/checks/gunzip";
import type {
  GitHubClient,
  RepoAuthStatus,
  RepoMeta,
  TarballData,
  TreeEntry,
} from "@/server/checks/types";

/**
 * Server-side GitHub REST client (docs/architecture.md §1, security.md §3).
 * Token is provided by the caller (session user token preferred, operator
 * GH_TOKEN fallback) and is never logged. Request timeouts keep the check
 * budget honest.
 */
const API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 10_000;

export class RestGitHubClient implements GitHubClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async api<T>(
    path: string,
    accept: string = "application/vnd.github+json",
  ): Promise<{ status: number; data: T | null }> {
    const res = await this.fetchImpl(`${API_BASE}${path}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "reporx-engine",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return { status: res.status, data: null };
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  async repoMeta(owner: string, name: string): Promise<RepoMeta> {
    const { data, status } = await this.api<{
      default_branch?: string;
      private?: boolean;
    }>(`/repos/${owner}/${name}`);
    if (!data) {
      // 401/403 = credential problem (distinct taxonomy from a missing repo).
      const authStatus: RepoAuthStatus =
        status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 404 ? "missing" : "unknown";
      return {
        ghOwner: owner,
        ghName: name,
        defaultBranch: "main",
        isPrivate: false,
        exists: false,
        authStatus,
      };
    }
    return {
      ghOwner: owner,
      ghName: name,
      defaultBranch: data.default_branch ?? "main",
      isPrivate: Boolean(data.private),
      exists: true,
      authStatus: "ok",
    };
  }

  async trees(owner: string, name: string, branch: string): Promise<TreeEntry[]> {
    const { data } = await this.api<{
      tree?: Array<{ path: string; type: string; size?: number }>;
      truncated?: boolean;
    }>(`/repos/${owner}/${name}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    if (!data?.tree) return [];
    return data.tree
      .filter((e) => e.type === "blob" || e.type === "tree")
      .map((e) => ({
        path: e.path,
        type: e.type as "blob" | "tree",
        size: e.size,
      }));
  }

  /**
   * Archive download with the 50 MB download cap (checks.md §1.1): refuse
   * before parsing when content-length says so; accumulate during streaming
   * as a defense against missing content-length. Returns null when refused.
   */
  async tarball(owner: string, name: string, branch: string): Promise<TarballData | null> {
    const res = await this.fetchImpl(
      `${API_BASE}/repos/${owner}/${name}/tarball/${encodeURIComponent(branch)}`,
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "reporx-engine",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS * 3),
      },
    );
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (contentLength > CAPS.tarballDownloadBytes) return null;

    const reader = res.body?.getReader();
    if (!reader) return null;
    const chunks: Buffer[] = [];
    let downloaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        downloaded += value.byteLength;
        if (downloaded > CAPS.tarballDownloadBytes) {
          await reader.cancel();
          return null; // refused: download cap
        }
        chunks.push(Buffer.from(value));
      }
    }

    // Decompress with the 200 MB ceiling; breach → truncated prefix.
    const gz = Buffer.concat(chunks);
    const { data: decompressed, truncated } = await gunzipCapped(gz);
    const parsed = parseTar(decompressed, decompressed.byteLength);
    if (truncated && parsed.status === "ok") {
      parsed.status = "truncated";
    }
    return stripTarballRoot(parsed);
  }

  async latestCommitDate(owner: string, name: string, branch: string): Promise<string | null> {
    const { data } = await this.api<
      Array<{ commit: { committer?: { date?: string }; author?: { date?: string } } }>
    >(`/repos/${owner}/${name}/commits?sha=${encodeURIComponent(branch)}&per_page=1`);
    const first = data?.[0]?.commit;
    if (!first) return null;
    return first.committer?.date ?? first.author?.date ?? null;
  }
}

/**
 * GitHub tarballs nest everything under `owner-repo-sha/`. Engine paths are
 * repo-relative (secret-scan paths, large-file rows, manifest lookups).
 */
function stripTarballRoot(data: TarballData): TarballData {
  if (data.files.length === 0) return data;
  const prefixes = new Set(
    data.files
      .filter((f) => f.path.includes("/"))
      .map((f) => f.path.split("/")[0] + "/"),
  );
  if (prefixes.size !== 1) return data;
  const prefix = [...prefixes][0] ?? "";
  return {
    ...data,
    files: data.files.map((f) => ({ ...f, path: f.path.slice(prefix.length) })),
  };
}
