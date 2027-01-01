"use client";

/**
 * Trend chart island (docs/api.md §2): last ≤ 8 weekly scores as an SVG bar
 * chart. Props are plain derived data (numbers + strings) assembled by the
 * server loader — no secrets, no server imports (architecture.md §3.2).
 */
export function TrendChart({ points }: { points: Array<{ periodStart: string; score: number }> }) {
  if (points.length === 0) {
    return (
      <p className="text-sm text-slate-500">
        No prior weekly reports yet — the trend chart appears after the second run.
      </p>
    );
  }
  const width = 320;
  const height = 96;
  const barWidth = Math.max(8, Math.floor(width / points.length) - 6);
  return (
    <svg width={width} height={height} role="img" aria-label="Weekly health score trend">
      {points.map((point, i) => {
        const x = i * (barWidth + 6);
        const h = Math.max(3, Math.round((point.score / 100) * (height - 24)));
        const y = height - 16 - h;
        const color = point.score >= 80 ? "#16a34a" : point.score >= 50 ? "#d97706" : "#dc2626";
        return (
          <g key={point.periodStart}>
            <rect x={x} y={y} width={barWidth} height={h} rx={2} fill={color} />
            <text x={x + barWidth / 2} y={height - 4} textAnchor="middle" fontSize={8} fill="#64748b">
              {point.periodStart.slice(5)}
            </text>
            <text x={x + barWidth / 2} y={y - 3} textAnchor="middle" fontSize={8} fill="#0f172a">
              {point.score}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
