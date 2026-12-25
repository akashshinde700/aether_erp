/**
 * Shift calendars, machine downtime and OEE maths. Pure functions only (no database access), so
 * the API, the server pages, the client forms and the unit tests all share one implementation.
 *
 * OEE (per production log, then summed for any group of logs):
 *   planned production time = shift minutes − break minutes − planned downtime (maintenance windows)
 *   run time                = planned production time − unplanned downtime (breakdowns, changeovers …)
 *   availability            = run time ÷ planned production time
 *   performance             = ideal cycle time × total count ÷ run time   (capped at 100 % per log)
 *   quality                 = good count ÷ total count
 *   OEE                     = availability × performance × quality
 * Groups are summed before dividing (never an average of percentages), so a long shift weighs more
 * than a short one. A log that produced parts without an ideal cycle time cannot have its speed
 * measured: its run time is left out of performance and the report says so.
 *
 * Dates: a business day is the IST calendar day "YYYY-MM-DD", stored as UTC midnight of that day
 * (lib/format businessDay()). Shift clock times are IST wall-clock "HH:MM"; a shift whose end is not
 * after its start runs past midnight into the next day, and equal start and end is a 24-hour shift.
 * India has no daylight saving, so IST is a fixed UTC+05:30 offset.
 */

export const IST_OFFSET_MINUTES = 330;
export const MINUTE_MS = 60_000;

/**
 * The current instant, for server pages: they render once per request, so reading the clock there is
 * fine, but React's purity lint rule flags a direct `Date.now()` in a component body.
 */
export function nowMs(): number {
  return Date.now();
}
export const DAY_MINUTES = 1440;
export const WEEK_MINUTES = 7 * DAY_MINUTES;
const DAY_MS = 86_400_000;
const IST_MS = IST_OFFSET_MINUTES * MINUTE_MS;

/** Monday-first weekday labels; index i matches character i of a shift's daysMask. */
export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** World-class OEE benchmark (85 %). */
export const OEE_WORLD_CLASS = 0.85;

export const r2 = (n: number): number => Math.round(n * 100) / 100;
export const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);
const finite = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/* ───────────────────────── business days (IST) ───────────────────────── */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written as YYYY-MM-DD (2026-02-30 is false). */
export function isIsoDay(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DAY_RE.exec(v);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Stored form of a business day: UTC midnight of the IST calendar day. */
export function dayToDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** Business day of a stored date-only value (UTC midnight of the IST day). */
export function storedDay(d: Date | string): string {
  return new Date(d).toISOString().slice(0, 10);
}

/** IST calendar day on which an instant falls. */
export function istDay(instant: Date | number): string {
  const ms = typeof instant === "number" ? instant : instant.getTime();
  return new Date(ms + IST_MS).toISOString().slice(0, 10);
}

/** The instant (epoch ms) at which IST midnight starts the given calendar day. */
export function istMidnight(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`) - IST_MS;
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Inclusive number of calendar days from `from` to `to` (0 when `to` is before `from`). */
export function dayCount(from: string, to: string): number {
  const n = Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS) + 1;
  return n > 0 ? n : 0;
}

export function dayList(from: string, to: string): string[] {
  return Array.from({ length: dayCount(from, to) }, (_, i) => addDays(from, i));
}

/** 0 = Monday … 6 = Sunday (the daysMask position). */
export function weekdayIndex(day: string): number {
  return (new Date(`${day}T00:00:00.000Z`).getUTCDay() + 6) % 7;
}

/** Monday of the week that contains the day. */
export function weekStart(day: string): string {
  return addDays(day, -weekdayIndex(day));
}

/** "24 Dec" — a short, locale-independent label for a business day (safe for hydration). */
export function shortDayLabel(day: string): string {
  const [, m, d] = day.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1] ?? ""}`;
}

/** "Thu, 24 Dec 2026" for a business day. */
export function longDayLabel(day: string): string {
  const [y] = day.split("-");
  return `${WEEKDAY_LABELS[weekdayIndex(day)]}, ${shortDayLabel(day)} ${y}`;
}

/** "YYYY-MM-DDTHH:MM" in IST — the value a datetime-local input expects for this instant. */
export function istDateTimeInput(instant: Date | number): string {
  const ms = typeof instant === "number" ? instant : instant.getTime();
  return new Date(ms + IST_MS).toISOString().slice(0, 16);
}

/** "24 Dec, 14:05" in IST (locale-independent). */
export function istClockLabel(instant: Date | number | string): string {
  const ms = instant instanceof Date ? instant.getTime() : typeof instant === "number" ? instant : Date.parse(instant);
  if (!Number.isFinite(ms)) return "-";
  const local = istDateTimeInput(ms);
  return `${shortDayLabel(local.slice(0, 10))}, ${local.slice(11, 16)}`;
}

const LOCAL_DT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ZONED_DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * A date-time from a form or an API caller. "YYYY-MM-DDTHH:MM[:SS]" without a zone is IST wall-clock
 * time (the business timezone, whatever the browser's zone); an ISO string with Z or an offset is
 * taken as it is. Anything else gives null.
 */
export function parseIstDateTime(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v !== "string") return null;
  const s = v.trim();
  const m = LOCAL_DT_RE.exec(s);
  if (m) {
    if (!isIsoDay(`${m[1]}-${m[2]}-${m[3]}`)) return null;
    const h = Number(m[4]), mi = Number(m[5]), sec = Number(m[6] ?? 0);
    if (h > 23 || mi > 59 || sec > 59) return null;
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), h, mi, sec) - IST_MS);
  }
  if (!ZONED_DT_RE.test(s)) return null;
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/* ───────────────────────── shifts ───────────────────────── */

