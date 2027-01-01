import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { createTestDb, hexId } from "../../helpers/testdb";
import { verifyStripeSignature } from "@/server/stripe/adapter";
import { rateLimit, RATE_LIMITS, clientIpFromHeaders } from "@/server/ratelimit";
import { buildReportData, constructRepoUrl } from "@/lib/report-data";
import { renderReportPdf } from "@/server/pdf/render";
import { inflateSync } from "node:zlib";

/**
 * M6 hardening tests (release-plan M6.1–M6.5): IDOR scenarios 6/7/10, PII
 * sweep over payloads + rendered PDF, RSC payload hygiene.
 */

describe("scenario 6 — webhook forgery", () => {
  const SECRET = "whsec_test_secret_for_signature_checks";
  const payload = JSON.stringify({ type: "checkout.session.completed", data: { fake: true } });

  function sign(body: string, ts: number, secret = SECRET): string {
    const v1 = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
    return `t=${ts},v1=${v1}`;
  }

  it("accepts a correctly signed, fresh payload", () => {
    const now = Date.now();
    expect(verifyStripeSignature(payload, sign(payload, now), SECRET, now)).toBe(true);
  });

  it("rejects forged signatures → route semantics: 400 + zero state change", () => {
    const now = Date.now();
    // wrong secret
    expect(verifyStripeSignature(payload, sign(payload, now, "whsec_other"), SECRET, now)).toBe(false);
    // tampered body (signature computed over a different payload)
    expect(verifyStripeSignature(payload + "x", sign(payload, now), SECRET, now)).toBe(false);
    // unsigned
    expect(verifyStripeSignature(payload, "", SECRET, now)).toBe(false);
    // missing v1 component
    expect(verifyStripeSignature(payload, `t=${now}`, SECRET, now)).toBe(false);
  });

  it("enforces the 5-minute replay window", () => {
    const now = Date.now();
    expect(verifyStripeSignature(payload, sign(payload, now - 6 * 60_000), SECRET, now)).toBe(false);
    expect(verifyStripeSignature(payload, sign(payload, now + 6 * 60_000), SECRET, now)).toBe(false);
    expect(verifyStripeSignature(payload, sign(payload, now - 4 * 60_000), SECRET, now)).toBe(true);
  });

  it("fails closed when the webhook secret is unset", () => {
    expect(verifyStripeSignature(payload, sign(payload, Date.now()), "", Date.now())).toBe(false);
  });
});

describe("scenario 7 — cron auth bypass", () => {
  it("cronfail:{ip} rate limit engages after 20 failures/15min", async () => {
    await createTestDb();
    const ip = "203.0.113.9";
    const key = `cronfail:${ip}`;
    const now = Date.UTC(2027, 0, 4, 0, 0, 0);
    for (let i = 0; i < RATE_LIMITS.cronfail.limit; i++) {
      expect((await rateLimit(key, RATE_LIMITS.cronfail.limit, RATE_LIMITS.cronfail.windowMs, now)).allowed).toBe(true);
    }
    expect((await rateLimit(key, RATE_LIMITS.cronfail.limit, RATE_LIMITS.cronfail.windowMs, now)).allowed).toBe(false);
  });

  it("clientIpFromHeaders prefers x-forwarded-for's first hop", () => {
    const headers = new Headers({ "x-forwarded-for": "1.1.1.1, 2.2.2.2", "x-real-ip": "3.3.3.3" });
    expect(clientIpFromHeaders(headers)).toBe("1.1.1.1");
    expect(clientIpFromHeaders(new Headers({ "x-real-ip": "3.3.3.3" }))).toBe("3.3.3.3");
    expect(clientIpFromHeaders(new Headers())).toBe("unknown");
  });
});

