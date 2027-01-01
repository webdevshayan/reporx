import "server-only";
import type { TarballData, TarFile, TarballStatus } from "./types";

/**
 * Hard caps (docs/checks.md §1.1), enforced before any check sees data.
 */
export const CAPS = {
  tarballDownloadBytes: 50 * 1024 * 1024, // 50 MB
  decompressedBytes: 200 * 1024 * 1024, // 200 MB cumulative
  tarEntries: 20_000,
  perFileTextScanBytes: 1024 * 1024, // 1 MB
  apiFileFetches: 50,
  checkBudgetMs: 20_000,
  llmPayloadBytes: 16 * 1024,
  llmTries: 2,
  pdfBudgetMs: 10_000,
  drainWallBudgetMs: 45_000,
  jobAttempts: 5,
  staleLockMs: 10 * 60 * 1000,
} as const;

/** Extensions eligible for text scans (checks.md §5 + §9 additions). */
const TEXT_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt",
  "swift", "c", "h", "cpp", "hpp", "cs", "php", "vue", "svelte", "sql", "md",
  "yaml", "yml", "toml", "json", "lock", "cfg", "ini", "env", "pem", "p12",
  "key", "sh", "txt", "html", "css", "scss", "graphql", "proto", "xml", "gradle",
]);

const EXCLUDED_DIRS = /(^|\/)(node_modules|dist|build|vendor|\.git)(\/|$)/;
const MINIFIED = /\.min\.[a-z]+$/;

/** Extensions always treated as binary regardless of content sniffing. */
const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "tiff", "woff", "woff2",
  "ttf", "otf", "eot", "mp3", "mp4", "mov", "avi", "mkv", "wav", "ogg", "webm",
  "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "class", "so", "dylib",
  "dll", "exe", "bin", "pdf", "psd", "ai", "sketch", "wasm", "node", "pyc",
]);

export function extensionOf(path: string): string {
  const base = path.split("/").pop() ?? "";
  const idx = base.lastIndexOf(".");
  return idx === -1 ? "" : base.slice(idx + 1).toLowerCase();
}

export function isTextScanEligible(path: string, size: number): boolean {
  if (size > CAPS.perFileTextScanBytes) return false;
  if (EXCLUDED_DIRS.test(path) || MINIFIED.test(path)) return false;
  // id_rsa* / id_ed25519* style key files (checks.md §9 additions).
  if (/(^|\/)id_(rsa|ed25519|ecdsa|dsa)/.test(path)) return true;
  const ext = extensionOf(path);
  if (ext === "") return false; // extension-less files are not scanned
  // .env* variants (checks.md §9): .env, .env.local, .env.production…
  if (ext === "env" || /(^|\/)\.env/i.test(path)) return true;
  if (BINARY_EXTENSIONS.has(ext)) return false;
  return TEXT_EXTENSIONS.has(ext);
}

function looksBinary(buf: Buffer): boolean {
  const sniff = buf.subarray(0, 8192);
  return sniff.includes(0);
}

/**
 * Minimal ustar tar parser (512-byte blocks) over an in-memory buffer.
 * Entries: {path, size, data}. Prefix fields are joined per ustar spec.
 * Returned files are the text-eligible subset, decoded as UTF-8.
 */
export function parseTar(decompressed: Buffer, decompressedBytes: number): TarballData {
  const files: TarFile[] = [];
  let totalEntries = 0;
  let filesSkipped = 0;
  let offset = 0;
  let status: TarballStatus = "ok";

  while (offset + 512 <= decompressed.length) {
    const header = decompressed.subarray(offset, offset + 512);
    // Two consecutive zero blocks = archive end.
    if (header.every((b) => b === 0)) break;

    const nameEnd = header.indexOf(0, 0);
    let name = header.subarray(0, Math.min(nameEnd === -1 ? 100 : nameEnd, 100)).toString("utf8");
    const sizeOctal = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = parseInt(sizeOctal || "0", 8) || 0;
    const typeflag = header.subarray(156, 157).toString("ascii");
    // ustar prefix field (155 bytes at offset 345).
    const prefixRaw = header.subarray(345, 500).toString("utf8").split("\0")[0] ?? "";
    if (prefixRaw.length > 0) name = `${prefixRaw}/${name}`;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > decompressed.length) {
      status = "truncated";
      break;
    }

    const isRegular = typeflag === "0" || typeflag === "\0" || typeflag === "";
    if (isRegular) {
      if (totalEntries >= CAPS.tarEntries) {
        status = "truncated";
        break;
      }
      totalEntries += 1;
      const data = decompressed.subarray(dataStart, dataEnd);
      if (isTextScanEligible(name, size) && !looksBinary(data)) {
        files.push({
          path: name.replace(/^\.\//, ""),
          size,
          text: data.toString("utf8"),
        });
      } else {
        filesSkipped += 1;
      }
    }

    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return {
    status,
    files,
    totalEntries,
    filesSkipped,
    decompressedBytes,
  };
}