const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** "06:00" → 360. Returns null for anything that is not a 24-hour clock time. */
export function parseHHMM(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = HHMM_RE.exec(v.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function fmtHHMM(minutes: number): string {
  const m = ((Math.round(minutes) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** "6:00" → "06:00"; null when the value is not a clock time. */
export function normalizeHHMM(v: unknown): string | null {
  const m = parseHHMM(v);
  return m === null ? null : fmtHHMM(m);
}

export type ShiftClock = { startTime: string; endTime: string; breakMinutes?: number | null };
export type ShiftCalendar = ShiftClock & { daysMask: string; workCenterId?: number | null; isActive?: boolean };

/** Gross shift length in minutes (1…1440). An end at or before the start runs into the next day. */
export function shiftSpanMinutes(s: Pick<ShiftClock, "startTime" | "endTime">): number {
  const a = parseHHMM(s.startTime), b = parseHHMM(s.endTime);
  if (a === null || b === null) return 0;
  const span = b - a;
  return span > 0 ? span : span + DAY_MINUTES;
}

/** True when the shift ends on the next calendar day (night shifts, 24-hour shifts). */
export function crossesMidnight(s: Pick<ShiftClock, "startTime" | "endTime">): boolean {
  const a = parseHHMM(s.startTime), b = parseHHMM(s.endTime);
  return a !== null && b !== null && b <= a;
}

/** Working minutes of a shift: its span less the break (never negative). */
export function shiftNetMinutes(s: ShiftClock): number {
  return Math.max(0, shiftSpanMinutes(s) - Math.max(0, Math.round(finite(s.breakMinutes))));
}

export function isValidDaysMask(mask: unknown): mask is string {
  return typeof mask === "string" && /^[01]{7}$/.test(mask) && mask.includes("1");
}

/** Does the shift run on this business day (the day it starts)? */
export function isWorkingDay(mask: string, day: string): boolean {
  return isValidDaysMask(mask) && mask[weekdayIndex(day)] === "1";
}

export function workingDaysPerWeek(mask: string): number {
  return isValidDaysMask(mask) ? [...mask].filter((c) => c === "1").length : 0;
}

/** "Mon–Sat", "Every day", "Mon, Wed, Fri". */
export function daysMaskLabel(mask: string): string {
  if (!isValidDaysMask(mask)) return "No working days";
  if (mask === "1111111") return "Every day";
  const on = [...mask].map((c, i) => (c === "1" ? i : -1)).filter((i) => i >= 0);
  const contiguous = on.every((d, i) => i === 0 || d === on[i - 1] + 1);
  if (contiguous && on.length >= 3) return `${WEEKDAY_LABELS[on[0]]}–${WEEKDAY_LABELS[on[on.length - 1]]}`;
  return on.map((i) => WEEKDAY_LABELS[i]).join(", ");
}

export type Interval = { start: number; end: number };

/** The instants a shift covers when it starts on the given business day. */
export function shiftWindow(day: string, s: Pick<ShiftClock, "startTime" | "endTime">): Interval {
  const startMin = parseHHMM(s.startTime) ?? 0;
  const start = istMidnight(day) + startMin * MINUTE_MS;
  return { start, end: start + shiftSpanMinutes(s) * MINUTE_MS };
}

/**
 * The working windows of a shift on a Monday-based week of 10 080 minutes, split where a
 * Sunday-night shift wraps into Monday morning.
 */
export function shiftWeekIntervals(s: Pick<ShiftCalendar, "startTime" | "endTime" | "daysMask">): Array<[number, number]> {
  const start = parseHHMM(s.startTime);
  const span = shiftSpanMinutes(s);
  if (start === null || span <= 0 || !isValidDaysMask(s.daysMask)) return [];
  const out: Array<[number, number]> = [];
  for (let d = 0; d < 7; d++) {
    if (s.daysMask[d] !== "1") continue;
    const a = d * DAY_MINUTES + start;
    const b = a + span;
    if (b <= WEEK_MINUTES) out.push([a, b]);
    else {
      out.push([a, WEEK_MINUTES]);
      out.push([0, b - WEEK_MINUTES]);
    }
  }
  return out;
}

/** Do two shifts share any minute of the week (night shifts and the Sunday→Monday wrap included)? */
export function shiftsOverlap(
  a: Pick<ShiftCalendar, "startTime" | "endTime" | "daysMask">,
  b: Pick<ShiftCalendar, "startTime" | "endTime" | "daysMask">,
): boolean {
  const ia = shiftWeekIntervals(a), ib = shiftWeekIntervals(b);
  return ia.some(([s1, e1]) => ib.some(([s2, e2]) => s1 < e2 && s2 < e1));
}

/** Two shifts compete for the same machines when either is plant-wide or both belong to one work centre. */
export function shiftScopesMeet(a: { workCenterId?: number | null }, b: { workCenterId?: number | null }): boolean {
  return a.workCenterId == null || b.workCenterId == null || a.workCenterId === b.workCenterId;
}

/** A plant-wide shift (no work centre) applies to every work centre. */
export function shiftAppliesTo(shift: { workCenterId?: number | null }, workCenterId: number | null | undefined): boolean {
  return shift.workCenterId == null || shift.workCenterId === workCenterId;
}

/** Net working minutes per week of a shift. */
export function shiftWeeklyMinutes(s: ShiftCalendar): number {
  return shiftNetMinutes(s) * workingDaysPerWeek(s.daysMask);
}

/* ───────────────────────── intervals & downtime ───────────────────────── */

export function clipInterval(iv: Interval, w: Interval): Interval | null {
  const start = Math.max(iv.start, w.start), end = Math.min(iv.end, w.end);
  return end > start ? { start, end } : null;
}

/** Merge overlapping or touching intervals (sorted output, inputs untouched). */
export function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = list.filter((x) => x.end > x.start).map((x) => ({ ...x })).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
    else out.push(iv);
  }
  return out;
}

/** Minutes covered by the union of the intervals, optionally inside a window (overlaps count once). */
export function unionMinutes(list: Interval[], window?: Interval): number {
  const parts = window ? list.map((iv) => clipInterval(iv, window)).filter((x): x is Interval => x !== null) : list;
  return mergeIntervals(parts).reduce((s, iv) => s + (iv.end - iv.start), 0) / MINUTE_MS;
}

/** The parts of an interval that fall inside any of the windows (merged, sorted). */
export function clipToWindows(iv: Interval, windows: Interval[]): Interval[] {
  const parts: Interval[] = [];
  for (const w of windows) {
    const c = clipInterval(iv, w);
    if (c) parts.push(c);
  }
  return mergeIntervals(parts);
}

/** Is the instant inside one of the windows (start inclusive, end exclusive)? */
export function insideWindows(t: number, windows: Interval[]): boolean {
  return windows.some((w) => t >= w.start && t < w.end);
}

/**
 * Stoppage minutes inside a window, summed over machines: overlapping stops on the same machine (or
 * the same whole work centre) count once, while stops on different machines at the same time all
 * count — two machines down for an hour are two machine-hours lost.
 */
export function downtimeMinutesByScope(
  stops: { machineId: number | null; workCenterId: number | null; start: number; end: number | null }[],
  window: Interval,
  now = Date.now(),
): number {
  const byScope = new Map<string, Interval[]>();
  for (const s of stops) {
    const key = s.machineId ? `m${s.machineId}` : s.workCenterId ? `w${s.workCenterId}` : "none";
    const list = byScope.get(key) ?? [];
    list.push({ start: s.start, end: s.end ?? Math.max(now, s.start) });
    byScope.set(key, list);
  }
  let total = 0;
  for (const list of byScope.values()) total += unionMinutes(list, window);
  return total;
}

/** Split an interval at IST midnights: the minutes that fall on each business day. */
export function minutesByIstDay(iv: Interval): { day: string; minutes: number }[] {
  const out: { day: string; minutes: number }[] = [];
  let cursor = iv.start;
  let guard = 0;
  while (cursor < iv.end && guard++ < 1000) {
    const day = istDay(cursor);
    const next = Math.min(iv.end, istMidnight(addDays(day, 1)));
    out.push({ day, minutes: (next - cursor) / MINUTE_MS });
    cursor = next;
  }
  return out;
}

/** Whole minutes between two instants (rounded). */
export function minutesBetween(start: Date | number, end: Date | number): number {
  const a = typeof start === "number" ? start : start.getTime();
  const b = typeof end === "number" ? end : end.getTime();
  return Math.round((b - a) / MINUTE_MS);
}

/** Matches the Prisma enum DowntimeCategory. */
export const DOWNTIME_CATEGORIES = [
  { key: "BREAKDOWN", label: "Breakdown", planned: false, hint: "Machine failure — counted for MTTR and MTBF" },
  { key: "SETUP_CHANGEOVER", label: "Setup / changeover", planned: false, hint: "Job change, fixture or tool change, first-piece approval" },
  { key: "NO_MATERIAL", label: "No material", planned: false, hint: "Waiting for raw material or the previous operation" },
  { key: "NO_OPERATOR", label: "No operator", planned: false, hint: "Machine ready but nobody to run it" },
  { key: "POWER_FAILURE", label: "Power failure", planned: false, hint: "Grid cut, voltage drop, compressor or utility failure" },
  { key: "QUALITY_ISSUE", label: "Quality issue", planned: false, hint: "Stopped for a quality problem or waiting for QC" },
  { key: "PLANNED_MAINTENANCE", label: "Planned maintenance", planned: true, hint: "Scheduled preventive maintenance — reduces planned time, not availability" },
  { key: "OTHER", label: "Other", planned: false, hint: "Anything else — describe it in the reason" },
] as const;

export type DowntimeCategoryKey = (typeof DOWNTIME_CATEGORIES)[number]["key"];
export const DOWNTIME_CATEGORY_KEYS = DOWNTIME_CATEGORIES.map((c) => c.key) as [DowntimeCategoryKey, ...DowntimeCategoryKey[]];

export function downtimeCategoryLabel(key: string | null | undefined): string {
  return DOWNTIME_CATEGORIES.find((c) => c.key === key)?.label ?? (key ? key.replace(/_/g, " ").toLowerCase() : "-");
}

/** Planned maintenance is a planned stop by default; every other category is an availability loss. */
export function categoryDefaultPlanned(key: string): boolean {
  return DOWNTIME_CATEGORIES.find((c) => c.key === key)?.planned ?? false;
}

/** Typical reasons offered as suggestions on the quick downtime form. */
export const COMMON_REASONS: Record<DowntimeCategoryKey, string[]> = {
  BREAKDOWN: ["Spindle overheating", "Hydraulic oil leak", "Tool breakage", "Coolant pump failure", "Servo / drive alarm", "Electrical fault", "Belt or bearing failure"],
  SETUP_CHANGEOVER: ["Job changeover", "Fixture change", "Tool change", "First-piece approval", "Program loading"],
  NO_MATERIAL: ["Raw material not issued", "Waiting for previous operation", "Material on QC hold"],
  NO_OPERATOR: ["Operator absent", "Operator moved to another machine", "Shift handover delay"],
  POWER_FAILURE: ["Grid power cut", "Voltage fluctuation", "Compressor failure", "DG set changeover"],
  QUALITY_ISSUE: ["Dimension out of tolerance", "Waiting for QC approval", "Surface finish problem"],
  PLANNED_MAINTENANCE: ["Preventive maintenance", "Lubrication schedule", "Calibration", "Cleaning / 5S"],
  OTHER: [],
};

export type StopInput = { start: number; end: number | null; isPlanned: boolean };

/**
 * Planned production and expected run time of one shift on one machine:
 *   planned = shift span − break − planned downtime inside the shift window
 *   run     = planned − unplanned downtime inside the window (time already covered by a planned
 *             stop is not counted twice). Open stops run until `now`.
 */
export function plannedProduction(shift: ShiftClock, day: string, stops: StopInput[], now = Date.now()) {
  const window = shiftWindow(day, shift);
  const spanMinutes = shiftSpanMinutes(shift);
  const breakMinutes = Math.min(spanMinutes, Math.max(0, Math.round(finite(shift.breakMinutes))));
  const toInterval = (s: StopInput): Interval => ({ start: s.start, end: s.end ?? Math.max(now, s.start) });
  const plannedStops = stops.filter((s) => s.isPlanned).map(toInterval);
  const plannedDowntime = unionMinutes(plannedStops, window);
  const unplannedDowntime = Math.max(0, unionMinutes(stops.map(toInterval), window) - plannedDowntime);
  const plannedMinutes = Math.max(0, Math.round(spanMinutes - breakMinutes - plannedDowntime));
  const runMinutes = Math.max(0, Math.min(plannedMinutes, Math.round(plannedMinutes - unplannedDowntime)));
  return {
    window,
    spanMinutes,
    breakMinutes,
    plannedDowntimeMinutes: r2(plannedDowntime),
    unplannedDowntimeMinutes: r2(unplannedDowntime),
    plannedMinutes,
    runMinutes,
  };
}

/* ───────────────────────── OEE factors ───────────────────────── */

export type OeeLogInput = {
  plannedMinutes: number | string;
  runMinutes: number | string;
  idealCycleSeconds: number | string | null;
  totalQty: number | string;
  goodQty: number | string;
};

export type OeeTotals = {
  logs: number;
  plannedMinutes: number;
  /** Run time, each log capped at its planned time. */
  runMinutes: number;
  /** Run time of the logs whose speed can be measured (an ideal cycle time, or nothing produced). */
  measuredRunMinutes: number;
  /** Fully productive minutes (ideal cycle × count), each log capped at its own run time. */
  idealMinutes: number;
  totalQty: number;
  goodQty: number;
  rejectQty: number;
  /** Logs that produced parts without an ideal cycle time (left out of performance). */
  logsWithoutIdeal: number;
  /** Logs that beat their ideal cycle time (performance capped at 100 %). */
  logsAboveIdeal: number;
};

export type OeeFactors = {
  availability: number | null;
  performance: number | null;
  quality: number | null;
  oee: number | null;
};

export function emptyTotals(): OeeTotals {
  return {
    logs: 0, plannedMinutes: 0, runMinutes: 0, measuredRunMinutes: 0, idealMinutes: 0,
    totalQty: 0, goodQty: 0, rejectQty: 0, logsWithoutIdeal: 0, logsAboveIdeal: 0,
  };
}

/** Add one production log to running totals (mutates and returns `t`). */
export function addLog(t: OeeTotals, log: OeeLogInput): OeeTotals {
  const planned = Math.max(0, finite(log.plannedMinutes));
  const run = Math.min(planned, Math.max(0, finite(log.runMinutes)));
  const total = Math.max(0, finite(log.totalQty));
  const good = Math.min(total, Math.max(0, finite(log.goodQty)));
  const cycle = Math.max(0, finite(log.idealCycleSeconds));
  t.logs += 1;
  t.plannedMinutes += planned;
  t.runMinutes += run;
  t.totalQty += total;
  t.goodQty += good;
  t.rejectQty += total - good;
  if (total > 0 && cycle <= 0) {
    t.logsWithoutIdeal += 1;
  } else {
    const ideal = (cycle * total) / 60;
    if (total > 0 && ideal > run + 0.5) t.logsAboveIdeal += 1;
    t.measuredRunMinutes += run;
    t.idealMinutes += Math.min(ideal, run);
  }
  return t;
}

export function sumTotals(list: OeeTotals[]): OeeTotals {
  const out = emptyTotals();
  for (const t of list) {
    for (const k of Object.keys(out) as (keyof OeeTotals)[]) out[k] += t[k];
  }
  return out;
}

/**
 * Availability, performance, quality and OEE as fractions 0…1, or null where the denominator is
 * zero (no planned time, no measurable run time, nothing produced). OEE is 0 as soon as any factor
 * is 0 (a machine that never ran, or ran and made nothing), and null when a factor is unmeasured.
 */
export function oeeFactors(t: Pick<OeeTotals, "plannedMinutes" | "runMinutes" | "measuredRunMinutes" | "idealMinutes" | "totalQty" | "goodQty">): OeeFactors {
  const availability = t.plannedMinutes > 0 ? clamp01(t.runMinutes / t.plannedMinutes) : null;
  const performance = t.measuredRunMinutes > 0 ? clamp01(t.idealMinutes / t.measuredRunMinutes) : null;
  const quality = t.totalQty > 0 ? clamp01(t.goodQty / t.totalQty) : null;
  let oee: number | null;
  if (availability === null) oee = null;
  else if (availability === 0 || performance === 0 || quality === 0) oee = 0;
  else if (performance === null || quality === null) oee = null;
  else oee = availability * performance * quality;
  return { availability, performance, quality, oee };
}

/** Factors of a single production log. */
export function logFactors(log: OeeLogInput): OeeFactors {
  return oeeFactors(addLog(emptyTotals(), log));
}

/** Rounded copy of totals for display / JSON (minutes 2 dp, quantities 3 dp). */
export function roundTotals(t: OeeTotals): OeeTotals {
  return {
    logs: t.logs,
    plannedMinutes: r2(t.plannedMinutes),
    runMinutes: r2(t.runMinutes),
    measuredRunMinutes: r2(t.measuredRunMinutes),
    idealMinutes: r2(t.idealMinutes),
    totalQty: r3(t.totalQty),
    goodQty: r3(t.goodQty),
    rejectQty: r3(t.rejectQty),
    logsWithoutIdeal: t.logsWithoutIdeal,
    logsAboveIdeal: t.logsAboveIdeal,
  };
}

export type OeeBand = { key: "WORLD_CLASS" | "TYPICAL" | "LOW" | "VERY_LOW" | "NONE"; label: string; tone: "green" | "blue" | "amber" | "red" | "slate" };

/** World class ≥ 85 %, typical ≥ 60 %, low ≥ 40 %, very low below that. */
export function oeeBand(oee: number | null | undefined): OeeBand {
  if (oee == null || !Number.isFinite(oee)) return { key: "NONE", label: "Not measured", tone: "slate" };
  if (oee >= OEE_WORLD_CLASS) return { key: "WORLD_CLASS", label: "World class", tone: "green" };
  if (oee >= 0.6) return { key: "TYPICAL", label: "Typical", tone: "blue" };
  if (oee >= 0.4) return { key: "LOW", label: "Low", tone: "amber" };
  return { key: "VERY_LOW", label: "Very low", tone: "red" };
}

/** 0.8523 → "85.2%"; null → "—". */
export function fmtPct(r: number | null | undefined, digits = 1): string {
  return r == null || !Number.isFinite(r) ? "—" : `${(r * 100).toFixed(digits)}%`;
}

/** Fraction → percentage number with one decimal, keeping null. */
export function pctValue(r: number | null | undefined): number | null {
  return r == null || !Number.isFinite(r) ? null : Math.round(r * 1000) / 10;
}

/** 45 → "45 min", 125 → "2 h 05 min", 3000 → "2 d 2 h". */
export function fmtDuration(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes)) return "—";
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m < DAY_MINUTES) return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
  const d = Math.floor(m / DAY_MINUTES);
  const h = Math.floor((m % DAY_MINUTES) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

/** Minutes as hours with one decimal: 450 → "7.5 h". */
export function fmtHours(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes)) return "—";
  return `${(Math.round((minutes / 60) * 10) / 10).toLocaleString("en-IN")} h`;
}

