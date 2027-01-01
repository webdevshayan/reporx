import { describe, it, expect } from "vitest";
import { runSecretScan } from "@/server/checks/checks/secret-scan";
import { shannonEntropy } from "@/server/checks/checks/secret-scan";
import { buildCheckContext, textTarball } from "../../helpers/mock-github";
import type { SecretFinding } from "@/server/checks/types";

/**
 * secret_scan tests (docs/checks.md §9 + security.md §8): redaction is the
 * hard rule — serialized output contains zero matched values.
 *
 * Plant credentials are synthetic and composed from fragments so this file
 * itself never contains a token-shaped literal (scripts/scan-secrets.mjs
 * scans every tracked file).
 */

const CANARY_AWS = ["AKIA", "1234567890ABCDEF12"].join("");
const CANARY_GITHUB = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const CANARY_STRIPE = ["sk_live_", "abcdefghijklmnopqrs"].join("");
const CANARY_PEM_HEADER = ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ");
const CANARY_HIGH_ENTROPY = "8f3a9b2c7d1e5f6a9b8c7d3e2f1a4b5c6d8e9f0a1b2c3d4e";

describe("secret_scan redaction", () => {
  it("finds a planted AWS key and reports rule_id @ path @ count only", async () => {
    const tarball = textTarball({
      "src/config.ts": `const awsKey = "${CANARY_AWS}";\n`,
    });
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    expect(result.status).toBe("fail");
    expect(result.metrics.findings).toBe(1);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.subject).toBe("aws_access_key @ src/config.ts");
    // The serialized check output contains ZERO occurrences of the value.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(CANARY_AWS);
    expect(serialized).not.toContain("1234567890ABCDEF12");
  });

  it("serializes zero secret values across all rules and files", async () => {
    const tarball = textTarball({
      "src/a.ts": `const k = "${CANARY_AWS}";\n`,
      "src/b.ts": `const t = "${CANARY_GITHUB}";\nconst s = "${CANARY_STRIPE}";\n`,
      ".env": `SECRET_TOKEN=${CANARY_HIGH_ENTROPY}\n`,
      "certs/id_rsa": `${CANARY_PEM_HEADER}\nCANARY-BLOCK\n-----END RSA PRIVATE KEY-----\n`,
    });
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    const serialized = JSON.stringify(result);
    for (const canary of [
      CANARY_AWS,
      CANARY_GITHUB,
      CANARY_STRIPE,
      CANARY_HIGH_ENTROPY,
      "CANARY-BLOCK",
    ]) {
      expect(serialized).not.toContain(canary);
    }
    expect(result.metrics.findings).toBe(4);
    expect(Object.keys(result.metrics.by_rule ?? {}).sort()).toEqual(
      ["aws_access_key", "github_token", "generic_secret_assign", "private_key_block"].sort(),
    );
    // rows capped at 10
    expect(result.issues.filter((i) => i.code === "SECRET_FOUND").length).toBeLessThanOrEqual(10);
  });

  it("never reports placeholder-shaped values (checks.md §9)", async () => {
    const tarball = textTarball({
      "src/config.ts": [
        `const key1 = "${["AKIA", "xxxxxxxxxxxxxxxx"].join("")}";`,
        `const api_key = "YOUR_API_KEY_HERE_PLACEHOLDER";`,
        `const token = "<your-token>";`,
        `const secret = "changeme-changeme-changeme";`,
      ].join("\n"),
    });
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    expect(result.status).toBe("pass");
    expect(result.metrics.findings).toBe(0);
  });

  it("generic_secret_assign requires entropy >= 3.5 and length >= 20", async () => {
    const tarball = textTarball({
      "src/low.ts": `const password = "aaaaaaaaaaaaaaaaaaaaaaaaaaaa";\n`, // low entropy
      "src/high.ts": `const secret = "${CANARY_HIGH_ENTROPY}";\n`, // high entropy
    });
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.findings).toBe(1);
    expect(result.metrics.by_rule).toMatchObject({ generic_secret_assign: 1 });
  });

  it("generic rule matches case-insensitively (SECRET_TOKEN=, Api_Key:)", async () => {
    const tarball = textTarball({
      ".env": `SECRET_TOKEN=${CANARY_HIGH_ENTROPY}\n`,
      "src/other.ts": `const Api_Key = "${CANARY_HIGH_ENTROPY}";\n`,
    });
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.findings).toBe(2);
  });

  it("gcp_service_account only matches .json files", async () => {
    const tarball = textTarball({
      "service.json": `{"type": "service_account", "project_id": "x"}\n`,
      "src/typed.ts": `const t = { type: "service_account" };\n`,
    });
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.findings).toBe(1);
    expect(result.issues[0]?.subject).toBe("gcp_service_account @ service.json");
  });

  it("caps payload rows at 10 while metrics.findings stays exact", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 15; i++) {
      files[`src/file${i}.ts`] = `const key = "${CANARY_AWS}";\n`;
    }
    const tarball = textTarball(files);
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.findings).toBe(15);
    expect(result.metrics.files_scanned).toBe(15);
    const foundRows = result.issues.filter((i) => i.code === "SECRET_FOUND");
    expect(foundRows).toHaveLength(10);
    expect(result.issues.filter((i) => i.code === "SECRET_FOUND_MORE")).toHaveLength(1);
    expect(result.issues.filter((i) => i.code === "SECRET_FOUND_MORE")[0]?.subject).toBe("5 more files");
  });

  it("deduplicates per (rule, file) group", async () => {
    const tarball = textTarball({
      "src/dup.ts": [
        `const k1 = "${CANARY_AWS}";`,
        `const k2 = "${CANARY_AWS}";`,
        `const k3 = "${CANARY_AWS}";`,
      ].join("\n"),
    });
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball }));
    expect(result.metrics.findings).toBe(3);
    expect(result.issues.filter((i) => i.code === "SECRET_FOUND")).toHaveLength(1);
    expect(result.issues[0]?.subject).toBe("aws_access_key @ src/dup.ts");
  });

  it("skips honestly when the tarball is unavailable", async () => {
    const result = await runSecretScan(buildCheckContext({ trees: [], tarball: null }));
    expect(result.status).toBe("skipped");
    expect(result.notes).toContain("tarball_unavailable");
  });

  it("type-level guard: SecretFinding structurally has no value/snippet fields", async () => {
    // The compile-time guard lives in src/server/checks/checks/secret-scan.ts
    // (SECRET_ACCUMULATOR_HAS_NO_VALUE_FIELDS). This runtime mirror keeps the
    // contract visible in the suite output.
    const sample: SecretFinding = { ruleId: "aws_access_key", path: "src/a.ts", count: 2 };
    const keys = Object.keys(sample);
    for (const forbidden of ["value", "snippet", "match", "content", "line", "lineNumber", "context"]) {
      expect(keys).not.toContain(forbidden);
    }
  });
});

describe("shannon entropy", () => {
  it("scores repetitive strings low and mixed strings high", () => {
    expect(shannonEntropy("aaaaaaaaaa")).toBe(0);
    expect(shannonEntropy("8f3a9b2c7d1e5f6a")).toBeGreaterThan(3.5);
    expect(shannonEntropy("")).toBe(0);
  });
});
