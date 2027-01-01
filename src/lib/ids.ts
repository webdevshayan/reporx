/**
 * Random id helpers: org_/repo_/rpt_/job_ + 16-hex (docs/data-model.md §4).
 * Non-sequential — part of the IDOR defense (security.md §6.1).
 */
const HEX = "0123456789abcdef";

function randomHex(len: number): string {
  const bytes = new Uint8Array(len);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) {
    const byte = bytes[i];
    out += byte === undefined ? "0" : HEX.charAt(byte % 16);
  }
  return out;
}

export function hexId(prefix: string): string {
  return `${prefix}${randomHex(16)}`;
}