/* ───────────────────────── Pareto & reliability ───────────────────────── */

export type ParetoInput = { key: string; label: string; minutes: number; count: number };
export type ParetoRow = ParetoInput & { pct: number; cumulativePct: number; vital: boolean };

/**
 * Largest loss first, with each row's share and the running (cumulative) share of the total.
 * `vital` marks the few rows that make up the first 80 % (the row that crosses 80 % included).
 */
export function pareto(rows: ParetoInput[]): ParetoRow[] {
  const positive = rows.filter((r) => r.minutes > 0).sort((a, b) => b.minutes - a.minutes || a.label.localeCompare(b.label));
  const total = positive.reduce((s, r) => s + r.minutes, 0);
  let cumulative = 0;
  return positive.map((r) => {
    const before = cumulative;
    cumulative += r.minutes;
    return {
      ...r,
      minutes: r2(r.minutes),
      pct: total > 0 ? r2((r.minutes / total) * 100) : 0,
      cumulativePct: total > 0 ? r2((cumulative / total) * 100) : 0,
      vital: total > 0 && before / total < 0.8,
    };
  });
}

export type FailureInput = { start: number; end: number | null };
export type Reliability = {
  failures: number;
  closedFailures: number;
  openFailures: number;
  repairMinutes: number;
  operatingMinutes: number;
  /** Mean time to repair = repair minutes of closed breakdowns ÷ closed breakdowns. */
  mttrMinutes: number | null;
  /** Mean time between failures = operating (run) minutes ÷ breakdowns. */
  mtbfMinutes: number | null;
};

