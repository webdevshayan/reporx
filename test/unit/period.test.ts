import { describe, it, expect } from "vitest";
import {
  weekStartOf,
  inProgressPeriod,
  completedPeriod,
  periodFromWeekStart,
  isValidIsoDate,
  isMonday,
  periodLabel,
} from "@/lib/period";

/**
 * ISO-week period logic (release-plan M5.2): property test over 500 random
 * dates, month/year boundaries included. Everything UTC.
 */

function randomDateBetween(startMs: number, endMs: number): number {
  return Math.floor(startMs + Math.random() * (endMs - startMs));
}

describe("period logic", () => {
  it("known dates: completed period ends the previous day (architecture §5.1)", () => {
    // Wednesday 2027-01-06 06:00 UTC → in-progress week starts Mon 2027-01-04;
    // completed period is Mon 2026-12-28 → Sun 2027-01-03.
    const now = Date.UTC(2027, 0, 6, 6, 0, 0);
    const inProgress = inProgressPeriod(now);
    const completed = completedPeriod(now);
    expect(inProgress.start).toBe("2027-01-04");
    expect(inProgress.end).toBe("2027-01-10");
    expect(completed.start).toBe("2026-12-28");
    expect(completed.end).toBe("2027-01-03");
  });

  it("Monday-06:00 pulse: completed is the prior week (not the 6-hour-old one)", () => {
    const now = Date.UTC(2027, 0, 4, 6, 0, 0); // Monday
    expect(completedPeriod(now).start).toBe("2026-12-28");
    expect(inProgressPeriod(now).start).toBe("2027-01-04");
  });

  it("year boundary: week spanning Dec→Jan", () => {
    const now = Date.UTC(2027, 0, 1, 12, 0, 0); // Friday 2027-01-01
    const completed = completedPeriod(now);
    // Week containing 2027-01-01 is Mon 2026-12-28 → Sun 2027-01-03; completed is the prior week.
    expect(completed.start).toBe("2026-12-21");
    expect(completed.end).toBe("2026-12-27");
  });

  it("property test: 500 random dates satisfy the invariants", () => {
    const start = Date.UTC(2020, 0, 1);
    const end = Date.UTC(2030, 11, 31);
    for (let i = 0; i < 500; i++) {
      const now = randomDateBetween(start, end);
      const completed = completedPeriod(now);
      const inProgress = inProgressPeriod(now);

      // period_start is always a Monday ISO date.
      expect(isMonday(completed.start)).toBe(true);
      expect(isMonday(inProgress.start)).toBe(true);
      expect(isValidIsoDate(completed.end)).toBe(true);

      // start + 6 days = end (Sunday).
      expect(Date.parse(`${completed.end}T00:00:00.000Z`) - Date.parse(`${completed.start}T00:00:00.000Z`)).toBe(6 * 86_400_000);

      // Completed period ended before now; in-progress period contains now.
      const completedEnd = Date.parse(`${completed.end}T23:59:59.999Z`);
      expect(completedEnd).toBeLessThan(now);
      const inProgressStart = Date.parse(`${inProgress.start}T00:00:00.000Z`);
      const inProgressEnd = Date.parse(`${inProgress.end}T23:59:59.999Z`);
      expect(inProgressStart).toBeLessThanOrEqual(now);
      expect(now).toBeLessThanOrEqual(inProgressEnd);

      // The two periods never overlap and are exactly one week apart.
      expect(completed.start).toBe(
        periodFromWeekStart(weekStartOf(now) - 7 * 86_400_000).start,
      );
      expect(completed.start).not.toBe(inProgress.start);
    }
  });

  it("weekStartOf is stable across the week and resets on Monday", () => {
    const monday = Date.UTC(2026, 11, 21, 0, 30, 0);
    const sunday = Date.UTC(2026, 11, 27, 23, 0, 0);
    const nextMonday = Date.UTC(2026, 11, 28, 5, 0, 0);
    expect(weekStartOf(monday)).toBe(monday - (30 * 60_000 + 0));
    expect(weekStartOf(sunday)).toBe(Date.UTC(2026, 11, 21));
    expect(weekStartOf(nextMonday)).toBe(Date.UTC(2026, 11, 28));
  });

  it("periodLabel renders the arrow form", () => {
    expect(periodLabel({ start: "2026-12-21", end: "2026-12-27" })).toBe("2026-12-21 → 2026-12-27");
  });
});
