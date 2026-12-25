import { businessDay, todayISO } from "@/lib/format";

/**
 * Business-calendar helpers for the dashboards (IST).
 *
 * Date-only documents (invoice date, due date, PO expected date, …) are stored at UTC
 * midnight of their IST calendar day, so IST month/day bounds are UTC-midnight dates.
 * Timestamps (createdAt, completedAt, …) are real instants; bucket those with
 * `istMonthKey` / `istDayKey`, which read the IST calendar date of any instant.
 */

export type MonthBucket = { key: string; label: string; start: Date; end: Date };

const DAY_MS = 86_400_000;

/** Fixed English month names, so labels never vary with the ICU build ("Sep" vs "Sept"). */
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Last `n` calendar months (IST), oldest first, as { key: "2026-12", label: "Dec 26", start, end }. */
export function lastMonths(n: number, now: Date = new Date()): MonthBucket[] {
  const [yy, mm] = todayISO(now).split("-").map(Number);
  const out: MonthBucket[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const start = new Date(Date.UTC(yy, mm - 1 - i, 1));
    const end = new Date(Date.UTC(yy, mm - i, 1));
    const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
    const label = `${MONTH_NAMES[start.getUTCMonth()]} ${String(start.getUTCFullYear()).slice(-2)}`;
    out.push({ key, label, start, end });
  }
  return out;
}

/** UTC-midnight bounds of the current IST month (date-only documents are stored at UTC midnight). */
export function monthBounds(now: Date = new Date()): { start: Date; end: Date } {
  const [m] = lastMonths(1, now);
  return { start: m.start, end: m.end };
}

/** UTC-midnight bounds of the previous IST month. */
export function previousMonthBounds(now: Date = new Date()): { start: Date; end: Date } {
  const [prev] = lastMonths(2, now);
  return { start: prev.start, end: prev.end };
}

/** IST calendar month key ("2026-12") of any instant or date-only value. */
export function istMonthKey(d: Date | string): string {
  return todayISO(new Date(d)).slice(0, 7);
}

/** IST calendar day key ("2026-12-24") of any instant or date-only value. */
export function istDayKey(d: Date | string): string {
  return todayISO(new Date(d));
}

/** Today's business day (UTC midnight of the IST date) shifted by `days`. */
export function dayOffset(days: number, now: Date = new Date()): Date {
  return new Date(businessDay(now).getTime() + days * DAY_MS);
}

/** Whole days from today's business day to a date-only value (negative = in the past). */
export function daysFromToday(d: Date | string, now: Date = new Date()): number {
  const day = new Date(`${istDayKey(d)}T00:00:00.000Z`).getTime();
  return Math.round((day - businessDay(now).getTime()) / DAY_MS);
}

/**
 * Earliest instant worth querying for the given month window. Timestamps on the window's
 * first IST day can fall up to 5h30m before its UTC-midnight start, so step back one day
 * and let `istMonthKey` drop rows outside the window.
 */
export function windowQueryStart(months: MonthBucket[]): Date {
  return new Date(months[0].start.getTime() - DAY_MS);
}

/** Sum `valueOf` per IST month for the given buckets (rows outside the window are ignored). */
export function sumByMonth<T>(
  months: MonthBucket[],
  rows: T[],
  dateOf: (r: T) => Date | string | null | undefined,
  valueOf: (r: T) => number,
): number[] {
  const index = new Map(months.map((m, i) => [m.key, i]));
  const out = months.map(() => 0);
  for (const r of rows) {
    const d = dateOf(r);
    if (!d) continue;
    const i = index.get(istMonthKey(d));
    if (i === undefined) continue;
    out[i] += valueOf(r);
  }
  return out.map((v) => Math.round(v * 100) / 100);
}
