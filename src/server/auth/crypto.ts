import "server-only";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { requireEnv } from "@/lib/env";

/**
 * GitHub-token encryption at rest (docs/security.md §3.1): AES-256-GCM,
 * key derived from SESSION_SECRET via scrypt with a per-session salt.
 * Decryption happens only inside server/auth + server/github paths.
 */
const SCRYPT_KEYLEN = 32;
const SCRYPT_COST = 16384; // N=2^14

function deriveKey(secret: string, salt: Buffer): Buffer {
  return scryptSync(secret, salt, SCRYPT_KEYLEN, { N: SCRYPT_COST, r: 8, p: 1 });
}

/** Format: v1.<salt b64>.<iv b64>.<ciphertext b64>.<tag b64> */
export function encryptSecret(plainText: string): string {
  const secret = requireEnv("SESSION_SECRET");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(secret, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    "v1",
    salt.toString("base64"),
    iv.toString("base64"),
    ciphertext.toString("base64"),
    tag.toString("base64"),
  ].join(".");
}

export function decryptSecret(encoded: string): string {
  const secret = requireEnv("SESSION_SECRET");
  const parts = encoded.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") {
    throw new Error("malformed ciphertext envelope");
  }
  const salt = Buffer.from(parts[1] ?? "", "base64");
  const iv = Buffer.from(parts[2] ?? "", "base64");
  const ciphertext = Buffer.from(parts[3] ?? "", "base64");
  const tag = Buffer.from(parts[4] ?? "", "base64");
  const key = deriveKey(secret, salt);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
