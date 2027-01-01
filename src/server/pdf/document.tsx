import "server-only";
import React from "react";
import { Document, Page, Text, View, StyleSheet, Link } from "@react-pdf/renderer";
import type { InlineSpan, MarkdownNode } from "@/lib/markdown";
import type { ReportData } from "@/lib/report-data";
import type { Severity, CheckStatus } from "@/server/checks/types";

/**
 * ReportPdf (docs/pdf.md §2): A4, declarative <Document><Page><View><Text>
 * only. Built-in Helvetica family — no remote fonts, no user font paths.
 * Colors come from the fixed STYLE palette driven by enums; severity badge
 * text is one of the four enum values (exhaustive map — TS-checked).
 * No images. The single link is the constructed repo URL — LLM text never
 * supplies link targets.
 */

const STATUS_COLORS: Record<CheckStatus, string> = {
  pass: "#16a34a",
  warn: "#d97706",
  fail: "#dc2626",
  error: "#64748b",
  skipped: "#94a3b8",
};

const SEVERITY_COLORS: Record<Severity, string> = {
  critical: "#dc2626",
  high: "#ea580c",
  medium: "#d97706",
  low: "#65a30d",
};

const SLATE = "#0f172a";
const MUTED = "#64748b";
const BORDER = "#e2e8f0";
const ACCENT = "#2563eb";

const styles = StyleSheet.create({
  page: {
    padding: 40,
    fontFamily: "Helvetica",
    fontSize: 10,
    color: SLATE,
  },
  headerBand: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    borderBottomWidth: 2,
    borderBottomColor: ACCENT,
    paddingBottom: 8,
    marginBottom: 14,
  },
  brand: { fontSize: 11, fontFamily: "Helvetica-Bold", color: ACCENT },
  repoLine: { fontSize: 9, color: MUTED },
  weekLine: { fontSize: 14, fontFamily: "Helvetica-Bold", marginBottom: 12 },
  scoreRow: { flexDirection: "row", gap: 16, marginBottom: 16 },
  scoreBox: {
    width: 110,
    borderWidth: 1,
    borderColor: BORDER,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 14,
  },
  scoreNumber: { fontSize: 34, fontFamily: "Helvetica-Bold", color: ACCENT },
  scoreLabel: { fontSize: 8, color: MUTED, marginTop: 4 },
  checksTable: { flexGrow: 1, maxWidth: 360 },
  tableHeader: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: SLATE,
    paddingBottom: 3,
    marginBottom: 2,
  },
  row: { flexDirection: "row", paddingVertical: 3, borderBottomWidth: 0.5, borderBottomColor: BORDER, wrap: false },
  colCheck: { width: 150 },
  colStatus: { width: 42 },
  colScore: { width: 32, textAlign: "right" },
  colMetric: { flexGrow: 1, paddingLeft: 6, color: MUTED },
  sectionTitle: { fontSize: 12, fontFamily: "Helvetica-Bold", marginTop: 14, marginBottom: 6 },
  summaryBody: { fontSize: 10, lineHeight: 1.5 },
  columns: { flexDirection: "row", gap: 20, marginTop: 4 },
  colHalf: { width: "50%" },
  issueRow: { flexDirection: "row", marginBottom: 4, wrap: false },
  severityBadge: { fontSize: 7, fontFamily: "Helvetica-Bold", color: "#ffffff", backgroundColor: "#0000", padding: 2, marginRight: 4 },
  issueText: { flex: 1, fontSize: 8.5 },
  trendRow: { flexDirection: "row", alignItems: "flex-end", gap: 4, height: 40, marginTop: 6 },
  trendLabel: { fontSize: 7, color: MUTED },
  footer: {
    position: "absolute",
    bottom: 24,
    left: 40,
    right: 40,
    flexDirection: "row",
    justifyContent: "space-between",
    fontSize: 7.5,
    color: MUTED,
    borderTopWidth: 0.5,
    borderTopColor: BORDER,
    paddingTop: 6,
  },
  link: { color: ACCENT, textDecoration: "none" },
});

function SeverityBadge({ severity }: { severity: Severity }) {
  const color = SEVERITY_COLORS[severity]; // exhaustive: TS-checked against Severity
  return (
    <Text style={[styles.severityBadge, { backgroundColor: color }]}>
      {severity.toUpperCase()}
    </Text>
  );
}

function Spans({ spans }: { spans: InlineSpan[] }) {
  return (
    <>
      {spans.map((span, i) => {
        if (span.kind === "bold") {
          return (
            <Text key={i} style={{ fontFamily: "Helvetica-Bold" }}>
              {span.value}
            </Text>
          );
        }
        if (span.kind === "code") {
          return (
            <Text key={i} style={{ fontFamily: "Courier" }}>
              {span.value}
            </Text>
          );
        }
        return <Text key={i}>{span.value}</Text>;
      })}
    </>
  );
}

function SummaryNodes({ nodes }: { nodes: MarkdownNode[] }) {
  return (
    <View style={styles.summaryBody}>
      {nodes.map((node, i) => {
        switch (node.type) {
          case "heading":
            return (
              <Text
                key={i}
                style={{
                  fontFamily: "Helvetica-Bold",
                  fontSize: node.level === 1 ? 12 : node.level === 2 ? 11 : 10.5,
                  marginTop: 6,
                  marginBottom: 2,
                }}
              >
                {node.spans.map((s) => s.value).join("")}
              </Text>
            );
          case "bullet":
            return (
              <View key={i} style={{ flexDirection: "row", marginBottom: 2 }} wrap={false}>
                <Text style={{ width: 10 }}>•</Text>
                <Text style={{ flex: 1 }}>
                  <Spans spans={node.spans} />
                </Text>
              </View>
            );
          case "ordered":
            return (
              <View key={i} style={{ flexDirection: "row", marginBottom: 2 }} wrap={false}>
                <Text style={{ width: 16 }}>{node.index}.</Text>
                <Text style={{ flex: 1 }}>
                  <Spans spans={node.spans} />
                </Text>
              </View>
            );
          case "paragraph":
            return (
              <Text key={i} style={{ marginBottom: 4 }}>
                <Spans spans={node.spans} />
              </Text>
            );
        }
      })}
    </View>
  );
}

