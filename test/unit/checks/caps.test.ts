import { describe, it, expect } from "vitest";
import { parseTar, CAPS, isTextScanEligible } from "@/server/checks/caps";
import { buildTar } from "../../helpers/tar-fixture";
import { RestGitHubClient } from "@/server/github/client";
import { gunzipCapped } from "@/server/checks/gunzip";
import { gzipSync } from "node:zlib";

/**
 * Caps tests (docs/checks.md §1.1, release-plan M2.2): 50 MB download cap,
 * 200 MB decompressed ceiling, 20k entries, 1 MB per-file scan cap.
 */

function flushToGzip(tar: Buffer): Buffer {
  return gzipSync(tar);
}

describe("tar caps", () => {
  it("declares the documented cap constants", () => {
    expect(CAPS.tarballDownloadBytes).toBe(50 * 1024 * 1024);
    expect(CAPS.decompressedBytes).toBe(200 * 1024 * 1024);
    expect(CAPS.tarEntries).toBe(20_000);
    expect(CAPS.perFileTextScanBytes).toBe(1024 * 1024);
    expect(CAPS.checkBudgetMs).toBe(20_000);
  });

  it("parses a normal archive repo-relative", async () => {
    const gz = flushToGzip(
      buildTar({
        "src/index.ts": "console.log(1);\n",
        "README.md": "# hi\n",
      }),
    );
    const { data } = await gunzipCapped(gz);
    const parsed = parseTar(data, data.byteLength);
    expect(parsed.status).toBe("ok");
    expect(parsed.files.map((f) => f.path).sort()).toEqual(["README.md", "src/index.ts"]);
    expect(parsed.totalEntries).toBe(2);
  });

  it("flags >20k entries as truncated", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20_050; i++) files[`f/${i}.txt`] = "x\n";
    const gz = flushToGzip(buildTar(files));
    const { data } = await gunzipCapped(gz);
    const parsed = parseTar(data, data.byteLength);
    expect(parsed.status).toBe("truncated");
    expect(parsed.totalEntries).toBeLessThanOrEqual(CAPS.tarEntries);
  });

  it("keeps only the extracted prefix when decompressed bytes exceed 200 MB", async () => {
    // One giant file of 201 MB — compresses well (zeros), decompresses huge.
    const big = Buffer.alloc(201 * 1024 * 1024, 0);
    const tar = buildTar({ "big.bin": big });
    const gz = gzipSync(tar, { level: 1 });
    const { data, truncated } = await gunzipCapped(gz);
    expect(truncated).toBe(true);
    expect(data.byteLength).toBeLessThanOrEqual(CAPS.decompressedBytes);
  }, 120_000);

  it("skips files over the 1 MB text-scan cap (counted in files_skipped)", async () => {
    const tar = buildTar({
      "big.ts": "a".repeat(1024 * 1024 + 10),
      "small.ts": "b".repeat(100),
    });
    const parsed = parseTar(tar, tar.byteLength);
    expect(parsed.files.map((f) => f.path)).toEqual(["small.ts"]);
    expect(parsed.filesSkipped).toBe(1);
  });

  it("excludes vendored, dist, and minified paths from text scans", () => {
    expect(isTextScanEligible("node_modules/pkg/index.js", 10)).toBe(false);
    expect(isTextScanEligible("dist/bundle.js", 10)).toBe(false);
    expect(isTextScanEligible("vendor/lib.go", 10)).toBe(false);
    expect(isTextScanEligible("public/app.min.js", 10)).toBe(false);
    expect(isTextScanEligible(".git/config", 10)).toBe(false);
    expect(isTextScanEligible("src/index.ts", 10)).toBe(true);
    expect(isTextScanEligible(".env.local", 10)).toBe(true);
    expect(isTextScanEligible("certs/id_rsa", 10)).toBe(true);
    expect(isTextScanEligible("certs/server.pem", 10)).toBe(true);
    expect(isTextScanEligible("assets/logo.png", 10)).toBe(false);
  });
});

describe("download cap (RestGitHubClient)", () => {
  it("refuses tarballs whose content-length exceeds 50 MB", async () => {
    const client = new RestGitHubClient("test-token", (async () => {
      return new Response(null, {
        status: 200,
        headers: { "content-length": String(CAPS.tarballDownloadBytes + 1) },
      });
    }) as typeof fetch);
    const data = await client.tarball("acme", "widgets", "main");
    expect(data).toBeNull(); // refused — trees-based checks still run
  });

  it("refuses mid-stream when the download exceeds 50 MB without content-length", async () => {
    // Incompressible-ish payload served raw; the client must refuse at 50 MB
    // regardless of content-length.
    const bigBody = Buffer.alloc(51 * 1024 * 1024, 0x41);
    const stream = new ReadableStream({
      start(controller) {
        // deliver in 1 MB chunks
        for (let i = 0; i < bigBody.length; i += 1024 * 1024) {
          controller.enqueue(bigBody.subarray(i, i + 1024 * 1024));
        }
        controller.close();
      },
    });
    const client = new RestGitHubClient("test-token", (async () => {
      return new Response(stream, { status: 200, headers: {} });
    }) as typeof fetch);
    const data = await client.tarball("acme", "widgets", "main");
    expect(data).toBeNull();
  }, 60_000);
});
