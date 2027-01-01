import "server-only";
import { createGunzip, gunzipSync } from "node:zlib";
import { CAPS } from "./caps";

/**
 * Decompress a gzip buffer with the 200 MB decompressed ceiling
 * (checks.md §1.1). Fast path: gunzipSync with maxOutputLength (throws on
 * breach). Fallback: streaming gunzip that keeps the extracted prefix and
 * reports `truncated` — checks run on the prefix per the spec.
 */
export async function gunzipCapped(gz: Buffer): Promise<{ data: Buffer; truncated: boolean }> {
  try {
    const data = gunzipSync(gz, { maxOutputLength: CAPS.decompressedBytes });
    return { data, truncated: false };
  } catch {
    // RangeError = ceiling breach; fall through to the streaming prefix path.
  }

  return new Promise((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    gunzip.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.byteLength;
      if (total > CAPS.decompressedBytes) {
        done = true;
        chunks.push(chunk.subarray(0, Math.max(0, chunk.byteLength - (total - CAPS.decompressedBytes))));
        gunzip.close();
        resolve({ data: Buffer.concat(chunks), truncated: true });
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on("end", () => {
      if (!done) resolve({ data: Buffer.concat(chunks), truncated: false });
    });
    gunzip.on("error", (err) => {
      if (!done) reject(err);
    });
    gunzip.end(gz);
  });
}
