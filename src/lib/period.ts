/**
 * ISO-week period logic (docs/architecture.md §5). Pure functions, all UTC,
 * no ambient timezone dependence. period_start is always a Monday date
 * string YYYY-MM-DD; period_end the following Sunday.
 */

const DAY_MS = 86_400_000;

export interface Period {
  start: string; // YYYY-MM-DD (Monday, UTC)
  end: string; // YYYY-MM-DD (Sunday, UTC)
}

function toUtcDate(epochMs: number): Date {
  return new Date(epochMs);
}

/** Monday 00:00:00 UTC of the week containing `epochMs`. */
export function weekStartOf(epochMs: number): number {
  const d = toUtcDate(epochMs);
  const day = d.getUTCDay(); // 0 = Sunday … 6 = Saturday
  const daysSinceMonday = (day + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysSinceMonday, 0, 0, 0, 0);
}

function toIsoDate(epochMs: number): string {
  return toUtcDate(epochMs).toISOString().slice(0, 10);
}

/** Period for a week given its Monday-00:00 UTC instant. */
export function periodFromWeekStart(weekStartMs: number): Period {
  return {
    start: toIsoDate(weekStartMs),
    end: toIsoDate(weekStartMs + 6 * DAY_MS),
  };
}

/**
 * The current in-progress period: the ISO week containing `now`
 * (architecture.md §5.3 — manual runs target this; the pulse never does).
 */
export function inProgressPeriod(now: number): Period {
  return periodFromWeekStart(weekStartOf(now));
}

/**
 * The most recent COMPLETED period (architecture.md §5.1–5.2): the week that
 * ended the previous day. When the pulse runs mid-week, that is the week
 * before the in-progress one.
 */
export function completedPeriod(now: number): Period {
  return periodFromWeekStart(weekStartOf(now) - 7 * DAY_MS);
}

export function periodLabel(period: Period): string {
  return `${period.start} → ${period.end}`;
}

export function isValidIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function isMonday(s: string): boolean {
  if (!isValidIsoDate(s)) return false;
  return new Date(`${s}T00:00:00.000Z`).getUTCDay() === 1;
}
