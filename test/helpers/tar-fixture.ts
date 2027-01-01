import { gzipSync } from "node:zlib";

/**
 * Real tar.gz fixture builder for check-engine tests: constructs ustar
 * archives byte-by-byte (512-byte headers + data + padding), then gzips.
 */
function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 99), 0, Math.min(name.length, 99), "utf8");
  header.write("0000644", 100, 8, "ascii"); // mode
  header.write("0000000", 108, 8, "ascii"); // uid
  header.write("0000000", 116, 8, "ascii"); // gid
  header.write(content.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write("0", 156, 1, "ascii"); // typeflag: regular file
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("        ", 148, 8, "ascii"); // checksum placeholder
  let sum = 0;
  for (const b of header) sum += b;
  header.write("0" + sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding]);
}

function tarDir(name: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 99), 0, Math.min(name.length, 99), "utf8");
  header.write("0000755", 100, 8, "ascii");
  header.write("0000000", 108, 8, "ascii");
  header.write("0000000", 116, 8, "ascii");
  header.write("00000000000\0", 124, 12, "ascii");
  header.write("5", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("        ", 148, 8, "ascii");
  let sum = 0;
  for (const b of header) sum += b;
  header.write("0" + sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

export function buildTar(files: Record<string, string | Buffer>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const buf = typeof content === "string" ? Buffer.from(content) : content;
    if (name.endsWith("/")) {
      parts.push(tarDir(name));
    } else {
      parts.push(tarEntry(name, buf));
    }
  }
  parts.push(Buffer.alloc(1024)); // end-of-archive marker
  return Buffer.concat(parts);
}

export function buildTarGz(files: Record<string, string | Buffer>): Buffer {
  return gzipSync(buildTar(files));
}