/**
 * MTTR and MTBF for a set of breakdowns. Open breakdowns count as failures (for MTBF) but have no
 * repair time yet (so MTTR uses closed ones only). No breakdowns → both null ("no failures").
 */
export function reliability(breakdowns: FailureInput[], operatingMinutes: number): Reliability {
  const closed = breakdowns.filter((b) => b.end !== null);
  const repair = closed.reduce((s, b) => s + Math.max(0, (b.end as number) - b.start) / MINUTE_MS, 0);
  const failures = breakdowns.length;
  const operating = Math.max(0, finite(operatingMinutes));
  return {
    failures,
    closedFailures: closed.length,
    openFailures: failures - closed.length,
    repairMinutes: r2(repair),
    operatingMinutes: r2(operating),
    mttrMinutes: closed.length ? r2(repair / closed.length) : null,
    mtbfMinutes: failures > 0 && operating > 0 ? r2(operating / failures) : null,
  };
}

/* ───────────────────────── coverage ───────────────────────── */

/**
 * Does the calendar expect a production log for this shift on this day? It must be an active shift
 * that runs that weekday, the day must not be a holiday, and the shift must already have existed
 * when that day's shift began (`activeFrom`, the instant the shift was set up): a calendar created
 * today does not make last month's shifts "missing". With `endedBy` (an instant, usually now) the
 * shift must also have ended by then: yesterday's night shift is still running until this morning.
 */