function TrendBars({ data }: { data: ReportData["trend"] }) {
  if (data.length === 0) {
    return <Text style={styles.trendLabel}>No prior weekly reports yet — first run.</Text>;
  }
  return (
    <View style={styles.trendRow}>
      {data.map((point) => {
        const height = Math.max(3, Math.round((point.score / 100) * 36));
        const color =
          point.score >= 80 ? STATUS_COLORS.pass : point.score >= 50 ? STATUS_COLORS.warn : STATUS_COLORS.fail;
        return (
          <View key={point.periodStart} style={{ alignItems: "center" }}>
            <View style={{ width: 14, height, backgroundColor: color, borderRadius: 2 }} />
            <Text style={styles.trendLabel}>{point.periodStart.slice(5)}</Text>
          </View>
        );
      })}
    </View>
  );
}

export function ReportPdf({ data }: { data: ReportData }) {
  const footerLeft = `Report ${data.reportId}`;
  const footerRight = `Generated ${data.generatedAt.slice(0, 16).replace("T", " ")} UTC`;
  return (
    <Document
      title={`RepoRx — ${data.repo.owner}/${data.repo.name} — week of ${data.period.start}`}
      author="RepoRx"
      creator="RepoRx"
    >
      <Page size="A4" style={styles.page}>
        {/* Header band (per page, pdf.md §2) */}
        <View style={styles.headerBand} fixed>
          <Text style={styles.brand}>REPORX ▪ Weekly Repo Health</Text>
          <Text style={styles.repoLine}>
            {data.repo.owner}/{data.repo.name} ▪ {data.repo.isPrivate ? "private" : "public"}
          </Text>
        </View>

        <Text style={styles.weekLine}>
          Week of {data.period.start} → {data.period.end}
        </Text>

        {/* Score box + 9 check rows (same rows as dashboard table) */}
        <View style={styles.scoreRow}>
          <View style={styles.scoreBox}>
            <Text style={styles.scoreNumber}>{data.healthScore}</Text>
            <Text style={styles.scoreLabel}>HEALTH SCORE</Text>
          </View>
          <View style={styles.checksTable}>
            <View style={styles.tableHeader} wrap={false}>
              <Text style={styles.colCheck}>check</Text>
              <Text style={styles.colStatus}>status</Text>
              <Text style={styles.colScore}>score</Text>
              <Text style={styles.colMetric}>headline</Text>
            </View>
            {data.checks.map((row) => (
              <View key={row.checkId} style={styles.row} wrap={false}>
                <Text style={styles.colCheck}>{row.label}</Text>
                <Text style={[styles.colStatus, { color: STATUS_COLORS[row.status] ?? MUTED }]}>
                  {row.status}
                </Text>
                <Text style={styles.colScore}>{row.score}</Text>
                <Text style={styles.colMetric}>{row.headlineMetric}</Text>
              </View>
            ))}
          </View>
        </View>

        {/* Summary — parsed markdown, safe subset only (pdf.md §4.1) */}
        <Text style={styles.sectionTitle}>Summary</Text>
        <SummaryNodes nodes={data.summary} />

        {/* Top issues / wins */}
        <View style={styles.columns}>
          <View style={styles.colHalf}>
            <Text style={styles.sectionTitle}>Top issues (≤5)</Text>
            {data.topIssues.length === 0 ? (
              <Text style={styles.issueText}>None this week.</Text>
            ) : (
              data.topIssues.map((issue, i) => (
                <View key={i} style={styles.issueRow} wrap={false}>
                  <SeverityBadge severity={issue.severity} />
                  <Text style={styles.issueText}>
                    {issue.title} — {issue.detail}
                  </Text>
                </View>
              ))
            )}
          </View>
          <View style={styles.colHalf}>
            <Text style={styles.sectionTitle}>Top wins (≤3)</Text>
            {data.topWins.length === 0 ? (
              <Text style={styles.issueText}>None this week.</Text>
            ) : (
              data.topWins.map((win, i) => (
                <View key={i} style={styles.issueRow} wrap={false}>
                  <Text style={styles.issueText}>
                    {win.title} — {win.detail}
                  </Text>
                </View>
              ))
            )}
          </View>
        </View>

        {/* Trend bar row (last 8 weekly scores) */}
        <Text style={styles.sectionTitle}>Trend (last 8 weekly scores)</Text>
        <TrendBars data={data.trend} />

        {/* The one allowed link: constructed repo URL (pdf.md §4.1) */}
        <Text style={{ fontSize: 8.5, marginTop: 12, color: MUTED }}>
          Repository:{" "}
          <Link style={styles.link} src={data.repoUrl}>
            {data.repoUrl}
          </Link>
        </Text>

        {/* Footer (per page) */}
        <View style={styles.footer} fixed>
          <Text>
            {footerLeft} ▪ {data.org.name} ▪ Page <Text render={({ pageNumber }) => `${pageNumber}`} />
          </Text>
          <Text>{footerRight}</Text>
        </View>
      </Page>
    </Document>
  );
}
