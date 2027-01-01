import { describe, it, expect, beforeAll } from "vitest";
import { createTestDb, seedOrg, seedRepo, hexId } from "../helpers/testdb";
import type { TestDb } from "../helpers/testdb";

/**
 * M1 smoke: schema boots, seeds work, uniqueness constraints hold, cascade
 * deletes work. The full engine suites live in test/unit/checks/ etc.
 */
let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});

describe("schema + ensureSchema", () => {
  it("creates all seven tables", async () => {
    const rows = await db.rawSql<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`,
    );
    const names = rows.map((r) => String(r.name));
    for (const t of [
      "orgs",
      "repos",
      "reports",
      "report_jobs",
      "subscriptions",
      "sessions",
      "rate_limits",
    ]) {
      expect(names).toContain(t);
    }
  });

  it("seeds an org + repo and subscribes the org to free/none", async () => {
    const orgId = await seedOrg(db, { name: "Acme", ownerAccountId: 1001 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "widgets" });
    expect(orgId).toMatch(/^org_[0-9a-f]{16}$/);
    expect(repoId).toMatch(/^repo_[0-9a-f]{16}$/);
    const subs = await db.rawSql<{ plan: string; status: string }>(
      `SELECT plan, status FROM subscriptions WHERE org_id = ?`,
      [orgId],
    );
    expect(subs).toHaveLength(1);
    expect(subs[0]).toEqual({ plan: "free", status: "none" });
  });

  it("rejects a duplicate (org, owner, name) repo row", async () => {
    const orgId = await seedOrg(db, { name: "DupOrg", ownerAccountId: 1002 });
    await seedRepo(db, orgId, { ghOwner: "acme", ghName: "widgets" });
    await expect(
      db.rawSql(
        `INSERT INTO repos (id, org_id, gh_owner, gh_name, default_branch, added_at) VALUES (?, ?, ?, ?, 'main', ?)`,
        [hexId("repo_"), orgId, "acme", "widgets", Date.now()],
      ),
    ).rejects.toThrow();
  });

  it("cascades repo deletion to reports (jobs are intentionally not FK-bound per data-model.md §3)", async () => {
    const orgId = await seedOrg(db, { name: "CascadeOrg", ownerAccountId: 1003 });
    const repoId = await seedRepo(db, orgId, { ghOwner: "acme", ghName: "boom" });
    const now = Date.now();
    await db.rawSql(
      `INSERT INTO reports (id, repo_id, period_start, period_end, checks_json, summary_md, health_score, created_at)
       VALUES (?, ?, '2026-12-21', '2026-12-27', '{}', 's', 90, ?)`,
      [hexId("rpt_"), repoId, now],
    );
    await db.rawSql(
      `INSERT INTO report_jobs (id, org_id, repo_id, period_start, kind, status, run_at, created_at)
       VALUES (?, ?, ?, '2026-12-21', 'weekly', 'pending', ?, ?)`,
      [hexId("job_"), orgId, repoId, now, now],
    );
    await db.rawSql(`DELETE FROM repos WHERE id = ?`, [repoId]);
    const reports = await db.rawSql(`SELECT id FROM reports WHERE repo_id = ?`, [repoId]);
    const jobs = await db.rawSql(`SELECT id FROM report_jobs WHERE repo_id = ?`, [repoId]);
    expect(reports).toHaveLength(0);
    // report_jobs carries no FK in the spec sketch; the runner handles
    // missing-repo jobs by skipping with a note (pipeline orchestrator).
    expect(jobs).toHaveLength(1);
  });
});