export function slotExpected(
  s: Pick<ShiftCalendar, "startTime" | "endTime" | "daysMask" | "isActive"> & { activeFrom?: number | null },
  day: string,
  holidays: Set<string>,
  endedBy?: number | null,
): boolean {
  if (s.isActive === false || holidays.has(day) || !isWorkingDay(s.daysMask, day)) return false;
  const window = shiftWindow(day, s);
  if (endedBy != null && window.end > endedBy) return false;
  return s.activeFrom == null || window.start >= s.activeFrom;
}

/**
 * Machine-shifts the calendar expects a production log for: every day in `days` that is not a
 * holiday × every active shift that runs that weekday (since it was set up, and, with `endedBy`,
 * that has ended by then) × every machine the shift applies to.
 */
export function expectedShiftSlots(input: {
  days: string[];
  holidays: Set<string>;
  machines: { id: number; workCenterId: number | null }[];
  shifts: (ShiftCalendar & { activeFrom?: number | null })[];
  endedBy?: number | null;
}): number {
  let n = 0;
  for (const day of input.days) {
    for (const s of input.shifts) {
      if (!slotExpected(s, day, input.holidays, input.endedBy)) continue;
      for (const m of input.machines) if (shiftAppliesTo(s, m.workCenterId)) n += 1;
    }
  }
  return n;
}

