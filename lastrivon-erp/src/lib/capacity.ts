/**
 * Routing and capacity maths (pure: no database access, safe on client and server).
 *
 *  - Standard time / cost of an item routing: per unit, each operation takes
 *    setupMinutes / batchQty + runMinutesPerUnit, priced at its work center's cost per hour
 *    (an outsourced step with a job-work rate is priced at that rate instead).
 *  - Jobcard operation estimate: (setup + run × qty) / 60 hours.
 *  - Work center capacity: capacityHoursPerDay × parallelStations × efficiencyPct / 100 per
 *    working day. Working days come from the shift days mask (Mon..Sun, default Mon–Sat) minus
 *    plant holidays.
 *  - Load: the remaining hours of an open operation are spread evenly over the working days of
 *    its window (operation plan, else jobcard start..end, else the due date), never before today.
 *    A plan may start on a later day than today; load due between today and that day is shown
 *    as "before the plan start", never as past due.
 *  - Forward schedule: places a jobcard's operations one after another on their work centers'
 *    calendars (infinite capacity), giving JobcardOperation.plannedStart / plannedEnd.
 *
 * All dates are calendar days held as UTC midnight of the IST day (lib/format businessDay()).
 */
import { businessDay } from "./format";

const DAY_MS = 86_400_000;
const EPS = 1e-9;

/** Mon..Sun, "1" = working day. Default: Monday to Saturday (Sunday off). */
export const DEFAULT_WORKING_MASK = "1111110";
export const WEEKDAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
/** Hours per day assumed for a step without a usable work center (scheduling only). */
export const FALLBACK_HOURS_PER_DAY = 8;
/** Utilisation above this share of capacity is shown as a warning (amber). */
export const WARN_UTILISATION_PCT = 85;

export const WORK_CENTER_KINDS = ["MACHINE", "LABOUR", "ASSEMBLY", "OUTSOURCE"] as const;
export type WorkCenterKindKey = (typeof WORK_CENTER_KINDS)[number];
export const WORK_CENTER_KIND_LABEL: Record<WorkCenterKindKey, string> = {
  MACHINE: "Machine",
  LABOUR: "Labour / manual",
  ASSEMBLY: "Assembly",
  OUTSOURCE: "Outsourced",
};
/** Item types that are made in house and can carry a routing. */
export const ROUTABLE_ITEM_TYPES = ["FINISHED", "SEMI_FINISHED"] as const;
export const ITEM_TYPE_LABEL: Record<string, string> = {
  FINISHED: "Finished good",
  SEMI_FINISHED: "Sub-assembly",
  RAW_MATERIAL: "Raw material",
  CONSUMABLE: "Consumable",
  SERVICE: "Service",
};

/** A number as stored or typed: number, numeric string or a Prisma Decimal. */
export type Numeric = number | string | { toString(): string } | null | undefined;

