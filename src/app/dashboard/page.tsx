import Link from "next/link";
import { getCurrentSession } from "@/server/auth/session";
import { loadDashboardData, FAILURE_COPY } from "@/lib/dashboard-data";
import { AutoRefresh } from "@/components/dashboard/AutoRefresh";
import { addRepo, createOrg, removeRepo, runReportNow } from "@/server/actions/orgs";
import { ActionForm } from "@/components/forms/ActionForm";
import { scoreColor } from "@/components/ui/primitives";

export const dynamic = "force-dynamic";
// The run-now action drains in-request; give the page route headroom to match.
export const maxDuration = 60;

export default async function DashboardPage() {
  const session = await getCurrentSession();
  if (!session) return null; // layout redirects
  const data = await loadDashboardData({ accountId: session.accountId, login: session.login });

  const anyActiveJob = data.orgs.some((org) => org.repos.some((repo) => repo.activeJob));

  return (
    <div className="flex flex-col gap-8">
      {anyActiveJob && <AutoRefresh />}
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-slate-900">Workspaces</h1>
        <div className="w-72">
          <ActionForm
            action={createOrg}
            fields={[{ name: "name", placeholder: "New workspace name", label: "Create workspace", required: true }]}
            submitLabel="Create"
          />
        </div>
      </div>

      {data.orgs.length === 0 && (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white p-8 text-center text-slate-500">
          No workspaces yet — create one above to start adding repositories.
        </p>
      )}

      {data.orgs.map((org) => (
        <section key={org.id} className="rounded-lg border border-slate-200 bg-white p-6">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">{org.name}</h2>
              <p className="text-xs text-slate-500">
                plan: {org.plan} · {org.repos.filter((r) => !r.removed).length}/{org.repoLimit} repos
                {org.deadJobs > 0 && <span className="ml-2 font-medium text-red-600">{org.deadJobs} dead job(s)</span>}
              </p>
              {org.deadJobs > 0 && org.deadJobError && (
                <p className="mt-1 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                  {FAILURE_COPY[org.deadJobError] ?? `A report job failed permanently (${org.deadJobError}).`}
                </p>
              )}
            </div>
          </div>

          <div className="mb-4">
            <ActionForm
              action={addRepo}
              hiddenFields={{ orgId: org.id }}
              fields={[
                { name: "ghOwner", placeholder: "owner", label: "GitHub owner", required: true },
                { name: "ghName", placeholder: "repository", label: "Repository", required: true },
              ]}
              submitLabel="Add repo"
            />
          </div>

          {org.repos.length === 0 ? (
            <p className="text-sm text-slate-500">No repositories yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
                  <th className="py-2 pr-4">repository</th>
                  <th className="py-2 pr-4">branch</th>
                  <th className="py-2 pr-4">latest score</th>
                  <th className="py-2 pr-4">period</th>
                  <th className="py-2 pr-4">pdf</th>
                  <th className="py-2 pr-4">email</th>
                  <th className="py-2 pr-4">job</th>
                  <th className="py-2 pr-4">actions</th>
                </tr>
              </thead>
              <tbody>
                {org.repos.map((repo) => (
                  <tr key={repo.id} className={`border-b border-slate-100 ${repo.removed ? "opacity-50" : ""}`}>
                    <td className="py-2 pr-4 font-medium text-slate-900">
                      {repo.ghOwner}/{repo.ghName}
                      {repo.isPrivate && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">private</span>}
                      {repo.removed && <span className="ml-2 rounded bg-red-50 px-1.5 py-0.5 text-[10px] text-red-500">removed</span>}
                    </td>
                    <td className="py-2 pr-4 text-slate-500">{repo.defaultBranch}</td>
                    <td className="py-2 pr-4">
                      {repo.latestReport ? (
                        <Link
                          href={`/dashboard/reports/${repo.latestReport.id}`}
                          className={`font-semibold hover:underline ${scoreColor(repo.latestReport.healthScore)}`}
                        >
                          {repo.latestReport.healthScore}/100
                        </Link>
                      ) : (
                        <span className="text-slate-400">no report yet</span>
                      )}
                    </td>
                    <td className="py-2 pr-4 text-slate-500">
                      {repo.latestReport ? `${repo.latestReport.periodStart} → ${repo.latestReport.periodEnd}` : "—"}
                    </td>
                    <td className="py-2 pr-4 text-xs text-slate-500">{repo.latestReport?.pdfStatus ?? "—"}</td>
                    <td className="py-2 pr-4 text-xs text-slate-500">{repo.latestReport?.emailStatus ?? "—"}</td>
                    <td className="py-2 pr-4 text-xs">
                      {repo.activeJob ? (
                        <span className="inline-flex items-center gap-1.5 text-blue-600">
                          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-blue-500" />
                          queued/running
                        </span>
                      ) : (
                        <span className="text-slate-300">—</span>
                      )}
                    </td>
                    <td className="py-2 pr-4">
                      {!repo.removed && (
                        <div className="flex gap-2">
                          <ActionForm
                            action={runReportNow}
                            hiddenFields={{ repoId: repo.id }}
                            submitLabel="Run now"
                            buttonClassName="rounded border border-blue-200 bg-blue-50 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100"
                          />
                          <ActionForm
                            action={removeRepo}
                            hiddenFields={{ repoId: repo.id }}
                            submitLabel="Remove"
                            confirm={`Remove ${repo.ghOwner}/${repo.ghName} from ${org.name}? Report history is retained.`}
                            buttonClassName="rounded border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
                          />
                        </div>
                      )}
                      {repo.removed && (
                        <span className="text-xs text-slate-400">{repo.reportCount} archived report(s)</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      ))}
    </div>
  );
}