/**
 * The windows (instants) of a shift for every day of `days` on which it ran: its working days that
 * are not holidays, plus any day it has a production log (overtime on a holiday or a day off).
 */
export function shiftWindowsForDays(
  s: Pick<ShiftCalendar, "startTime" | "endTime" | "daysMask">,
  days: string[],
  holidays: Set<string>,
  loggedDays?: Set<string>,
): Interval[] {
  const out: Interval[] = [];
  for (const day of days) {
    if ((isWorkingDay(s.daysMask, day) && !holidays.has(day)) || loggedDays?.has(day)) out.push(shiftWindow(day, s));
  }
  return mergeIntervals(out);
}

/* ───────────────────────── report builder ───────────────────────── */

export type OeeLogRow = OeeLogInput & {
  id: number;
  day: string;
  shiftId: number | null;
  shiftLabel: string | null;
  machineId: number | null;
  machineLabel: string | null;
  workCenterId: number | null;
  workCenterLabel: string | null;
};

export type OeeStopRow = {
  id: number;
  start: number;
  end: number | null;
  category: string;
  isPlanned: boolean;
  reason: string | null;
  machineId: number | null;
  machineLabel: string | null;
  workCenterId: number | null;
  workCenterLabel: string | null;
};

export type OeeGroupRow = OeeTotals & OeeFactors & {
  key: string;
  label: string;
  /** Recorded unplanned downtime inside the period (minutes). */
  downtimeMinutes: number;
  /** Recorded planned stops inside the period (minutes). */
  plannedStopMinutes: number;
  stops: number;
  breakdowns: number;
  mttrMinutes: number | null;
  mtbfMinutes: number | null;
  mainLoss: { category: string; label: string; minutes: number } | null;
};

export type OeeTrendPoint = OeeFactors & {
  key: string;
  label: string;
  logs: number;
  plannedMinutes: number;
  runMinutes: number;
  totalQty: number;
  goodQty: number;
  downtimeMinutes: number;
};

export type OeeReport = {
  from: string;
  to: string;
  days: number;
  summary: OeeGroupRow;
  byMachine: OeeGroupRow[];
  byWorkCenter: OeeGroupRow[];
  byShift: OeeGroupRow[];
  byDay: OeeTrendPoint[];
  byWeek: OeeTrendPoint[];
  pareto: ParetoRow[];
  topReasons: { reason: string; category: string; categoryLabel: string; minutes: number; count: number }[];
  plannedStops: { minutes: number; count: number };
  reliability: Reliability;
  openStops: number;
  /** Lost run time on the logs (planned − run) not explained by recorded unplanned downtime. */
  unexplainedLossMinutes: number;
  coverage: { expectedSlots: number; loggedSlots: number } | null;
  notes: string[];
};

type Acc = {
  totals: OeeTotals;
  downtime: number;
  plannedStop: number;
  stops: number;
  failures: FailureInput[];
  lossByCategory: Map<string, number>;
  label: string;
};

function newAcc(label: string): Acc {
  return { totals: emptyTotals(), downtime: 0, plannedStop: 0, stops: 0, failures: [], lossByCategory: new Map(), label };
}

function groupRow(key: string, a: Acc): OeeGroupRow {
  const factors = oeeFactors(a.totals);
  const rel = reliability(a.failures, a.totals.runMinutes);
  let mainLoss: OeeGroupRow["mainLoss"] = null;
  for (const [category, minutes] of a.lossByCategory) {
    if (minutes > 0 && (!mainLoss || minutes > mainLoss.minutes)) mainLoss = { category, label: downtimeCategoryLabel(category), minutes: r2(minutes) };
  }
  return {
    key,
    label: a.label,
    ...roundTotals(a.totals),
    ...factors,
    downtimeMinutes: r2(a.downtime),
    plannedStopMinutes: r2(a.plannedStop),
    stops: a.stops,
    breakdowns: rel.failures,
    mttrMinutes: rel.mttrMinutes,
    mtbfMinutes: rel.mtbfMinutes,
    mainLoss,
  };
}

/** Worst OEE first (where the money is); unmeasured rows last. */
function byOeeAscending(a: OeeGroupRow, b: OeeGroupRow): number {
  const av = a.oee ?? Number.POSITIVE_INFINITY, bv = b.oee ?? Number.POSITIVE_INFINITY;
  return av - bv || a.label.localeCompare(b.label);
}

function trendPoint(key: string, label: string, t: OeeTotals, downtime: number): OeeTrendPoint {
  return {
    key, label, logs: t.logs, plannedMinutes: r2(t.plannedMinutes), runMinutes: r2(t.runMinutes),
    totalQty: r3(t.totalQty), goodQty: r3(t.goodQty), downtimeMinutes: r2(downtime), ...oeeFactors(t),
  };
}

const machineKey = (r: { machineId: number | null; workCenterId: number | null }) =>
  r.machineId ? `m${r.machineId}` : r.workCenterId ? `w${r.workCenterId}` : "none";