export const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
export const r3 = (x: number) => Math.round((x + Number.EPSILON) * 1000) / 1000;
const nonNeg = (x: unknown) => {
  const n = Number(x ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/* ───────────────────────── routing standard time & cost ───────────────────────── */

export type RoutingStepInput = {
  setupMinutes: Numeric;
  runMinutesPerUnit: Numeric;
  queueMinutes?: Numeric;
  moveMinutes?: Numeric;
  /** Cost per hour of the step's work center (null / 0 = not priced). */
  costPerHour?: Numeric;
  isOutsourced?: boolean;
  /** Job-work charge per unit for an outsourced step; when set it replaces the time-based cost. */
  outsourceRate?: Numeric;
};

export type CostBasis = "WORK_CENTER" | "OUTSOURCE" | "NONE";

export type RoutingStepStandard = {
  /** setup / batch qty + run, minutes per unit. */
  minutesPerUnit: number;
  /** Standard cost of this step per unit (₹, 2 decimals). */
  costPerUnit: number;
  costBasis: CostBasis;
  /** True when the step takes time but has no rate, so the routing cost is understated. */
  unpriced: boolean;
  /** setup + run × batch qty, minutes (machine time for the batch). */
  batchMinutes: number;
  /** batch minutes + queue + move: elapsed lead time of the step for the batch. */
  leadMinutes: number;
};

export type RoutingStandard = {
  batchQty: number;
  steps: RoutingStepStandard[];
  setupMinutes: number;
  runMinutesPerUnit: number;
  queueMinutes: number;
  moveMinutes: number;
  minutesPerUnit: number;
  hoursPerUnit: number;
  costPerUnit: number;
  /** Machine / labour hours for the whole batch (setup + run × qty). */
  batchHours: number;
  /** Elapsed hours for the batch including queue and move time. */
  leadTimeHours: number;
  unpricedSteps: number;
};

/** A usable batch size: positive and finite, else 1. */
export function normaliseBatchQty(qty: unknown): number {
  const n = Number(qty);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/** Standard time and cost of one routing step for a batch size. */
export function stepStandard(step: RoutingStepInput, batchQty: number): RoutingStepStandard {
  const qty = normaliseBatchQty(batchQty);
  const setup = nonNeg(step.setupMinutes);
  const run = nonNeg(step.runMinutesPerUnit);
  const queue = nonNeg(step.queueMinutes);
  const move = nonNeg(step.moveMinutes);
  const minutesPerUnit = setup / qty + run;
  const rate = nonNeg(step.costPerHour);
  const outsourceRate = step.outsourceRate === null || step.outsourceRate === undefined || step.outsourceRate === ""
    ? null
    : nonNeg(step.outsourceRate);
  let costBasis: CostBasis = "NONE";
  let costPerUnit = 0;
  if (step.isOutsourced && outsourceRate !== null) {
    costBasis = "OUTSOURCE";
    costPerUnit = r2(outsourceRate);
  } else if (rate > 0) {
    costBasis = "WORK_CENTER";
    costPerUnit = r2((minutesPerUnit / 60) * rate);
  }
  const batchMinutes = setup + run * qty;
  return {
    minutesPerUnit: r3(minutesPerUnit),
    costPerUnit,
    costBasis,
    unpriced: costBasis === "NONE" && (minutesPerUnit > EPS || Boolean(step.isOutsourced)),
    batchMinutes: r3(batchMinutes),
    leadMinutes: r3(batchMinutes + queue + move),
  };
}

/**
 * Standard time and cost per unit of a routing: Σ (setup / batch qty + run) minutes, priced
 * at each step's work center cost per hour. Step costs are rounded to paise and the total is
 * their sum, so a printed routing always adds up.
 */
export function routingStandard(steps: RoutingStepInput[], batchQty: number): RoutingStandard {
  const qty = normaliseBatchQty(batchQty);
  const out = steps.map((s) => stepStandard(s, qty));
  let setup = 0;
  let run = 0;
  let queue = 0;
  let move = 0;
  let minutes = 0;
  for (const s of steps) {
    setup += nonNeg(s.setupMinutes);
    run += nonNeg(s.runMinutesPerUnit);
    queue += nonNeg(s.queueMinutes);
    move += nonNeg(s.moveMinutes);
    minutes += nonNeg(s.setupMinutes) / qty + nonNeg(s.runMinutesPerUnit);
  }
  const batchMinutes = setup + run * qty;
  return {
    batchQty: qty,
    steps: out,
    setupMinutes: r3(setup),
    runMinutesPerUnit: r3(run),
    queueMinutes: r3(queue),
    moveMinutes: r3(move),
    minutesPerUnit: r3(minutes),
    hoursPerUnit: r3(minutes / 60),
    costPerUnit: r2(out.reduce((sum, s) => sum + s.costPerUnit, 0)),
    batchHours: r3(batchMinutes / 60),
    leadTimeHours: r3((batchMinutes + queue + move) / 60),
    unpricedSteps: out.filter((s) => s.unpriced).length,
  };
}

/** Estimated hours of a jobcard operation made from a routing step: (setup + run × qty) / 60. */
export function operationEstimatedHours(setupMinutes: Numeric, runMinutesPerUnit: Numeric, qty: Numeric): number {
  return r3((nonNeg(setupMinutes) + nonNeg(runMinutesPerUnit) * nonNeg(qty)) / 60);
}

/** Hours still to do on an operation: estimate minus actual (never negative). */
export function remainingHours(estimatedHours: unknown, actualHours: unknown): number {
  return r3(Math.max(0, nonNeg(estimatedHours) - nonNeg(actualHours)));
}

/* ───────────────────────────── calendar ───────────────────────────── */

/** UTC midnight of the IST calendar day of `d` (how the app stores calendar dates). */
export function istDay(d: Date | string): Date {
  const dt = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(dt.getTime())) throw new Error("Invalid date");
  return businessDay(dt);
}

/** YYYY-MM-DD of a calendar day held as UTC midnight. */
export const dayKey = (d: Date): string => d.toISOString().slice(0, 10);
export const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * DAY_MS);
/** 0 = Monday … 6 = Sunday. */
export const weekdayIndex = (d: Date): number => (d.getUTCDay() + 6) % 7;
/** Monday of the week that contains `d`. */
export const mondayOf = (d: Date): Date => addDays(d, -weekdayIndex(d));

/** A 7-character Mon..Sun mask of 0/1 with at least one working day, else the default. */
export function normaliseMask(mask: string | null | undefined): string {
  const m = (mask ?? "").trim();
  return /^[01]{7}$/.test(m) && m.includes("1") ? m : DEFAULT_WORKING_MASK;
}

/** Union of valid masks (a day is working if any shift works it); null when none is valid. */
export function unionMasks(masks: (string | null | undefined)[]): string | null {
  const valid = masks.map((m) => (m ?? "").trim()).filter((m) => /^[01]{7}$/.test(m) && m.includes("1"));
  if (!valid.length) return null;
  return Array.from({ length: 7 }, (_, i) => (valid.some((m) => m[i] === "1") ? "1" : "0")).join("");
}

/** "Mon–Sat", "Mon–Fri", "Mon, Wed, Fri" … for a mask. */
export function describeMask(mask: string): string {
  const m = normaliseMask(mask);
  const on = [...m].map((c, i) => (c === "1" ? i : -1)).filter((i) => i >= 0);
  const contiguous = on.every((v, i) => i === 0 || v === on[i - 1] + 1);
  if (on.length === 7) return "Every day";
  if (on.length > 2 && contiguous) return `${WEEKDAY_SHORT[on[0]]}–${WEEKDAY_SHORT[on[on.length - 1]]}`;
  return on.map((i) => WEEKDAY_SHORT[i]).join(", ");
}

export type WorkCalendar = { mask: string; holidays: ReadonlySet<string> };

export function makeCalendar(mask: string | null | undefined, holidays: Iterable<Date | string> = []): WorkCalendar {
  const set = new Set<string>();
  for (const h of holidays) set.add(typeof h === "string" ? h.slice(0, 10) : dayKey(istDay(h)));
  return { mask: normaliseMask(mask), holidays: set };
}

export function isWorkingDay(d: Date, cal: WorkCalendar): boolean {
  return cal.mask[weekdayIndex(d)] === "1" && !cal.holidays.has(dayKey(d));
}

/** First working day on or after `d` (searches a year); null when none. */
export function nextWorkingDay(d: Date, cal: WorkCalendar): Date | null {
  let cur = d;
  for (let i = 0; i < 370; i += 1) {
    if (isWorkingDay(cur, cal)) return cur;
    cur = addDays(cur, 1);
  }
  return null;
}

/** Last working day on or before `d` (searches a year); null when none. */
export function previousWorkingDay(d: Date, cal: WorkCalendar): Date | null {
  let cur = d;
  for (let i = 0; i < 370; i += 1) {
    if (isWorkingDay(cur, cal)) return cur;
    cur = addDays(cur, -1);
  }
  return null;
}

/** Working days from `from` to `to`, both inclusive (empty when to < from; capped at ten years). */
export function workingDays(from: Date, to: Date, cal: WorkCalendar): Date[] {
  const out: Date[] = [];
  if (to.getTime() < from.getTime()) return out;
  let cur = from;
  for (let i = 0; i < 3660 && cur.getTime() <= to.getTime(); i += 1) {
    if (isWorkingDay(cur, cal)) out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

export type CapacitySpec = {
  capacityHoursPerDay: Numeric;
  efficiencyPct: Numeric;
  parallelStations: Numeric;
};

/** Effective hours a work center offers on one working day: hours × stations × efficiency. */
export function dailyCapacityHours(wc: CapacitySpec): number {
  const hours = nonNeg(wc.capacityHoursPerDay);
  const eff = nonNeg(wc.efficiencyPct);
  const stations = Math.max(0, Math.floor(nonNeg(wc.parallelStations)));
  return r3(hours * stations * (eff / 100));
}

/** Hours one station runs a single job on one working day (scheduling a single operation). */
export function stationHoursPerDay(wc: CapacitySpec | null | undefined): number {
  if (!wc) return FALLBACK_HOURS_PER_DAY;
  const h = nonNeg(wc.capacityHoursPerDay) * (nonNeg(wc.efficiencyPct) / 100);
  return h > EPS ? h : FALLBACK_HOURS_PER_DAY;
}

/** Available hours of a work center between two days (inclusive). */
export function availableHours(wc: CapacitySpec, from: Date, to: Date, cal: WorkCalendar): number {
  return r3(dailyCapacityHours(wc) * workingDays(from, to, cal).length);
}

/* ───────────────────────────── load ───────────────────────────── */

export type WindowSource = "OPERATION" | "JOBCARD" | "DUE_DATE" | "START_DATE" | "NONE";
export type LoadWindow = { start: Date | null; end: Date | null; source: WindowSource };

export const WINDOW_SOURCE_LABEL: Record<WindowSource, string> = {
  OPERATION: "operation plan",
  JOBCARD: "jobcard start–end",
  DUE_DATE: "due date",
  START_DATE: "start date",
  NONE: "no dates",
};

/**
 * Where an open operation's remaining hours belong: its own planned window (set when a routing
 * is applied or re-planned), else the jobcard's start..end dates, else the due date alone, else
 * the start date alone; with no dates at all it is unscheduled.
 */
export function resolveLoadWindow(
  op: { plannedStart?: Date | null; plannedEnd?: Date | null },
  jobcard: { startDate?: Date | null; endDate?: Date | null },
): LoadWindow {
  const day = (d: Date | null | undefined) => (d ? istDay(d) : null);
  const ps = day(op.plannedStart);
  const pe = day(op.plannedEnd);
  if (ps && pe) return ps <= pe ? { start: ps, end: pe, source: "OPERATION" } : { start: pe, end: ps, source: "OPERATION" };
  const js = day(jobcard.startDate);
  const je = day(jobcard.endDate);
  if (js && je) return js <= je ? { start: js, end: je, source: "JOBCARD" } : { start: je, end: js, source: "JOBCARD" };
  if (je) return { start: je, end: je, source: "DUE_DATE" };
  if (js) return { start: js, end: js, source: "START_DATE" };
  return { start: null, end: null, source: "NONE" };
}

export type LoadSpread = { pastDue: number; unscheduled: number; byDay: Map<string, number> };

/**
 * Spread `hours` evenly over the working days of a window, from today onwards. A window that
 * ended before today is past due; no window at all is unscheduled. A window without a working
 * day (e.g. a Sunday due date) lands on the last working day before it, or the next one.
 */
export function spreadLoad(hours: number, window: LoadWindow, today: Date, cal: WorkCalendar): LoadSpread {
  const byDay = new Map<string, number>();
  const h = nonNeg(hours);
  if (h <= EPS) return { pastDue: 0, unscheduled: 0, byDay };
  if (!window.start || !window.end) return { pastDue: 0, unscheduled: h, byDay };
  if (window.end.getTime() < today.getTime()) return { pastDue: h, unscheduled: 0, byDay };
  const from = window.start.getTime() < today.getTime() ? today : window.start;
  const days = workingDays(from, window.end, cal);
  if (!days.length) {
    const before = previousWorkingDay(window.end, cal);
    const target = before && before.getTime() >= today.getTime() ? before : nextWorkingDay(from, cal) ?? from;
    byDay.set(dayKey(target), h);
    return { pastDue: 0, unscheduled: 0, byDay };
  }
  const share = h / days.length;
  for (const d of days) byDay.set(dayKey(d), share);
  return { pastDue: 0, unscheduled: 0, byDay };
}

/* ───────────────────────────── capacity plan ───────────────────────────── */

export type CapacityWorkCenterInput = CapacitySpec & {
  id: number;
  code: string;
  name: string;
  kind: string;
  departmentId: number | null;
  departmentName: string | null;
  isActive: boolean;
  calendar: WorkCalendar;
};

export type CapacityOpInput = {
  id: number;
  jobcardId: number;
  workCenterId: number | null;
  remainingHours: number;
  window: LoadWindow;
};

export type CapacityWeek = {
  /** Monday of the week (YYYY-MM-DD); the drill-down bucket key. */
  key: string;
  /** First day counted: the plan start for the first week, else Monday. */
  start: string;
  /** Sunday of the week. */
  end: string;
  label: string;
};

export type CapacityCell = {
  weekKey: string;
  requiredHours: number;
  availableHours: number;
  workingDays: number;
  /** null when the work center has no capacity that week. */
  utilisationPct: number | null;
  overloaded: boolean;
  opCount: number;
};

export type CapacityRow = {
  workCenterId: number;
  code: string;
  name: string;
  kind: string;
  departmentId: number | null;
  departmentName: string | null;
  isActive: boolean;
  dailyCapacityHours: number;
  workingDaysLabel: string;
  cells: CapacityCell[];
  pastDueHours: number;
  unscheduledHours: number;
  /** Load due between today and a later plan start (0 when the plan starts today). */
  beforeHours: number;
  laterHours: number;
  requiredHours: number;
  availableHours: number;
  utilisationPct: number | null;
  peakUtilisationPct: number | null;
  overloadedWeeks: number;
};

export const BUCKET_PAST_DUE = "PAST_DUE";
export const BUCKET_UNSCHEDULED = "UNSCHEDULED";
/** Load due from today up to the day before a plan that starts later than today. */
export const BUCKET_BEFORE = "BEFORE";
export const BUCKET_LATER = "LATER";

export type CapacityAllocation = { opId: number; jobcardId: number; workCenterId: number | null; bucket: string; hours: number };

export type CapacityPlan = {
  /** The real today: load is never placed before it and only windows ended before it are past due. */
  today: string;
  /** First day of the horizon (today, or a later "from" day). */
  from: string;
  horizonEnd: string;
  weeks: CapacityWeek[];
  rows: CapacityRow[];
  /** Open operations without a work center (apply a routing to place them). */
  unassigned: { cells: { weekKey: string; requiredHours: number; opCount: number }[]; pastDueHours: number; unscheduledHours: number; beforeHours: number; laterHours: number; requiredHours: number; opCount: number };
  allocations: CapacityAllocation[];
  /** Work center rows only (operations without a work center are in `unassigned`). */
  totals: { requiredHours: number; availableHours: number; utilisationPct: number | null; overloadedCells: number; pastDueHours: number; unscheduledHours: number; beforeHours: number; laterHours: number };
};

const fmtShort = (d: Date) => d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "UTC" });

/**
 * The planning weeks: the week of `start` counted from `start`, then whole Monday–Sunday weeks.
 * The first week is labelled "This week" only when it is the week of `today`.
 */
export function planningWeeks(start: Date, count: number, today: Date = start): CapacityWeek[] {
  const n = Math.min(Math.max(Math.floor(count) || 1, 1), 26);
  const firstMonday = mondayOf(start);
  const currentWeek = dayKey(firstMonday) === dayKey(mondayOf(today));
  return Array.from({ length: n }, (_, i) => {
    const monday = addDays(firstMonday, i * 7);
    const first = i === 0 ? start : monday;
    const end = addDays(monday, 6);
    const range = `${fmtShort(first)}–${fmtShort(end)}`;
    return {
      key: dayKey(monday),
      start: dayKey(first),
      end: dayKey(end),
      label: i === 0 && currentWeek ? `This week (${range})` : range,
    };
  });
}

export function utilisation(required: number, available: number): number | null {
  if (available <= EPS) return null;
  return Math.round((required / available) * 1000) / 10;
}

/**
 * Required (open operation hours) versus available (work center capacity) hours per work
 * center per week. Inactive work centers appear only while open work still points at them.
 *
 * Load is always spread from the real `today` (so "past due" means the window ended before
 * today); `from` only moves the first planning week. Hours that fall between today and a later
 * `from` go to the BEFORE bucket instead of being squeezed into the first week.
 */
export function buildCapacityPlan(input: {
  today: Date;
  /** First day of the horizon; defaults to today, and is never earlier than today. */
  from?: Date | null;
  weeks: number;
  workCenters: CapacityWorkCenterInput[];
  ops: CapacityOpInput[];
  plantCalendar: WorkCalendar;
}): CapacityPlan {
  const today = input.today;
  const from = input.from && input.from.getTime() > today.getTime() ? input.from : today;
  const weeks = planningWeeks(from, input.weeks, today);
  const horizonEnd = new Date(`${weeks[weeks.length - 1].end}T00:00:00.000Z`);
  const bucketOf = (key: string): string => {
    const d = new Date(`${key}T00:00:00.000Z`);
    if (d.getTime() < from.getTime()) return BUCKET_BEFORE;
    if (d.getTime() > horizonEnd.getTime()) return BUCKET_LATER;
    return dayKey(mondayOf(d));
  };
  const wcById = new Map(input.workCenters.map((w) => [w.id, w]));
  const allocations: CapacityAllocation[] = [];
  type Acc = { byWeek: Map<string, number>; opsByWeek: Map<string, Set<number>>; pastDue: number; unscheduled: number; before: number; later: number; ops: Set<number> };
  const newAcc = (): Acc => ({ byWeek: new Map(), opsByWeek: new Map(), pastDue: 0, unscheduled: 0, before: 0, later: 0, ops: new Set() });
  const acc = new Map<number | null, Acc>();

  for (const op of input.ops) {
    if (op.workCenterId !== null && !wcById.has(op.workCenterId)) continue;
    const wc = op.workCenterId === null ? null : wcById.get(op.workCenterId)!;
    const cal = wc ? wc.calendar : input.plantCalendar;
    const spread = spreadLoad(op.remainingHours, op.window, today, cal);
    const a = acc.get(op.workCenterId) ?? newAcc();
    acc.set(op.workCenterId, a);
    const add = (bucket: string, hours: number) => {
      if (hours <= EPS) return;
      allocations.push({ opId: op.id, jobcardId: op.jobcardId, workCenterId: op.workCenterId, bucket, hours });
      a.ops.add(op.id);
    };
    if (spread.pastDue > EPS) { a.pastDue += spread.pastDue; add(BUCKET_PAST_DUE, spread.pastDue); }
    if (spread.unscheduled > EPS) { a.unscheduled += spread.unscheduled; add(BUCKET_UNSCHEDULED, spread.unscheduled); }
    const perBucket = new Map<string, number>();
    for (const [day, hours] of spread.byDay) {
      const bucket = bucketOf(day);
      perBucket.set(bucket, (perBucket.get(bucket) ?? 0) + hours);
    }
    for (const [bucket, hours] of perBucket) {
      if (bucket === BUCKET_LATER) a.later += hours;
      else if (bucket === BUCKET_BEFORE) a.before += hours;
      else {
        a.byWeek.set(bucket, (a.byWeek.get(bucket) ?? 0) + hours);
        const set = a.opsByWeek.get(bucket) ?? new Set<number>();
        set.add(op.id);
        a.opsByWeek.set(bucket, set);
      }
      add(bucket, hours);
    }
  }

  let overloadedCells = 0;
  let totalRequired = 0;
  let totalAvailable = 0;
  let totalPastDue = 0;
  let totalUnscheduled = 0;
  let totalBefore = 0;
  let totalLater = 0;
  const rows: CapacityRow[] = [];
  for (const wc of input.workCenters) {
    const a = acc.get(wc.id) ?? newAcc();
    const hasLoad = a.ops.size > 0;
    if (!wc.isActive && !hasLoad) continue;
    const daily = dailyCapacityHours(wc);
    let rowRequired = 0;
    let rowAvailable = 0;
    let peak: number | null = null;
    let overloadedWeeks = 0;
    const cells: CapacityCell[] = weeks.map((w) => {
      const days = wc.isActive
        ? workingDays(new Date(`${w.start}T00:00:00.000Z`), new Date(`${w.end}T00:00:00.000Z`), wc.calendar).length
        : 0;
      const available = r2(daily * days);
      const required = r2(a.byWeek.get(w.key) ?? 0);
      const pct = utilisation(required, available);
      const overloaded = required > EPS && (available <= EPS || required > available + 0.005);
      if (overloaded) { overloadedCells += 1; overloadedWeeks += 1; }
      if (pct !== null && (peak === null || pct > peak)) peak = pct;
      rowRequired += required;
      rowAvailable += available;
      return { weekKey: w.key, requiredHours: required, availableHours: available, workingDays: days, utilisationPct: pct, overloaded, opCount: a.opsByWeek.get(w.key)?.size ?? 0 };
    });
    totalRequired += rowRequired;
    totalAvailable += rowAvailable;
    totalPastDue += a.pastDue;
    totalUnscheduled += a.unscheduled;
    totalBefore += a.before;
    totalLater += a.later;
    rows.push({
      workCenterId: wc.id,
      code: wc.code,
      name: wc.name,
      kind: wc.kind,
      departmentId: wc.departmentId,
      departmentName: wc.departmentName,
      isActive: wc.isActive,
      dailyCapacityHours: daily,
      workingDaysLabel: describeMask(wc.calendar.mask),
      cells,
      pastDueHours: r2(a.pastDue),
      unscheduledHours: r2(a.unscheduled),
      beforeHours: r2(a.before),
      laterHours: r2(a.later),
      requiredHours: r2(rowRequired),
      availableHours: r2(rowAvailable),
      utilisationPct: utilisation(rowRequired, rowAvailable),
      peakUtilisationPct: peak,
      overloadedWeeks,
    });
  }

  const u = acc.get(null) ?? newAcc();
  const unassignedCells = weeks.map((w) => ({ weekKey: w.key, requiredHours: r2(u.byWeek.get(w.key) ?? 0), opCount: u.opsByWeek.get(w.key)?.size ?? 0 }));
  return {
    today: dayKey(today),
    from: dayKey(from),
    horizonEnd: dayKey(horizonEnd),
    weeks,
    rows,
    unassigned: {
      cells: unassignedCells,
      pastDueHours: r2(u.pastDue),
      unscheduledHours: r2(u.unscheduled),
      beforeHours: r2(u.before),
      laterHours: r2(u.later),
      requiredHours: r2(unassignedCells.reduce((s, c) => s + c.requiredHours, 0)),
      opCount: u.ops.size,
    },
    allocations,
    totals: {
      requiredHours: r2(totalRequired),
      availableHours: r2(totalAvailable),
      utilisationPct: utilisation(totalRequired, totalAvailable),
      overloadedCells,
      pastDueHours: r2(totalPastDue),
      unscheduledHours: r2(totalUnscheduled),
      beforeHours: r2(totalBefore),
      laterHours: r2(totalLater),
    },
  };
}

/** Tailwind tone of a utilisation cell: red over capacity, amber near it, green below. */
export function utilisationTone(cell: { requiredHours: number; overloaded: boolean; utilisationPct: number | null }): "empty" | "ok" | "warn" | "over" {
  if (cell.requiredHours <= EPS) return "empty";
  if (cell.overloaded) return "over";
  if ((cell.utilisationPct ?? 0) >= WARN_UTILISATION_PCT) return "warn";
  return "ok";
}

/* ───────────────────────────── forward schedule ───────────────────────────── */

export type ScheduleStep = {
  hours: number;
  /** Hours one station of the step's work center runs per working day. */
  hoursPerDay: number;
  queueMinutes?: Numeric;
  moveMinutes?: Numeric;
  calendar: WorkCalendar;
};

export type ScheduledStep = { start: Date; end: Date };

/**
 * Infinite-capacity forward schedule: each step starts when the previous one (plus its move
 * time and its own queue time) finishes, and runs `hoursPerDay` per working day of its work
 * center's calendar. Returns the first and last calendar day of each step.
 */
export function forwardSchedule(from: Date, steps: ScheduleStep[]): ScheduledStep[] {
  let day = from;
  let frac = 0; // share of `day` already used (0..1)
  const roll = (cal: WorkCalendar) => {
    day = nextWorkingDay(addDays(day, 1), cal) ?? addDays(day, 1);
    frac = 0;
  };
  const ensureWorking = (cal: WorkCalendar) => {
    if (!isWorkingDay(day, cal)) {
      day = nextWorkingDay(day, cal) ?? day;
      frac = 0;
    }
  };
  const consume = (hours: number, perDay: number, cal: WorkCalendar) => {
    let left = hours;
    ensureWorking(cal);
    for (let guard = 0; left > EPS && guard < 4000; guard += 1) {
      const room = (1 - frac) * perDay;
      if (left <= room + EPS) {
        frac += left / perDay;
        left = 0;
      } else {
        left -= room;
        roll(cal);
      }
    }
  };
  const out: ScheduledStep[] = [];
  for (const step of steps) {
    const perDay = step.hoursPerDay > EPS ? step.hoursPerDay : FALLBACK_HOURS_PER_DAY;
    const queue = nonNeg(step.queueMinutes) / 60;
    const move = nonNeg(step.moveMinutes) / 60;
    if (queue > EPS) consume(queue, perDay, step.calendar);
    if (frac >= 1 - EPS) roll(step.calendar);
    ensureWorking(step.calendar);
    const start = day;
    consume(nonNeg(step.hours), perDay, step.calendar);
    const end = day;
    if (frac >= 1 - EPS) roll(step.calendar);
    if (move > EPS) consume(move, perDay, step.calendar);
    out.push({ start, end });
  }
  return out;
}

/** Whole days a planned finish is after the due date (0 when on time or undated). */
export function lateDays(plannedFinish: Date | null | undefined, due: Date | null | undefined): number {
  if (!plannedFinish || !due) return 0;
  const diff = Math.round((istDay(plannedFinish).getTime() - istDay(due).getTime()) / DAY_MS);
  return diff > 0 ? diff : 0;
}
