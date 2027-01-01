import "server-only";
import { loadManifest, readRootFile } from "../manifest";
import { computeCheckScore } from "@/lib/scoring";
import type { CheckContext, CheckResult } from "../types";

/**
 * license_validity (docs/checks.md §7): an OSS-valid license exists and is
 * recognizable. SPDX allowlist + signature-phrase heuristic.
 */
const SPDX_ALLOWLIST = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "GPL-2.0-only",
  "GPL-3.0-only",
  "LGPL-2.1-only",
  "LGPL-3.0-only",
  "MPL-2.0",
  "AGPL-3.0-only",
  "Unlicense",
  "CC0-1.0",
]);

const SIGNATURES: Array<[RegExp, string]> = [
  [/Permission is hereby granted, free of charge/i, "MIT"],
  [/Apache License\s+Version 2\.0/i, "Apache-2.0"],
  [/GNU GENERAL PUBLIC LICENSE.*Version 2/i, "GPL-2.0-only"],
  [/GNU GENERAL PUBLIC LICENSE.*Version 3/i, "GPL-3.0-only"],
  [/GNU LESSER GENERAL PUBLIC LICENSE.*Version 2\.1/i, "LGPL-2.1-only"],
  [/GNU LESSER GENERAL PUBLIC LICENSE.*Version 3/i, "LGPL-3.0-only"],
  [/Mozilla Public License.*2\.0/i, "MPL-2.0"],
  [/Redistribution and use in source and binary forms/i, "BSD-3-Clause"],
  [/Permission to use, copy, modify, and\/or distribute/i, "ISC"],
  [/This is free and unencumbered software released into the public domain/i, "Unlicense"],
  [/CC0 1\.0 Universal/i, "CC0-1.0"],
];

const LICENSE_FILE_RE = /^(LICENSE|LICENSE\.|COPYING|COPYING\.|LICENCE)/i;

export async function runLicenseValidity(ctx: CheckContext): Promise<CheckResult> {
  const started = Date.now();
  const issues: CheckResult["issues"] = [];
  const notes: string[] = [];

  const candidates = ctx.trees.filter(
    (t) => t.type === "blob" && LICENSE_FILE_RE.test(t.path.split("/").pop() ?? t.path),
  );

  // package.json license field fallback.
  const { pkg } = await loadManifest(ctx);

  if (candidates.length === 0 && !pkg.license) {
    issues.push({
      severity: "high",
      code: "LICENSE_MISSING",
      subject: "no license file",
      message: "No license file and no package.json license field detected.",
    });
    return {
      check_id: "license_validity",
      status: "fail",
      score: computeCheckScore("license_validity", [10]),
      metrics: { file: null, spdx: null, detected_via: "none" },
      issues,
      notes,
      duration_ms: Date.now() - started,
    };
  }

  let detectedVia: "spdx" | "heuristic" | "field" | "none" = "none";
  let spdx: string | null = null;
  let licenseFile: string | null = null;

  // ≤2 fetched files (checks.md §7).
  for (const entry of candidates.slice(0, 2)) {
    const content = await readRootFile(ctx, entry.path);
    if (content === null) continue;
    licenseFile = entry.path;
    const spdxMatch = /SPDX-License-Identifier:\s*([A-Za-z0-9.+-]+)/.exec(content);
    if (spdxMatch) {
      const id = spdxMatch[1] ?? "";
      if (SPDX_ALLOWLIST.has(id)) {
        detectedVia = "spdx";
        spdx = id;
        break;
      }
      // SPDX line present but not on the allowlist → unrecognized.
      detectedVia = "spdx";
      spdx = id;
      notes.push(`spdx_not_in_allowlist:${id}`);
      break;
    }
    for (const [re, id] of SIGNATURES) {
      if (re.test(content)) {
        detectedVia = "heuristic";
        spdx = id ?? null;
        break;
      }
    }
    if (detectedVia === "heuristic") break;
  }

  if (detectedVia === "none" && pkg.license) {
    const field = pkg.license.trim();
    const fieldId = SPDX_ALLOWLIST.has(field) ? field : null;
    if (fieldId) {
      detectedVia = "field";
      spdx = fieldId;
    }
  }

  const metrics = {
    file: licenseFile,
    spdx,
    detected_via: detectedVia,
  };

  if (detectedVia === "none" && (candidates.length > 0 || pkg.license)) {
    issues.push({
      severity: "medium",
      code: "LICENSE_UNRECOGNIZED",
      subject: licenseFile ?? "package.json",
      message: "License file present but its identifier was not recognized.",
    });
    return {
      check_id: "license_validity",
      status: "warn",
      score: computeCheckScore("license_validity", [5]),
      metrics,
      issues,
      notes,
      duration_ms: Date.now() - started,
    };
  }

  return {
    check_id: "license_validity",
    status: "pass",
    score: 100,
    metrics,
    issues,
    notes,
    duration_ms: Date.now() - started,
  };
}