const machineKeyLabel = (r: { machineId: number | null; machineLabel: string | null; workCenterId: number | null; workCenterLabel: string | null }) =>
  r.machineId ? r.machineLabel ?? `Machine #${r.machineId}` : r.workCenterId ? `${r.workCenterLabel ?? `Work centre #${r.workCenterId}`} (whole work centre)` : "No machine";
const wcKey = (r: { workCenterId: number | null }) => (r.workCenterId ? `w${r.workCenterId}` : "none");
const wcKeyLabel = (r: { workCenterId: number | null; workCenterLabel: string | null }) =>
  r.workCenterId ? r.workCenterLabel ?? `Work centre #${r.workCenterId}` : "No work centre";

/**
 * Build the OEE report for the IST days `from`…`to` from production logs (OEE factors) and recorded
 * stoppages (downtime Pareto, MTTR / MTBF). Stoppages are clipped to the period; open ones run
 * until `now`. Breakdowns count as failures of the period they start in.
 *
 * `shiftWindows` (by shift key "s<id>") are the hours each shift ran on the days of the period;
 * with them the by-shift rows get the stop time and breakdowns inside their own hours (only on the
 * work centre a centre-specific shift covers, `shiftWorkCenters`). With `shiftFilterKey` the whole
 * report is limited to that shift: only stop time inside its windows (and on its work centre)
 * counts, so downtime, the Pareto and MTTR / MTBF match the shift's production logs.
 */
