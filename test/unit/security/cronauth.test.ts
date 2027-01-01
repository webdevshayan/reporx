import { describe, it, expect } from "vitest";
import { verifyCronSecret, bearerFromHeader } from "@/server/auth/cronauth";

/**
 * Cron auth (security.md §3.3, §6.7, release-plan M5.4): timing-safe
 * compare, fail-closed on empty, generic 401 bodies handled at the routes.
 */
describe("verifyCronSecret", () => {
  it("accepts the exact secret", () => {
    expect(verifyCronSecret("s3cr3t-value", "s3cr3t-value")).toBe(true);
  });

  it("rejects wrong secrets", () => {
    expect(verifyCronSecret("s3cr3t-value", "wrong-value")).toBe(false);
    expect(verifyCronSecret("s3cr3t-value", "s3cr3t-valuf")).toBe(false);
  });

  it("rejects length mismatches without leaking timing signal", () => {
    expect(verifyCronSecret("s3cr3t-value", "short")).toBe(false);
    expect(verifyCronSecret("s3cr3t-value", "a-very-long-wrong-value-indeed")).toBe(false);
  });

  it("fails closed on empty values", () => {
    expect(verifyCronSecret("", "x")).toBe(false);
    expect(verifyCronSecret("x", "")).toBe(false);
    expect(verifyCronSecret("", "")).toBe(false);
  });
});

describe("bearerFromHeader", () => {
  it("parses Bearer tokens", () => {
    expect(bearerFromHeader("Bearer abc123")).toBe("abc123");
    expect(bearerFromHeader("bearer abc123")).toBe("abc123");
    expect(bearerFromHeader("Bearer   spaced  ")).toBe("spaced");
  });

  it("returns empty for malformed headers", () => {
    expect(bearerFromHeader(null)).toBe("");
    expect(bearerFromHeader("Basic abc")).toBe("");
    expect(bearerFromHeader("Bearer")).toBe("");
    expect(bearerFromHeader("")).toBe("");
  });
});
