import { notFound } from "next/navigation";
import { getCurrentSession } from "@/server/auth/session";
import { loadReportData } from "@/lib/report-data";
import { StatusBadge, SeverityBadge, scoreColor } from "@/components/ui/primitives";
import { TrendChart } from "@/components/charts/TrendChart";

/**
 * Report detail page (docs/api.md §2): score, 9-row checks table, safe
 * markdown summary, top issues/wins, trend chart, PDF link. The loader
 * enforces org membership — foreign ids 404 with no existence oracle.
 */
export const dynamic = "force-dynamic";

export default async function ReportDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getCurrentSession();
  if (!session) return null; // layout redirects
  const { id } = await params;
  const data = await loadReportData(id, { accountId: session.accountId });
  if (data === "not_found") notFound();

  return (
    <article className="flex flex-col gap-6">
      <header className="rounded-lg border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900">
              {data.repo.owner}/{data.repo.name}
              {data.repo.isPrivate && <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-500">private</span>}
            </h1>
            <p className="mt-1 text-sm text-slate-500">
              Week of {data.period.start} → {data.period.end} · {data.org.name}
            </p>
          </div>
          <div className="text-right">
            <p className={`text-4xl font-bold ${scoreColor(data.healthScore)}`}>{data.healthScore}</p>
            <p className="text-xs text-slate-500">health score</p>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-3 text-xs">
          <span className="text-slate-500">pdf: {data.pdfStatus}</span>
          <span className="text-slate-500">email: {data.emailStatus}</span>
          <span className="text-slate-500">generated: {data.generatedAt.slice(0, 16).replace("T", " ")} UTC</span>
          {data.pdfStatus === "stored" && data.pdfUrl && (
            <a
              href={`/reports/${data.reportId}/pdf`}
              className="rounded border border-blue-200 bg-blue-50 px-2 py-1 font-medium text-blue-700 hover:bg-blue-100"
            >
              Download PDF
            </a>
          )}
          {(data.pdfStatus === "pending" || data.pdfStatus === "skipped") && (
            <span className="text-slate-400">
              {data.pdfStatus === "pending" ? "PDF pending (job in flight)" : "PDF skipped in this deployment"}
            </span>
          )}
        </div>
      </header>

      <section className="rounded-lg border border-slate-200 bg-white p-6">
        <h2 className="mb-3 text-sm font-semibold text-slate-900">Check results (9)</h2>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
              <th className="py-2 pr-4">check</th>
              <th className="py-2 pr-4">status</th>
              <th className="py-2 pr-4">score</th>
              <th className="py-2 pr-4">headline metric</th>
            </tr>
          </thead>
          <tbody>
            {data.checks.map((row) => (
              <tr key={row.checkId} className="border-b border-slate-100">
                <td className="py-2 pr-4 font-medium text-slate-900">{row.label}</td>
                <td className="py-2 pr-4">
                  <StatusBadge status={row.status} />
                </td>
                <td className={`py-2 pr-4 font-semibold ${scoreColor(row.score)}`}>{row.score}</td>
                <td className="py-2 pr-4 text-slate-500">{row.headlineMetric}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="rounded-lg border border-slate-200 bg-white p-6">
        <h2 className="mb-3 text-sm font-semibold text-slate-900">Summary</h2>
        <div className="flex flex-col gap-2 text-sm text-slate-700">
          {data.summary.map((node, i) => {
            if (node.type === "heading") {
              return (
                <p key={i} className={node.level <= 2 ? "mt-2 font-bold text-slate-900" : "font-semibold text-slate-800"}>
                  {node.spans.map((s) => s.value).join("")}
                </p>
              );
            }
            if (node.type === "bullet") {
              return (
                <p key={i} className="flex gap-2">
                  <span className="text-slate-400">•</span>
                  <span>
                    {node.spans.map((span, j) =>
                      span.kind === "bold" ? (
                        <strong key={j}>{span.value}</strong>
                      ) : span.kind === "code" ? (
                        <code key={j} className="rounded bg-slate-100 px-1 font-mono text-xs">
                          {span.value}
                        </code>
                      ) : (
                        <span key={j}>{span.value}</span>
                      ),
                    )}
                  </span>
                </p>
              );
            }
            if (node.type === "ordered") {
              return (
                <p key={i} className="flex gap-2">
                  <span className="text-slate-400">{node.index}.</span>
                  <span>{node.spans.map((s) => s.value).join("")}</span>
                </p>
              );
            }
            return (
              <p key={i}>
                {node.spans.map((span, j) =>
                  span.kind === "bold" ? (
                    <strong key={j}>{span.value}</strong>
                  ) : span.kind === "code" ? (
                    <code key={j} className="rounded bg-slate-100 px-1 font-mono text-xs">
                      {span.value}
                    </code>
                  ) : (
                    <span key={j}>{span.value}</span>
                  ),
                )}
              </p>
            );
          })}
        </div>
      </section>

      <div className="grid gap-6 md:grid-cols-2">
        <section className="rounded-lg border border-slate-200 bg-white p-6">
          <h2 className="mb-3 text-sm font-semibold text-slate-900">Top issues (≤5)</h2>
          {data.topIssues.length === 0 ? (
            <p className="text-sm text-slate-500">None this week.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {data.topIssues.map((issue, i) => (
                <li key={i} className="flex gap-2 text-sm">
                  <SeverityBadge severity={issue.severity} />
                  <span>
                    <span className="font-medium text-slate-900">{issue.title}</span>
                    <span className="text-slate-500"> — {issue.detail}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-lg border border-slate-200 bg-white p-6">
          <h2 className="mb-3 text-sm font-semibold text-slate-900">Top wins (≤3)</h2>
          {data.topWins.length === 0 ? (
            <p className="text-sm text-slate-500">None this week.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {data.topWins.map((win, i) => (
                <li key={i} className="text-sm">
                  <span className="font-medium text-slate-900">{win.title}</span>
                  <span className="text-slate-500"> — {win.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="rounded-lg border border-slate-200 bg-white p-6">
        <h2 className="mb-3 text-sm font-semibold text-slate-900">Trend (last 8 weekly scores)</h2>
        <TrendChart points={data.trend} />
      </section>
    </article>
  );
}
