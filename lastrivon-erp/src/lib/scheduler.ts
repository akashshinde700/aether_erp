/**
 * Finite-capacity production scheduling maths (round 3, A7). Pure: no database, no clock and no
 * server imports, so it is safe in client components and unit-testable.
 *
 * Model
 *  - Time is epoch milliseconds; working windows are half-open intervals [start, end).
 *  - Calendar of a resource: the active shifts that apply to it (plant-wide shifts, Shift.workCenterId
 *    null, plus the shifts of its own work centre) on the days of their daysMask (Mon..Sun), each
 *    shift minus its break (taken in the middle of the shift). A shift belongs to the IST day it
 *    starts on, so a night shift that starts the evening before a holiday still runs. Holidays have
 *    no shift. Without any applicable shift: Monday to Saturday from 09:00 IST.
 *  - Daily cap: a work centre offers capacityHoursPerDay × efficiencyPct / 100 hours per station per
 *    working day (the round-2 capacity rule); the first hours of the day's windows are used.
 *  - Downtime: closed stoppages (planned maintenance windows in particular) are cut out of the
 *    calendar. An open stoppage (endAt null, any category) makes the resource unavailable from its
 *    startAt onwards.
 *  - Resources: an operation with a machine needs that machine (one job at a time) and one station
 *    of the machine's work centre; one with only a work centre needs one of its parallelStations; one
 *    with neither runs on the plant calendar without a capacity check.
 *  - Jobs: a jobcard's operations run in sequence groups; operations with the same sequence number
 *    run in parallel and the next group starts when the whole group has finished. Jobs are placed
 *    one after another (the caller orders them: priority, due date, start date) at the earliest time
 *    every resource of the operation has a free station for its whole duration (gaps are filled).
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
/** India Standard Time is UTC+05:30 all year. */
export const IST_OFFSET_MS = 330 * MINUTE_MS;
/** Mon..Sun, "1" = working day; used when no shift applies. */
export const DEFAULT_WORKING_MASK = "1111110";
/** Start of the default working day (no shifts defined), minutes after IST midnight. */
export const DEFAULT_DAY_START_MINUTES = 9 * 60;
/** Length of the default working day when neither a shift nor a work-centre capacity applies. */
export const DEFAULT_DAY_HOURS = 8;
/** Duration of an operation without an estimate. */
export const DEFAULT_OPERATION_HOURS = 1;
export const DEFAULT_HORIZON_DAYS = 30;
export const MAX_HORIZON_DAYS = 120;
/** Longest window the load view and a manual plan accept, in days. */
export const MAX_LOAD_DAYS = 62;

export type Interval = { start: number; end: number };

export const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
export const r3 = (x: number) => Math.round((x + Number.EPSILON) * 1000) / 1000;