export function buildOeeReport(input: {
  from: string;
  to: string;
  now?: number;
  logs: OeeLogRow[];
  stops: OeeStopRow[];
  coverage?: { expectedSlots: number; loggedSlots: number } | null;
  shiftWindows?: Record<string, Interval[]>;
  /** The work centre each shift is limited to (null or missing: every work centre). */
  shiftWorkCenters?: Record<string, number | null>;
  shiftFilterKey?: string | null;
  /** The logs are filtered to one shift but its windows are unknown (stops then cover whole days). */
  shiftFiltered?: boolean;
}): OeeReport {
  const now = input.now ?? Date.now();
  const window: Interval = { start: istMidnight(input.from), end: istMidnight(addDays(input.to, 1)) };
  const days = dayList(input.from, input.to);
  const filterKey = input.shiftFilterKey ?? null;
  // Where stop time counts: the shift's own hours when the report is for one shift, else the calendar days.
  const periodWindows: Interval[] = filterKey !== null ? input.shiftWindows?.[filterKey] ?? [] : [window];
  const shiftCovers = (key: string, s: OeeStopRow) => {
    const wc = input.shiftWorkCenters?.[key] ?? null;
    return wc === null || s.workCenterId === wc;
  };

  const summary = newAcc("All machines");
  const machines = new Map<string, Acc>();
  const centres = new Map<string, Acc>();
  const shifts = new Map<string, Acc>();
  const dayTotals = new Map<string, OeeTotals>();
  const dayDowntime = new Map<string, number>();
  const get = (map: Map<string, Acc>, key: string, label: string) => {
    let a = map.get(key);
    if (!a) map.set(key, (a = newAcc(label)));
    return a;
  };

  for (const log of input.logs) {
    addLog(summary.totals, log);
    addLog(get(machines, machineKey(log), machineKeyLabel(log)).totals, log);
    addLog(get(centres, wcKey(log), wcKeyLabel(log)).totals, log);
    addLog(get(shifts, log.shiftId ? `s${log.shiftId}` : "none", log.shiftId ? log.shiftLabel ?? `Shift #${log.shiftId}` : "No shift").totals, log);
    let t = dayTotals.get(log.day);
    if (!t) dayTotals.set(log.day, (t = emptyTotals()));
    addLog(t, log);
  }

  const paretoMap = new Map<string, { minutes: number; count: number }>();
  const reasons = new Map<string, { reason: string; category: string; minutes: number; count: number }>();
  let plannedStopMinutes = 0, plannedStopCount = 0, openStops = 0, unplannedMinutes = 0;

  const addStopTo = (a: Acc, s: OeeStopRow, minutes: number, starts: boolean) => {
    a.stops += 1;
    if (s.isPlanned) a.plannedStop += minutes;
    else {
      a.downtime += minutes;
      a.lossByCategory.set(s.category, (a.lossByCategory.get(s.category) ?? 0) + minutes);
    }
    if (s.category === "BREAKDOWN" && !s.isPlanned && starts) a.failures.push({ start: s.start, end: s.end });
  };
  const minutesOf = (parts: Interval[]) => parts.reduce((sum, p) => sum + (p.end - p.start), 0) / MINUTE_MS;

  for (const s of input.stops) {
    if (filterKey !== null && !shiftCovers(filterKey, s)) continue;
    const end = s.end ?? Math.max(now, s.start);
    const parts = clipToWindows({ start: s.start, end }, periodWindows);
    const minutes = minutesOf(parts);
    const startsInPeriod = insideWindows(s.start, periodWindows);
    if (!parts.length && !startsInPeriod) continue;
    if (s.end === null) openStops += 1;
    for (const a of [get(machines, machineKey(s), machineKeyLabel(s)), get(centres, wcKey(s), wcKeyLabel(s)), summary]) {
      addStopTo(a, s, minutes, startsInPeriod);
    }
    // Each shift row gets the part of the stop inside its own hours (within the period's windows).
    if (input.shiftWindows) {
      for (const [key, acc] of shifts) {
        const wins = input.shiftWindows[key];
        if (!wins?.length || !shiftCovers(key, s)) continue;
        const own = parts.flatMap((p) => clipToWindows(p, wins));
        const starts = startsInPeriod && insideWindows(s.start, wins);
        if (!own.length && !starts) continue;
        addStopTo(acc, s, minutesOf(own), starts);
      }
    }
    if (s.isPlanned) {
      plannedStopMinutes += minutes;
      plannedStopCount += 1;
      continue;
    }
    unplannedMinutes += minutes;
    const p = paretoMap.get(s.category) ?? { minutes: 0, count: 0 };
    p.minutes += minutes;
    p.count += 1;
    paretoMap.set(s.category, p);
    const reasonText = (s.reason ?? "").trim();
    const rk = `${s.category}|${reasonText.toLowerCase()}`;
    const r = reasons.get(rk) ?? { reason: reasonText || "No reason given", category: s.category, minutes: 0, count: 0 };
    r.minutes += minutes;
    r.count += 1;
    reasons.set(rk, r);
    for (const iv of parts) {
      // In a one-shift report a night shift's morning belongs to the day the shift started, like its log.
      const home = filterKey !== null ? periodWindows.find((w) => iv.start >= w.start && iv.end <= w.end && w.end - w.start <= DAY_MS) : undefined;
      const split = home ? [{ day: istDay(home.start), minutes: (iv.end - iv.start) / MINUTE_MS }] : minutesByIstDay(iv);
      for (const part of split) dayDowntime.set(part.day, (dayDowntime.get(part.day) ?? 0) + part.minutes);
    }
  }

  const byDay = days.map((day) => trendPoint(day, shortDayLabel(day), dayTotals.get(day) ?? emptyTotals(), dayDowntime.get(day) ?? 0));
  const weeks = new Map<string, { totals: OeeTotals[]; downtime: number }>();
  for (const day of days) {
    const wk = weekStart(day);
    const w = weeks.get(wk) ?? { totals: [], downtime: 0 };
    const t = dayTotals.get(day);
    if (t) w.totals.push(t);
    w.downtime += dayDowntime.get(day) ?? 0;
    weeks.set(wk, w);
  }
  const byWeek = [...weeks.entries()].map(([wk, w]) => trendPoint(wk, `Wk ${shortDayLabel(wk)}`, sumTotals(w.totals), w.downtime));

  const summaryRow = groupRow("all", summary);
  const shiftRows = [...shifts.entries()].map(([k, a]) => {
    const row = groupRow(k, a);
    // Without the shift's hours (or for logs without a shift) stoppages cannot be placed in a shift.
    if (input.shiftWindows?.[k]?.length) return row;
    return { ...row, downtimeMinutes: 0, plannedStopMinutes: 0, stops: 0, breakdowns: 0, mttrMinutes: null, mtbfMinutes: null, mainLoss: null };
  });

  const loss = Math.max(0, summary.totals.plannedMinutes - summary.totals.runMinutes);
  const unexplained = Math.max(0, loss - unplannedMinutes);
  const notes: string[] = [];
  const t = summary.totals;
  if (t.logs === 0) {
    notes.push("No production logs in this period. OEE needs a shift-wise log per machine: planned and run minutes, ideal cycle time and good / reject counts.");
  }
  if (t.logsWithoutIdeal > 0) {
    notes.push(`${t.logsWithoutIdeal} log(s) produced parts without an ideal cycle time, so their speed is left out of performance. Set run minutes per unit on the item routing or enter the ideal cycle time on the log.`);
  }
  if (t.logsAboveIdeal > 0) {
    notes.push(`${t.logsAboveIdeal} log(s) beat their ideal cycle time; performance is capped at 100 % for them. Check those cycle times.`);
  }
  if (openStops > 0) notes.push(`${openStops} stoppage(s) are still open and are counted up to now.`);
  if (t.logs > 0 && input.stops.length === 0) {
    notes.push("No downtime was recorded in this period, so the loss Pareto is empty; availability comes only from the run minutes entered on the logs.");
  } else if (t.logs > 0 && unexplained > Math.max(30, 0.1 * loss)) {
    notes.push(`${fmtHours(unexplained)} of lost run time on the logs has no downtime record. Log stoppages with a reason so the Pareto shows the full picture.`);
  }
  if (input.coverage && input.coverage.expectedSlots > input.coverage.loggedSlots) {
    const missing = input.coverage.expectedSlots - input.coverage.loggedSlots;
    notes.push(`${missing} of ${input.coverage.expectedSlots} scheduled machine-shifts up to yesterday have no production log.`);
  }
  if (filterKey !== null) {
    notes.push(`Downtime, the Pareto and MTTR / MTBF count only stop time inside the hours of ${shifts.get(filterKey)?.label ?? "this shift"}.`);
  } else if (input.shiftFiltered) {
    notes.push("Downtime, the Pareto and MTTR / MTBF are not split by shift; they cover the whole day.");
  }

  return {
    from: input.from,
    to: input.to,
    days: days.length,
    summary: summaryRow,
    byMachine: [...machines.entries()].map(([k, a]) => groupRow(k, a)).sort(byOeeAscending),
    byWorkCenter: [...centres.entries()].map(([k, a]) => groupRow(k, a)).sort(byOeeAscending),
    byShift: shiftRows.sort(byOeeAscending),
    byDay,
    byWeek,
    pareto: pareto([...paretoMap.entries()].map(([key, v]) => ({ key, label: downtimeCategoryLabel(key), minutes: v.minutes, count: v.count }))),
    topReasons: [...reasons.values()]
      .filter((r) => r.minutes > 0)
      .sort((a, b) => b.minutes - a.minutes || b.count - a.count)
      .slice(0, 10)
      .map((r) => ({ ...r, minutes: r2(r.minutes), categoryLabel: downtimeCategoryLabel(r.category) })),
    plannedStops: { minutes: r2(plannedStopMinutes), count: plannedStopCount },
    reliability: reliability(summary.failures, summary.totals.runMinutes),
    openStops,
    unexplainedLossMinutes: r2(unexplained),
    coverage: input.coverage ?? null,
    notes,
  };
}
