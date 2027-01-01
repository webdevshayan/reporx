import { describe, it, expect, vi } from "vitest";
import { DryRunSender, dryRunBodyForTests } from "@/server/email/dry-run";
import { ResendSender } from "@/server/email/resend";
import { getEmailSender } from "@/server/email";
import { renderEmailBody } from "@/server/email/contract";
import type { SendReportEmailInput } from "@/server/email/contract";

/**
 * EmailSender contract tests (docs/api.md §5, release-plan M5.5): both
 * senders covered by the same input contract; DryRun makes ZERO network
 * calls; no PII beyond the recipient domain in logs.
 */

function makeInput(overrides: Partial<SendReportEmailInput> = {}): SendReportEmailInput {
  return {
    to: "owner@example.com",
    repoName: "acme/widgets",
    periodLabel: "2026-12-21 → 2026-12-27",
    healthScore: 82,
    topIssues: [{ title: "minimist@1.2.2 advisory" }],
    pdfAttachment: { name: "reporx-2026-12-21.pdf", base64: "JVBERi0xLjQK" },
    reportUrl: "/dashboard/reports/rpt_x",
    ...overrides,
  };
}

describe("DryRunSender (active mode — RESEND_API_KEY absent)", () => {
  it("makes zero network calls and returns dry-run with a structured log", async () => {
    const sender = new DryRunSender();
    const spy = vi.spyOn(globalThis, "fetch");
    const result = await sender.send(makeInput());
    expect(result.status).toBe("dry-run");
    if (result.status === "dry-run") {
      const log = JSON.parse(result.log) as Record<string, unknown>;
      expect(log.event).toBe("email_dry_run");
      expect(log.to_domain_only).toBe("example.com");
      expect(log.repo).toBe("acme/widgets");
      expect(result.log).not.toContain("owner@example.com"); // no full address
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("email body carries titles only — no findings detail (api.md §5)", () => {
    const body = dryRunBodyForTests(makeInput());
    expect(body).toContain("minimist@1.2.2 advisory");
    expect(body).not.toContain("secret");
    expect(body).toContain("82/100");
    expect(body).toContain("/dashboard/reports/rpt_x");
  });

  it("handles null attachments honestly", () => {
    const body = dryRunBodyForTests(makeInput({ pdfAttachment: null }));
    expect(body).toContain("not available");
  });

  it("getEmailSender() selects DryRun when RESEND_API_KEY is unset", () => {
    const original = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    expect(getEmailSender().name).toBe("dry-run");
    process.env.RESEND_API_KEY = "re_test_dummy_key_for_selection_only";
    expect(getEmailSender().name).toBe("resend");
    if (original === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = original;
  });
});

describe("ResendSender (shipped, unexercised in production)", () => {
  it("posts the contract payload to Resend with attachment", async () => {
    let capturedBody: unknown = null;
    const sender = new ResendSender(
      (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ id: "email-123" }), { status: 200 });
      }) as typeof fetch,
      "re_key_injected",
    );
    const result = await sender.send(makeInput());
    expect(result).toEqual({ status: "sent", providerRef: "email-123" });
    const body = capturedBody as { from: string; to: string[]; attachments?: Array<{ filename: string }> };
    expect(body.to).toEqual(["owner@example.com"]);
    expect(body.attachments?.[0]?.filename).toBe("reporx-2026-12-21.pdf");
  });

  it("maps HTTP failure to failed status", async () => {
    const sender = new ResendSender(
      (async () => new Response("nope", { status: 422 })) as typeof fetch,
      "re_key_injected",
    );
    const result = await sender.send(makeInput());
    expect(result).toEqual({ status: "failed", error: "resend_http_422" });
  });

  it("renderEmailBody is plain text — hostile input stays literal, unrendered", () => {
    const body = renderEmailBody(makeInput({ repoName: "<script>x</script>" }));
    // Plain-text body: the string appears verbatim, never as rendered markup.
    expect(body).toContain("<script>x</script>");
    expect(body).not.toContain("<html");
    expect(body).not.toContain("<body");
  });
});