/* ───────────────────────────── IST days and clock ───────────────────────────── */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written as YYYY-MM-DD (2030-02-30 is false). */
export function isIsoDay(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DAY_RE.exec(v);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** IST calendar day (YYYY-MM-DD) of an instant. */
export function istDayKey(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant IST midnight starts the given calendar day. */
export function istMidnightMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`) - IST_OFFSET_MS;
}

export function addDayKey(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Monday … 6 = Sunday (the daysMask position). */
export function weekdayOf(day: string): number {
  return (new Date(`${day}T00:00:00.000Z`).getUTCDay() + 6) % 7;
}

/** Day key of a stored date-only value (UTC midnight of the IST day, e.g. Jobcard.endDate, Holiday.date). */
export function storedDayKey(d: Date | string | number): string {
  return new Date(d).toISOString().slice(0, 10);
}

/** "YYYY-MM-DDTHH:MM" in IST: the value a datetime-local input expects. */
export function istInputValue(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 16);
}

/** "28-12-2026" (IST) — the house DD-MM-YYYY form used in messages. */
export function fmtIstDay(ms: number): string {
  const [y, m, d] = istDayKey(ms).split("-");
  return `${d}-${m}-${y}`;
}

/** "28-12-2026 10:00" (IST). */
export function fmtIstDateTime(ms: number): string {
  return `${fmtIstDay(ms)} ${istInputValue(ms).slice(11, 16)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** "Mon 28 Dec" for a day key (locale-independent, hydration-safe). */
export function shortDayLabel(day: string): string {
  const [, m, d] = day.split("-");
  return `${WEEKDAYS[weekdayOf(day)]} ${Number(d)} ${MONTHS[Number(m) - 1] ?? ""}`;
}

/** "28 Dec, 10:00" (IST) for an instant. */
export function shortDateTimeLabel(ms: number): string {
  const local = istInputValue(ms);
  const [, m, d] = local.slice(0, 10).split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1] ?? ""}, ${local.slice(11, 16)}`;
}

const LOCAL_DT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ZONED_DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * A planner date-time from a form or an API caller: "YYYY-MM-DDTHH:MM[:SS]" without a zone is IST
 * wall-clock time; "YYYY-MM-DD" is IST midnight of that day; an ISO string with Z or an offset is
 * taken as it is. Anything else gives null.
 */
export function parsePlannerDateTime(v: unknown): number | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (isIsoDay(s)) return istMidnightMs(s);
  const m = LOCAL_DT_RE.exec(s);
  if (m) {
    if (!isIsoDay(`${m[1]}-${m[2]}-${m[3]}`)) return null;
    const h = Number(m[4]), mi = Number(m[5]), sec = Number(m[6] ?? 0);
    if (h > 23 || mi > 59 || sec > 59) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), h, mi, sec) - IST_OFFSET_MS;
  }
  if (!ZONED_DT_RE.test(s)) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

/** Round an instant up to the next whole minute. */
export const ceilToMinute = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

/* ───────────────────────────── shifts ───────────────────────────── */

const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** "06:00" → 360; null for anything that is not a 24-hour clock time. */
export function parseHHMM(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = HHMM_RE.exec(v.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Gross shift length in minutes (1…1440); an end at or before the start runs into the next day. */
export function shiftSpanMinutes(startTime: string, endTime: string): number {
  const a = parseHHMM(startTime), b = parseHHMM(endTime);
  if (a === null || b === null) return 0;
  const span = b - a;
  return span > 0 ? span : span + 24 * 60;
}

export function isValidMask(mask: unknown): mask is string {
  return typeof mask === "string" && /^[01]{7}$/.test(mask) && mask.includes("1");
}

export type ShiftLike = { startTime: string; endTime: string; breakMinutes?: number | null; daysMask: string };

/** Working windows of one shift starting on a day: the span minus the break, taken in the middle. */
export function shiftDayWindows(day: string, s: ShiftLike): Interval[] {
  const startMin = parseHHMM(s.startTime);
  const span = shiftSpanMinutes(s.startTime, s.endTime);
  if (startMin === null || span <= 0) return [];
  const start = istMidnightMs(day) + startMin * MINUTE_MS;
  const brk = Math.min(Math.max(0, Math.round(Number(s.breakMinutes ?? 0) || 0)), span);
  if (brk >= span) return [];
  if (brk === 0) return [{ start, end: start + span * MINUTE_MS }];
  const first = Math.floor((span - brk) / 2);
  return [
    { start, end: start + first * MINUTE_MS },
    { start: start + (first + brk) * MINUTE_MS, end: start + span * MINUTE_MS },
  ].filter((w) => w.end > w.start);
}

/* ───────────────────────────── intervals ───────────────────────────── */

/** Sorted union; touching intervals are joined. */
export function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = list.filter((iv) => iv.end > iv.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start <= last.end) last.end = Math.max(last.end, iv.end);
    else out.push({ start: iv.start, end: iv.end });
  }
  return out;
}

/** `base` (sorted, disjoint) with every part covered by `cuts` removed. */
export function subtractIntervals(base: Interval[], cuts: Interval[]): Interval[] {
  const c = mergeIntervals(cuts);
  if (!c.length) return base.map((b) => ({ ...b }));
  const out: Interval[] = [];
  for (const b of base) {
    let cur = b.start;
    for (const x of c) {
      if (x.end <= cur) continue;
      if (x.start >= b.end) break;
      if (x.start > cur) out.push({ start: cur, end: Math.min(x.start, b.end) });
      cur = Math.max(cur, x.end);
      if (cur >= b.end) break;
    }
    if (cur < b.end) out.push({ start: cur, end: b.end });
  }
  return out;
}

export function clipIntervals(list: Interval[], from: number, to: number): Interval[] {
  const out: Interval[] = [];
  for (const iv of list) {
    const start = Math.max(iv.start, from), end = Math.min(iv.end, to);
    if (end > start) out.push({ start, end });
  }
  return out;
}

/** The first `capMs` of working time of sorted windows. */
export function capIntervals(list: Interval[], capMs: number): Interval[] {
  const out: Interval[] = [];
  let left = Math.max(0, capMs);
  for (const iv of list) {
    if (left <= 0) break;
    const len = iv.end - iv.start;
    if (len <= left) {
      out.push({ ...iv });
      left -= len;
    } else {
      out.push({ start: iv.start, end: iv.start + left });
      left = 0;
    }
  }
  return out;
}

export function overlapMs(a: Interval, b: Interval): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/** Most intervals running at the same instant inside `window` (half-open: touching ones do not overlap). */
export function maxConcurrency(intervals: Interval[], window: Interval): number {
  const events: [number, number][] = [];
  for (const iv of intervals) {
    const s = Math.max(iv.start, window.start), e = Math.min(iv.end, window.end);
    if (s < e) events.push([s, 1], [e, -1]);
  }
  if (!events.length) return 0;
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0, max = 0;
  for (const [, d] of events) {
    cur += d;
    if (cur > max) max = cur;
  }
  return max;
}

/* ───────────────────────────── calendars ───────────────────────────── */

export type CalendarSpec = {
  /** The active shifts that apply to the resource (plant-wide plus its work centre's). */
  shifts: ShiftLike[];
  /** IST day keys without work. */
  holidays: ReadonlySet<string>;
  /** Working minutes per station per business day (null = whatever the shifts give). */
  dailyCapMinutes: number | null;
  /** Length of the default 09:00 day when no shift applies (minutes). */
  defaultDayMinutes?: number;
  /** Downtime cut out of the calendar; an open stoppage runs to +Infinity. */
  blocked: Interval[];
};

/** Working windows of a resource between two instants (sorted, disjoint). */
export function buildWindows(spec: CalendarSpec, fromMs: number, toMs: number): Interval[] {
  if (!(toMs > fromMs) || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) return [];
  const shifts = spec.shifts.filter((s) => isValidMask(s.daysMask) && parseHHMM(s.startTime) !== null && parseHHMM(s.endTime) !== null);
  const defaultMinutes = Math.min(24 * 60, Math.max(1, Math.round(spec.defaultDayMinutes ?? spec.dailyCapMinutes ?? DEFAULT_DAY_HOURS * 60)));
  const lastDay = istDayKey(toMs);
  const all: Interval[] = [];
  // From the day before: a night shift that started yesterday is still running.
  for (let day = addDayKey(istDayKey(fromMs), -1), guard = 0; day <= lastDay && guard < 4000; day = addDayKey(day, 1), guard += 1) {
    if (spec.holidays.has(day)) continue;
    const wd = weekdayOf(day);
    let dayWindows: Interval[] = [];
    if (shifts.length) {
      for (const s of shifts) if (s.daysMask[wd] === "1") dayWindows.push(...shiftDayWindows(day, s));
    } else if (DEFAULT_WORKING_MASK[wd] === "1") {
      const start = istMidnightMs(day) + DEFAULT_DAY_START_MINUTES * MINUTE_MS;
      dayWindows.push({ start, end: start + defaultMinutes * MINUTE_MS });
    }
    dayWindows = mergeIntervals(dayWindows);
    if (spec.dailyCapMinutes !== null) dayWindows = capIntervals(dayWindows, spec.dailyCapMinutes * MINUTE_MS);
    all.push(...dayWindows);
  }
  let windows = mergeIntervals(all);
  if (spec.blocked.length) windows = subtractIntervals(windows, spec.blocked);
  return clipIntervals(windows, fromMs, toMs);
}

/** Index of the first window that ends after `t` (windows sorted). */
function firstEndingAfter(windows: Interval[], t: number): number {
  let lo = 0, hi = windows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (windows[mid].end <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First working instant at or after `t`; null when the windows have run out. */
export function snapForward(windows: Interval[], t: number): number | null {
  const i = firstEndingAfter(windows, t);
  if (i >= windows.length) return null;
  return Math.max(t, windows[i].start);
}

/** The instant `ms` of working time after `start`; null when the windows run out first. */
export function addWorkingTime(windows: Interval[], start: number, ms: number): number | null {
  let i = firstEndingAfter(windows, start);
  if (i >= windows.length) return null;
  let cur = Math.max(start, windows[i].start);
  let left = Math.max(0, ms);
  while (i < windows.length) {
    const avail = windows[i].end - cur;
    if (left <= avail) return cur + left;
    left -= avail;
    i += 1;
    if (i < windows.length) cur = windows[i].start;
  }
  return null;
}

/** Working time (ms) inside [a, b). */
export function workingTimeBetween(windows: Interval[], a: number, b: number): number {
  if (!(b > a)) return 0;
  let total = 0;
  for (let i = firstEndingAfter(windows, a); i < windows.length && windows[i].start < b; i += 1) {
    total += overlapMs(windows[i], { start: a, end: b });
  }
  return total;
}

/** Minutes an operation takes: its estimate in hours, else one hour (at least one minute). */
export function operationMinutes(estimatedHours: unknown): number {
  const h = Number(estimatedHours ?? 0);
  const hours = Number.isFinite(h) && h > 0 ? h : DEFAULT_OPERATION_HOURS;
  return Math.max(1, Math.round(hours * 60));
}

/** Minutes still to run on an operation in progress: estimate (else 1 h) less the hours booked. */
export function remainingMinutes(estimatedHours: unknown, actualHours: unknown): number {
  const actual = Number(actualHours ?? 0);
  const done = Number.isFinite(actual) && actual > 0 ? Math.round(actual * 60) : 0;
  return Math.max(0, operationMinutes(estimatedHours) - done);
}

/** Working minutes per station per day of a work centre: hours × efficiency (the round-2 station rule). */
export function dailyCapMinutes(capacityHoursPerDay: unknown, efficiencyPct: unknown): number {
  const h = Number(capacityHoursPerDay ?? 0), e = Number(efficiencyPct ?? 100);
  const hours = Number.isFinite(h) && h > 0 ? h : 0;
  const eff = Number.isFinite(e) && e > 0 ? e : 0;
  return Math.max(0, Math.round(hours * (eff / 100) * 60));
}

/* ───────────────────────────── resources ───────────────────────────── */

export type ResourceKind = "MACHINE" | "WORK_CENTER" | "PLANT";

export const machineKey = (id: number) => `M:${id}`;
export const workCenterKey = (id: number) => `W:${id}`;
export const PLANT_KEY = "P";

export function resourceKindOf(key: string): ResourceKind {
  return key.startsWith("M:") ? "MACHINE" : key.startsWith("W:") ? "WORK_CENTER" : "PLANT";
}

/**
 * The resources an operation needs, the calendar resource first: its machine and that machine's
 * work centre; else its work centre; else the plant calendar (no capacity check).
 */
export function operationResourceKeys(
  op: { machineId: number | null; workCenterId: number | null },
  machineWorkCenter: (machineId: number) => number | null,
): string[] {
  if (op.machineId) {
    const wc = machineWorkCenter(op.machineId) ?? op.workCenterId;
    return wc ? [machineKey(op.machineId), workCenterKey(wc)] : [machineKey(op.machineId)];
  }
  if (op.workCenterId) return [workCenterKey(op.workCenterId)];
  return [PLANT_KEY];
}

export type EngineResource = {
  key: string;
  label: string;
  /** Jobs that may run at the same instant (1 for a machine, parallel stations for a work centre). */
  capacity: number;
  windows: Interval[];
  /** Refused outright (retired machine, inactive work centre, no capacity): the 422 reason. */
  unavailable: string | null;
  /** An open stoppage: nothing runs from `at` onwards. */
  blockedFrom: { at: number; reason: string } | null;
};

export type EngineBooking = { opId: number | null; resourceKeys: string[]; start: number; end: number; label: string };

export type EngineOp = {
  id: number;
  sequence: number;
  label: string;
  resourceKeys: string[];
  /** Working minutes to place (PLACE) or still to run (RUNNING). */
  minutes: number;
  /** PLACE: schedule it; FIXED: keep its stored window; RUNNING: in progress, occupies its resource from the start of the plan. */
  mode: "PLACE" | "FIXED" | "RUNNING";
  fixed?: Interval | null;
};

export type EngineJob = { id: number; label: string; earliest: number; due: number | null; ops: EngineOp[] };

export type EnginePlacement = { opId: number; jobId: number; start: number; end: number; resourceKeys: string[] };
export type EngineFailure = { opId: number; jobId: number; reason: string; status: number };
export type EngineJobOutcome = {
  id: number;
  start: number | null;
  finish: number | null;
  late: boolean;
  lateDays: number;
  placed: number;
  failed: number;
};

export type EngineResult = {
  placements: EnginePlacement[];
  failures: EngineFailure[];
  /** Everything holding capacity after the run: fixed bookings, running work and the new placements. */
  occupancy: EngineBooking[];
  jobs: EngineJobOutcome[];
};

function fmtHours(minutes: number): string {
  return `${r2(minutes / 60)} h`;
}

/** Days a finish is past a due instant (end of the due day), counted in IST calendar days. */
export function lateDaysOf(finish: number, due: number | null): number {
  if (due === null || finish <= due) return 0;
  const finishDay = istDayKey(finish - 1);
  const dueDay = istDayKey(due - 1);
  return Math.max(1, Math.round((Date.parse(`${finishDay}T00:00:00.000Z`) - Date.parse(`${dueDay}T00:00:00.000Z`)) / DAY_MS));
}

/** First booking on any of the keys that leaves no free station for [start, end), or null. */
export function findConflict(
  occupancy: ReadonlyMap<string, EngineBooking[]>,
  candidate: { resourceKeys: string[]; start: number; end: number },
  capacityOf: (key: string) => number,
): EngineBooking | null {
  for (const key of candidate.resourceKeys) {
    const cap = capacityOf(key);
    if (!Number.isFinite(cap)) continue;
    const list = occupancy.get(key) ?? [];
    if (maxConcurrency(list, candidate) >= cap) {
      return list.find((b) => b.start < candidate.end && candidate.start < b.end) ?? list[0] ?? null;
    }
  }
  return null;
}

export function addOccupancy(occupancy: Map<string, EngineBooking[]>, booking: EngineBooking): void {
  for (const key of booking.resourceKeys) {
    const list = occupancy.get(key);
    if (list) list.push(booking);
    else occupancy.set(key, [booking]);
  }
}

/** Group operations by sequence number, in sequence order. */
export function sequenceGroups<T extends { sequence: number }>(ops: T[]): T[][] {
  const map = new Map<number, T[]>();
  for (const op of ops) {
    const g = map.get(op.sequence);
    if (g) g.push(op);
    else map.set(op.sequence, [op]);
  }
  return [...map.keys()].sort((a, b) => a - b).map((k) => map.get(k)!);
}

/**
 * Run the finite scheduler. `bookings` are capacity already taken by work outside the jobs (other
 * committed schedules); `running` is work in progress outside the jobs. Jobs are placed in the
 * order given.
 */
export function runSchedule(input: {
  fromMs: number;
  horizonEnd: number;
  resources: ReadonlyMap<string, EngineResource>;
  bookings: EngineBooking[];
  running: { opId: number; resourceKeys: string[]; minutes: number; label: string }[];
  jobs: EngineJob[];
}): EngineResult {
  const { fromMs, horizonEnd, resources } = input;
  const occupancy = new Map<string, EngineBooking[]>();
  const allBookings: EngineBooking[] = [];
  const book = (b: EngineBooking) => {
    addOccupancy(occupancy, b);
    allBookings.push(b);
  };

  /** Work in progress: from the plan start for the time it still needs (null = cannot finish in the horizon). */
  const runningInterval = (keys: string[], minutes: number): Interval | null => {
    const primary = resources.get(keys[0]);
    if (minutes <= 0) return { start: fromMs, end: fromMs };
    if (!primary || primary.unavailable) return null;
    const start = snapForward(primary.windows, fromMs);
    if (start === null) return null;
    const end = addWorkingTime(primary.windows, start, minutes * MINUTE_MS);
    return end === null ? null : { start, end };
  };

  for (const b of input.bookings) if (b.end > fromMs) book(b);
  for (const r of input.running) {
    const iv = runningInterval(r.resourceKeys, r.minutes);
    if (iv && iv.end > iv.start) book({ opId: r.opId, resourceKeys: r.resourceKeys, start: iv.start, end: iv.end, label: r.label });
    else if (!iv) book({ opId: r.opId, resourceKeys: r.resourceKeys, start: fromMs, end: horizonEnd, label: r.label });
  }
  // Fixed and running operations of the jobs hold their capacity before anything is placed.
  const jobFixed = new Map<number, Interval | null>();
  for (const job of input.jobs) {
    for (const op of job.ops) {
      if (op.mode === "FIXED") {
        const iv = op.fixed ?? null;
        jobFixed.set(op.id, iv);
        if (iv && iv.end > fromMs) book({ opId: op.id, resourceKeys: op.resourceKeys, start: iv.start, end: iv.end, label: op.label });
      } else if (op.mode === "RUNNING") {
        const iv = runningInterval(op.resourceKeys, op.minutes);
        jobFixed.set(op.id, iv);
        if (iv && iv.end > iv.start) book({ opId: op.id, resourceKeys: op.resourceKeys, start: iv.start, end: iv.end, label: op.label });
        else if (!iv) book({ opId: op.id, resourceKeys: op.resourceKeys, start: fromMs, end: horizonEnd, label: op.label });
      }
    }
  }

  /**
   * Earliest slot of an operation from `readyAt`. `deadline`: a later operation of the same job keeps
   * its committed slot (fill mode), so this one must finish by then.
   */
  const place = (op: EngineOp, readyAt: number, deadline: { at: number; label: string } | null = null): { ok: true; start: number; end: number } | { ok: false; reason: string; status: number } => {
    const rs = op.resourceKeys.map((k) => resources.get(k));
    const missing = rs.findIndex((r) => !r);
    if (missing >= 0) return { ok: false, reason: `Resource ${op.resourceKeys[missing]} is not known`, status: 422 };
    const list = rs as EngineResource[];
    const refused = list.find((r) => r.unavailable);
    if (refused) return { ok: false, reason: refused.unavailable!, status: 422 };
    const primary = list[0];
    const ms = op.minutes * MINUTE_MS;
    const candidates = new Set<number>([readyAt]);
    for (const r of list) for (const b of occupancy.get(r.key) ?? []) if (b.end > readyAt) candidates.add(b.end);
    const tried = new Set<number>();
    let pastDeadline = false;
    for (const c of [...candidates].sort((a, b) => a - b)) {
      const t = snapForward(primary.windows, c);
      if (t === null) break;
      if (tried.has(t)) continue;
      tried.add(t);
      const end = addWorkingTime(primary.windows, t, ms);
      if (end === null) break;
      // Later candidates only finish later: nothing after this one meets the deadline either.
      if (deadline && end > deadline.at) {
        pastDeadline = true;
        break;
      }
      const iv = { start: t, end };
      if (list.every((r) => maxConcurrency(occupancy.get(r.key) ?? [], iv) < r.capacity)) return { ok: true, start: t, end };
    }
    if (pastDeadline && deadline) {
      return {
        ok: false,
        reason: `It cannot finish before ${deadline.label} starts (${fmtIstDateTime(deadline.at)}), which keeps its committed slot — select the jobcard to re-plan it in full, or move ${deadline.label}`,
        status: 409,
      };
    }
    const blocked = list.find((r) => r.blockedFrom && r.blockedFrom.at < horizonEnd);
    if (blocked) {
      const already = blocked.blockedFrom!.at <= readyAt;
      return { ok: false, reason: already ? blocked.blockedFrom!.reason : `${blocked.blockedFrom!.reason}; the ${fmtHours(op.minutes)} operation does not fit before it`, status: 422 };
    }
    return { ok: false, reason: `No free slot on ${primary.label} for ${fmtHours(op.minutes)} before ${fmtIstDay(horizonEnd)} (end of the planning horizon)`, status: 409 };
  };

  const placements: EnginePlacement[] = [];
  const failures: EngineFailure[] = [];
  const outcomes: EngineJobOutcome[] = [];
  for (const job of input.jobs) {
    let readyAt = Math.max(fromMs, job.earliest);
    let blockedBy: string | null = null;
    let first: number | null = null;
    let last: number | null = null;
    let placed = 0, failed = 0;
    const seen = (iv: Interval | null | undefined) => {
      if (!iv || !(iv.end > fromMs)) return;
      first = first === null ? Math.max(iv.start, fromMs) : Math.min(first, Math.max(iv.start, fromMs));
      last = last === null ? iv.end : Math.max(last, iv.end);
    };
    const groups = sequenceGroups(job.ops);
    // Fill mode keeps the committed slots of some operations (FIXED): an operation placed in an
    // earlier sequence group must finish before the first of them in any later group starts.
    const fixedAfter: ({ at: number; label: string } | null)[] = groups.map(() => null);
    let nextFixed: { at: number; label: string } | null = null;
    for (let gi = groups.length - 1; gi >= 0; gi -= 1) {
      fixedAfter[gi] = nextFixed;
      for (const op of groups[gi]) {
        const iv = op.mode === "FIXED" ? jobFixed.get(op.id) : null;
        if (iv && iv.end > fromMs && (!nextFixed || iv.start < nextFixed.at)) nextFixed = { at: iv.start, label: op.label };
      }
    }
    for (const [gi, group] of groups.entries()) {
      let groupEnd = readyAt;
      const groupFailures: string[] = [];
      for (const op of group) {
        if (op.mode !== "PLACE") {
          const iv = jobFixed.get(op.id);
          if (op.mode === "RUNNING" && iv === null) groupFailures.push(`${op.label} (in progress, cannot finish within the horizon)`);
          else if (iv) {
            groupEnd = Math.max(groupEnd, iv.end);
            seen(iv);
          }
          continue;
        }
        if (blockedBy) {
          failures.push({ opId: op.id, jobId: job.id, reason: `Waits for ${blockedBy}, which could not be scheduled`, status: 409 });
          failed += 1;
          continue;
        }
        const res = place(op, readyAt, fixedAfter[gi]);
        if (res.ok) {
          const b = { opId: op.id, resourceKeys: op.resourceKeys, start: res.start, end: res.end, label: op.label };
          book(b);
          placements.push({ opId: op.id, jobId: job.id, start: res.start, end: res.end, resourceKeys: op.resourceKeys });
          groupEnd = Math.max(groupEnd, res.end);
          seen(b);
          placed += 1;
        } else {
          failures.push({ opId: op.id, jobId: job.id, reason: res.reason, status: res.status });
          groupFailures.push(op.label);
          failed += 1;
        }
      }
      if (groupFailures.length && !blockedBy) blockedBy = groupFailures.join(" and ");
      readyAt = groupEnd;
    }
    const finish: number | null = last;
    const lateDays = finish === null ? 0 : lateDaysOf(finish, job.due);
    outcomes.push({ id: job.id, start: first, finish, late: lateDays > 0, lateDays, placed, failed });
  }
  return { placements, failures, occupancy: allBookings, jobs: outcomes };
}

/** Sort key of a job: priority (urgent first), then due date, start date and number. */
export const PRIORITY_RANK: Record<string, number> = { URGENT: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

export function compareJobs(
  a: { priority: string; due: number | null; earliest: number | null; number: string; id: number },
  b: { priority: string; due: number | null; earliest: number | null; number: string; id: number },
): number {
  const pa = PRIORITY_RANK[a.priority] ?? 2, pb = PRIORITY_RANK[b.priority] ?? 2;
  if (pa !== pb) return pa - pb;
  const da = a.due ?? Number.POSITIVE_INFINITY, db = b.due ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da - db;
  const ea = a.earliest ?? Number.POSITIVE_INFINITY, eb = b.earliest ?? Number.POSITIVE_INFINITY;
  if (ea !== eb) return ea - eb;
  return a.number.localeCompare(b.number) || a.id - b.id;
}

/** Utilisation tone of a load cell. */
export function loadTone(bookedHours: number, availableHours: number): "empty" | "ok" | "warn" | "over" | "none" {
  if (availableHours <= 0) return bookedHours > 0 ? "over" : "none";
  if (bookedHours <= 0) return "empty";
  const pct = (bookedHours / availableHours) * 100;
  return pct > 100 + 1e-9 ? "over" : pct >= 85 ? "warn" : "ok";
}