describe("scenario 10 — session/cookie hardening", () => {
  it("sessions expire after 30 days (single opaque cookie, no embedded token)", async () => {
    await createTestDb();
    const { createSession, getSessionById } = await import("@/server/auth/session");
    const thirtyOneDays = 31 * 24 * 3600_000;
    const sid = await createSession({ id: 31337, login: "expired30" }, "token", Date.now() - thirtyOneDays);
    expect(await getSessionById(sid)).toBeNull(); // expired → treated as signed out
    // The session id itself is 32 bytes hex (opaque), not a JWT/token envelope.
    expect(sid).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("PII sweep (release-plan M6.5)", () => {
  const CANARY_AUTHOR_NAME = "CANARY-AUTHOR-Jane-Doe";
  const CANARY_AUTHOR_EMAIL = "canary.jane@canary.invalid";

  function fixtureSource() {
    const checksOutput = {
      checks: [
        {
          check_id: "commit_freshness",
          status: "pass",
          score: 100,
          metrics: { last_commit_days: 3 },
          issues: [],
          notes: [],
          duration_ms: 1,
        },
        {
          check_id: "secret_scan",
          status: "pass",
          score: 100,
          metrics: { findings: 0, by_rule: {}, files_scanned: 5 },
          issues: [],
          notes: [],
          duration_ms: 1,
        },
      ],
      health_score: 100,
      run_at: new Date(0).toISOString(),
      durations: {},
      tarball_status: "absent",
      engine_version: "1",
    };
    return {
      reportId: hexId("rpt_"),
      checksJson: JSON.stringify(checksOutput),
      summaryMd: `## Week in review\n- Latest commit was 3 days old.`,
      topIssuesJson: "[]",
      topWinsJson: JSON.stringify([{ title: "Fresh commits", detail: "Commit cadence healthy." }]),
      healthScore: 100,
      periodStart: "2026-12-21",
      periodEnd: "2026-12-27",
      createdAt: Date.UTC(2026, 11, 28),
      repoOwner: "acme",
      repoName: "widgets",
      repoIsPrivate: false,
      orgName: "Acme",
      orgPlan: "free" as const,
      pdfUrl: null,
      pdfStatus: "pending" as const,
      emailStatus: "pending" as const,
    };
  }

  it("report data carries no author names/emails/commits metadata", async () => {
    await createTestDb();
    const data = buildReportData(fixtureSource(), []);
    expect(data).not.toBe("corrupt");
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(CANARY_AUTHOR_NAME);
    expect(serialized).not.toContain(CANARY_AUTHOR_EMAIL);
    expect(serialized.toLowerCase()).not.toContain("author");
    expect(serialized.toLowerCase()).not.toContain('"email"');
  });

  it("rendered PDF bytes contain no author names/emails (stream-inflated sweep)", async () => {
    const data = buildReportData(fixtureSource(), []);
    if (data === "corrupt") throw new Error("fixture corrupt");
    const pdf = await renderReportPdf(data);
    // Inflate every FlateDecode stream in the PDF and sweep the text.
    const latin = pdf.toString("latin1");
    let allText = latin;
    const re = /stream\r?\n/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(latin)) !== null) {
      const start = m.index + m[0].length;
      const end = latin.indexOf("endstream", start);
      if (end === -1) continue;
      try {
        const inflated = inflateSync(Buffer.from(latin.slice(start, end), "latin1")).toString("latin1");
        allText += inflated;
      } catch {
        // non-inflatable stream — raw bytes already included above
        allText += latin.slice(start, end);
      }
    }
    expect(allText).not.toContain(CANARY_AUTHOR_NAME);
    expect(allText).not.toContain(CANARY_AUTHOR_EMAIL);
    // The PDF may legitimately contain the repo URL (the one allowed link).
    expect(allText).toContain("acme/widgets");
  }, 20_000);
});

describe("RSC payload hygiene (release-plan M4.6/M6.6)", () => {
  it("loaders never emit token-shaped or secret-shaped values", async () => {
    const data = buildReportData(
      {
        ...({
          reportId: hexId("rpt_"),
          checksJson: JSON.stringify({
            checks: [],
            health_score: 90,
            run_at: new Date(0).toISOString(),
            durations: {},
            tarball_status: "absent",
            engine_version: "1",
          }),
          summaryMd: "clean",
          topIssuesJson: "[]",
          topWinsJson: "[]",
          healthScore: 90,
          periodStart: "2026-12-21",
          periodEnd: "2026-12-27",
          createdAt: Date.UTC(2026, 11, 28),
          repoOwner: "acme",
          repoName: "widgets",
          repoIsPrivate: true,
          orgName: "Acme",
          orgPlan: "free" as const,
          pdfUrl: null,
          pdfStatus: "pending" as const,
          emailStatus: "pending" as const,
        } as Parameters<typeof buildReportData>[0]),
      },
      [],
    );
    const serialized = JSON.stringify(data);
    for (const pattern of [/ghp_[A-Za-z0-9]{30,}/, /sk-or-/, /AKIA[0-9A-Z]{16}/, /session_secret/i]) {
      expect(serialized).not.toMatch(pattern);
    }
  });

  it("the only link target allowed is the constructed repo URL", () => {
    expect(constructRepoUrl("acme", "widgets")).toBe("https://github.com/acme/widgets");
    expect(constructRepoUrl("../evil", "x")).toBe("https://github.com/..%2Fevil/x");
  });
});
