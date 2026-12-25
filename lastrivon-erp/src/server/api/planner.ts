import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import { isManager, type SessionUser } from "@/lib/auth";
import { HttpError, audit, ok, posInt } from "@/lib/api";
import { getControls, type Controls } from "@/lib/controls";
import { can } from "@/lib/permissions";
import { isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser, jobcardWriteAccessError } from "@/lib/scoping";
// Round-2 dry run (no writes): the guard releases a committed schedule only when apply-routing will run.
import { parseApplyInput, planApplyRouting } from "@/server/api/routing";
import {
  DAY_MS, DEFAULT_HORIZON_DAYS, MAX_HORIZON_DAYS, MAX_LOAD_DAYS, MINUTE_MS, PLANT_KEY,
  addDayKey, addOccupancy, addWorkingTime, buildWindows, ceilToMinute, compareJobs, dailyCapMinutes, findConflict,
  fmtIstDateTime, fmtIstDay, isIsoDay, istDayKey, istMidnightMs, machineKey, operationMinutes, operationResourceKeys,
  parsePlannerDateTime, r2, remainingMinutes, resourceKindOf, runSchedule, sequenceGroups, shortDayLabel, snapForward,
  storedDayKey, workCenterKey, workingTimeBetween,
  type EngineBooking, type EngineJob, type EngineResource, type Interval, type ResourceKind,
} from "@/lib/scheduler";

/*
 * Round 3 · A7 productionPlanner: finite-capacity scheduler over machines and work centres.
 *
 *   POST /planner/preview                 propose plannedStart / plannedEnd for open operations (no writes)
 *   POST /planner/commit                  write proposals; marks the jobcards' schedule as committed
 *   PUT  /jobcard-operations/:id/plan     move one operation of a committed schedule (or clear it)
 *   GET  /planner/load?from&to            hours booked vs available per machine / work centre and day
 *
 * Capacity held ("bookings"):
 *   - a committed schedule: NOT_STARTED operations with both planned dates on jobcards whose
 *     scheduleCommittedAt is set (draft, in progress or on hold);
 *   - work in progress: an IN_PROGRESS operation occupies its resource from the start of the plan for
 *     the hours it still needs (estimate, else 1 h, less the hours booked), whatever its old dates say.
 *   Uncommitted plans (round-2 routing / plan-operations dates) hold no capacity: they are candidates.
 *
 * Reads Shift, Holiday, MachineDowntime, WorkCenter and Machine directly (no round-2 imports).
 *
 * Release gate (L-25; Company.requireWorkOrderRelease, read fresh per call): only released work
 * orders are planned. A DRAFT jobcard without releasedAt is skipped by the preview, refused by the
 * commit (409) and by a manual move (409; clearing its slot stays allowed). IN_PROGRESS jobcards
 * count as released (B6 grandfathering). With Company.releaseRequiresSchedule on, a work order
 * needs planned dates before it can be released, so unreleased ones are planned as before. With
 * the flag off nothing changes. While a short release is allowed (releaseRequiresMaterial off),
 * the preview warns about planned jobcards whose open material requirement is short.
 */

const OPEN_JOBCARD = ["DRAFT", "IN_PROGRESS"] as const;
/** Jobcard statuses whose committed schedule still holds capacity. */
const HOLDING_JOBCARD = ["DRAFT", "IN_PROGRESS", "ON_HOLD"] as const;
const OPEN_OPERATION = ["NOT_STARTED", "IN_PROGRESS"] as const;
/** A preview older than this cannot be committed. */
const MAX_PREVIEW_AGE_MS = 12 * 60 * MINUTE_MS;
const MAX_PROPOSALS = 500;
/** Material requirements still to be issued: their shortage is flagged by the preview. */
const SHORT_MR_STATUSES = ["OPEN", "PARTIALLY_ISSUED"] as const;

/** The planner's release gate: on with requireWorkOrderRelease, unless release needs planned dates first. */
const releaseGateOn = (c: Pick<Controls, "requireWorkOrderRelease" | "releaseRequiresSchedule">): boolean =>
  c.requireWorkOrderRelease && !c.releaseRequiresSchedule;
/** A draft work order that was never released (IN_PROGRESS jobcards count as released). */
const awaitingRelease = (j: { status: string; releasedAt: Date | null }): boolean => j.status === "DRAFT" && !j.releasedAt;
const notReleasedReason = (number: string) => `${number} is not released — release the work order before planning it`;

/* ═══════════════════════════════ input helpers ═══════════════════════════════ */

const idValue = z.union([z.number(), z.string()]).transform((v) => posInt(v) ?? -1).refine((v) => v > 0, "must be a valid record id");
const flag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? undefined : v === true || v === "true" || v === "1" || v === 1 || v === "on" || v === "yes"));
const reasonText = z.union([z.string(), z.null()]).optional()
  .transform((v) => (typeof v === "string" ? v.trim() : ""))
  .refine((v) => v.length <= 500, "must be at most 500 characters");

function parseInput<T>(schema: z.ZodType<T>, input: unknown, labels: Record<string, string>): T {
  const res = schema.safeParse(input);
  if (res.success) return res.data;
  const issue = res.error.issues[0];
  const path = issue?.path ?? [];
  const index = path.find((p) => typeof p === "number");
  const key = String([...path].reverse().find((p) => typeof p === "string") ?? "");
  const label = labels[key] ?? (key || "Request");
  const where = typeof index === "number" ? `Item ${index + 1}: ` : "";
  const message = issue?.message ?? "is invalid";
  throw new HttpError(`${where}${label} ${message.startsWith("must") ? message : `is invalid (${message})`}`, 400);
}

const LABELS: Record<string, string> = {
  jobcardIds: "Jobcards", from: "From", horizonDays: "Horizon days", proposals: "Proposals", operationId: "Operation",
  plannedStart: "Planned start", plannedEnd: "Planned end", resourceKey: "Resource", machineId: "Machine", clear: "Clear",
  reason: "Reason", force: "Force", replan: "Re-planned jobcards", previewedAt: "Previewed at",
};

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const iso = (ms: number | null | undefined): string | null => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const statusWord = (s: string) => s.replace(/_/g, " ").toLowerCase();

const CATEGORY_LABEL: Record<string, string> = {
  PLANNED_MAINTENANCE: "planned maintenance", BREAKDOWN: "breakdown", SETUP_CHANGEOVER: "setup / changeover", NO_MATERIAL: "no material",
  NO_OPERATOR: "no operator", POWER_FAILURE: "power failure", QUALITY_ISSUE: "quality issue", OTHER: "other stoppage",
};

/* ═══════════════════════════════ plant data ═══════════════════════════════ */

type PlantMachine = { id: number; code: string; name: string; status: string; workCenterId: number | null };
type PlantWorkCenter = { id: number; code: string; name: string; isActive: boolean; capacityHoursPerDay: number; efficiencyPct: number; parallelStations: number };
type PlantShift = { code: string; startTime: string; endTime: string; breakMinutes: number; daysMask: string; workCenterId: number | null };
type PlantDowntime = { id: number; machineId: number | null; workCenterId: number | null; startAt: number; endAt: number | null; category: string; isPlanned: boolean; reason: string | null };

export type PlantData = {
  fromMs: number;
  toMs: number;
  machines: Map<number, PlantMachine>;
  workCenters: Map<number, PlantWorkCenter>;
  shifts: PlantShift[];
  holidays: Map<string, string>;
  downtimes: PlantDowntime[];
};

/** Machines, work centres, active shifts, holidays and the stoppages that matter between two instants. */
export async function loadPlant(db: DbClient, fromMs: number, toMs: number): Promise<PlantData> {
  const fromDay = addDayKey(istDayKey(fromMs), -2);
  const toDay = addDayKey(istDayKey(toMs), 1);
  const [machines, centers, shifts, holidays, downtimes] = await Promise.all([
    db.machine.findMany({ select: { id: true, code: true, name: true, status: true, workCenterId: true } }),
    db.workCenter.findMany({ select: { id: true, code: true, name: true, isActive: true, capacityHoursPerDay: true, efficiencyPct: true, parallelStations: true } }),
    db.shift.findMany({ where: { isActive: true }, select: { code: true, startTime: true, endTime: true, breakMinutes: true, daysMask: true, workCenterId: true } }),
    db.holiday.findMany({
      where: { date: { gte: new Date(`${fromDay}T00:00:00.000Z`), lte: new Date(`${toDay}T00:00:00.000Z`) } },
      select: { date: true, name: true },
    }),
    db.machineDowntime.findMany({
      where: { OR: [{ endAt: null }, { endAt: { gt: new Date(fromMs) }, startAt: { lt: new Date(toMs) } }] },
      select: { id: true, machineId: true, workCenterId: true, startAt: true, endAt: true, category: true, isPlanned: true, reason: true },
      orderBy: { startAt: "asc" },
    }),
  ]);
  return {
    fromMs,
    toMs,
    machines: new Map(machines.map((m) => [m.id, { id: m.id, code: m.code, name: m.name, status: m.status, workCenterId: m.workCenterId }])),
    workCenters: new Map(centers.map((w) => [w.id, {
      id: w.id, code: w.code, name: w.name, isActive: w.isActive, capacityHoursPerDay: num(w.capacityHoursPerDay),
      efficiencyPct: num(w.efficiencyPct), parallelStations: w.parallelStations,
    }])),
    shifts: shifts.map((s) => ({ code: s.code, startTime: s.startTime, endTime: s.endTime, breakMinutes: s.breakMinutes, daysMask: s.daysMask, workCenterId: s.workCenterId })),
    holidays: new Map(holidays.map((h) => [storedDayKey(h.date), h.name])),
    downtimes: downtimes.map((d) => ({
      id: d.id, machineId: d.machineId, workCenterId: d.workCenterId, startAt: d.startAt.getTime(), endAt: d.endAt ? d.endAt.getTime() : null,
      category: d.category, isPlanned: d.isPlanned, reason: d.reason,
    })),
  };
}

function openStopReason(d: PlantDowntime, subject: string, asOf: number): string {
  const what = d.category === "PLANNED_MAINTENANCE" ? "under planned maintenance" : `down (${CATEGORY_LABEL[d.category] ?? "stoppage"})`;
  const when = d.startAt <= asOf ? "since" : "from";
  const reason = d.reason?.trim() ? `: ${d.reason.trim().slice(0, 120)}` : "";
  return `${subject} is ${what} ${when} ${fmtIstDateTime(d.startAt)}${reason} — close the downtime record or plan the operation on another machine`;
}

export const resourceCodeOf = (plant: PlantData, key: string): string => {
  if (key === PLANT_KEY) return "Plant";
  const id = Number(key.slice(2));
  return (resourceKindOf(key) === "MACHINE" ? plant.machines.get(id)?.code : plant.workCenters.get(id)?.code) ?? key;
};

/** The scheduler's view of one machine, work centre or the plant calendar. */
export function buildResource(plant: PlantData, key: string, asOf: number = plant.fromMs): EngineResource {
  const holidays = new Set(plant.holidays.keys());
  const kind = resourceKindOf(key);
  if (kind === "PLANT") {
    return {
      key, label: "Plant calendar (no machine or work centre)", capacity: Number.POSITIVE_INFINITY, unavailable: null, blockedFrom: null,
      windows: buildWindows({ shifts: plant.shifts.filter((s) => s.workCenterId === null), holidays, dailyCapMinutes: null, blocked: [] }, plant.fromMs, plant.toMs),
    };
  }
  const id = Number(key.slice(2));
  const closedCut = (list: PlantDowntime[]) => list.filter((d) => d.endAt !== null).map((d) => ({ start: d.startAt, end: d.endAt as number }));
  if (kind === "MACHINE") {
    const m = plant.machines.get(id);
    if (!m) return { key, label: `Machine #${id}`, capacity: 1, windows: [], unavailable: `Machine #${id} no longer exists`, blockedFrom: null };
    const wc = m.workCenterId ? plant.workCenters.get(m.workCenterId) ?? null : null;
    const stops = plant.downtimes.filter((d) => d.machineId === m.id || (d.machineId === null && m.workCenterId !== null && d.workCenterId === m.workCenterId));
    const open = stops.filter((d) => d.endAt === null).sort((a, b) => a.startAt - b.startAt)[0] ?? null;
    const cap = wc ? dailyCapMinutes(wc.capacityHoursPerDay, wc.efficiencyPct) : null;
    let unavailable: string | null = null;
    if (m.status === "RETIRED") unavailable = `Machine ${m.code} is retired — plan the operation on an active machine`;
    else if (cap !== null && cap <= 0) unavailable = `Work centre ${wc!.code} of machine ${m.code} has no daily capacity (capacity hours per day × efficiency is 0)`;
    const blocked: Interval[] = closedCut(stops);
    if (open) blocked.push({ start: open.startAt, end: Number.POSITIVE_INFINITY });
    return {
      key,
      label: `${m.code} · ${m.name}`,
      capacity: 1,
      unavailable,
      blockedFrom: open ? { at: open.startAt, reason: openStopReason(open, open.machineId === null ? `Work centre ${wc?.code ?? ""} (all its machines, including ${m.code})` : `Machine ${m.code}`, asOf) } : null,
      windows: unavailable ? [] : buildWindows({
        shifts: plant.shifts.filter((s) => s.workCenterId === null || s.workCenterId === m.workCenterId),
        holidays, dailyCapMinutes: cap, blocked,
      }, plant.fromMs, plant.toMs),
    };
  }
  const w = plant.workCenters.get(id);
  if (!w) return { key, label: `Work centre #${id}`, capacity: 1, windows: [], unavailable: `Work centre #${id} no longer exists`, blockedFrom: null };
  const cap = dailyCapMinutes(w.capacityHoursPerDay, w.efficiencyPct);
  const stops = plant.downtimes.filter((d) => d.machineId === null && d.workCenterId === w.id);
  const open = stops.filter((d) => d.endAt === null).sort((a, b) => a.startAt - b.startAt)[0] ?? null;
  let unavailable: string | null = null;
  if (!w.isActive) unavailable = `Work centre ${w.code} is inactive — reactivate it or move the operation to another work centre`;
  else if (cap <= 0) unavailable = `Work centre ${w.code} has no daily capacity (capacity hours per day × efficiency is 0)`;
  const blocked: Interval[] = closedCut(stops);
  if (open) blocked.push({ start: open.startAt, end: Number.POSITIVE_INFINITY });
  return {
    key,
    label: `${w.code} · ${w.name}`,
    capacity: Math.max(1, Math.floor(w.parallelStations || 1)),
    unavailable,
    blockedFrom: open ? { at: open.startAt, reason: openStopReason(open, `Work centre ${w.code}`, asOf) } : null,
    windows: unavailable ? [] : buildWindows({
      shifts: plant.shifts.filter((s) => s.workCenterId === null || s.workCenterId === w.id),
      holidays, dailyCapMinutes: cap, blocked,
    }, plant.fromMs, plant.toMs),
  };
}

function resourceCache(plant: PlantData, asOf: number) {
  const cache = new Map<string, EngineResource>();
  const get = (key: string) => {
    let r = cache.get(key);
    if (!r) {
      r = buildResource(plant, key, asOf);
      cache.set(key, r);
    }
    return r;
  };
  const keysOf = (op: { machineId: number | null; workCenterId: number | null }) =>
    operationResourceKeys(op, (mid) => plant.machines.get(mid)?.workCenterId ?? null);
  return { cache, get, keysOf };
}

/** Where work in progress stands: from the plan start for the time it still needs (null when it cannot finish in the horizon). */
function runningOccupancy(res: EngineResource | undefined, fromMs: number, minutes: number): Interval | null {
  if (minutes <= 0) return { start: fromMs, end: fromMs };
  if (!res || res.unavailable) return null;
  const start = snapForward(res.windows, fromMs);
  if (start === null) return null;
  const end = addWorkingTime(res.windows, start, minutes * MINUTE_MS);
  return end === null ? null : { start, end };
}

/* ═══════════════════════════════ availability (shared) ═══════════════════════════════ */

export type MachineAvailability = {
  machineId: number;
  code: string | null;
  available: boolean;
  state: "AVAILABLE" | "RETIRED" | "DOWN" | "MAINTENANCE" | "MISSING";
  reason: string | null;
  since: string | null;
  downtimeId: number | null;
};

/**
 * Whether a machine can take planned work at an instant: not retired, and no open stoppage of the
 * machine (or of its whole work centre) that started at or before then. Open stoppages starting
 * later make the machine unavailable from their start (see assertMachinePlannable).
 */
export async function machineAvailability(machineId: number, db: DbClient = prisma, at: number = Date.now()): Promise<MachineAvailability> {
  const m = await db.machine.findUnique({ where: { id: machineId }, select: { id: true, code: true, status: true, workCenterId: true } });
  if (!m) return { machineId, code: null, available: false, state: "MISSING", reason: `Machine #${machineId} not found`, since: null, downtimeId: null };
  if (m.status === "RETIRED") return { machineId, code: m.code, available: false, state: "RETIRED", reason: `Machine ${m.code} is retired — plan the operation on an active machine`, since: null, downtimeId: null };
  const open = await db.machineDowntime.findFirst({
    where: {
      endAt: null,
      startAt: { lte: new Date(at) },
      OR: [{ machineId: m.id }, ...(m.workCenterId ? [{ machineId: null, workCenterId: m.workCenterId }] : [])],
    },
    orderBy: { startAt: "asc" },
    select: { id: true, machineId: true, workCenterId: true, startAt: true, category: true, isPlanned: true, reason: true },
  });
  if (!open) return { machineId, code: m.code, available: true, state: "AVAILABLE", reason: null, since: null, downtimeId: null };
  const stop: PlantDowntime = { id: open.id, machineId: open.machineId, workCenterId: open.workCenterId, startAt: open.startAt.getTime(), endAt: null, category: open.category, isPlanned: open.isPlanned, reason: open.reason };
  return {
    machineId, code: m.code, available: false, state: open.category === "PLANNED_MAINTENANCE" ? "MAINTENANCE" : "DOWN",
    reason: openStopReason(stop, open.machineId === null ? `The work centre of machine ${m.code}` : `Machine ${m.code}`, at),
    since: open.startAt.toISOString(), downtimeId: open.id,
  };
}

/**
 * 422 when a machine cannot run planned work in [start, end): retired, or an open stoppage of the
 * machine (or its work centre) that starts before the window ends. Used by the planner commit and
 * manual plan; other modules (machines master, operation entries) may call it too.
 */
export async function assertMachinePlannable(machineId: number, window: { start: Date | number; end: Date | number }, db: DbClient = prisma): Promise<void> {
  const end = typeof window.end === "number" ? window.end : window.end.getTime();
  const state = await machineAvailability(machineId, db, end - 1);
  if (state.state === "MISSING") throw new HttpError(state.reason ?? "Machine not found", 422);
  if (!state.available) throw new HttpError(state.reason ?? "The machine is not available", 422);
}

/* ═══════════════════════════════ jobcards and operations ═══════════════════════════════ */

const OP_SELECT = {
  id: true, jobcardId: true, sequence: true, processName: true, status: true, estimatedHours: true, actualHours: true,
  plannedStart: true, plannedEnd: true, machineId: true, workCenterId: true,
} satisfies Prisma.JobcardOperationSelect;

const JOB_SELECT = {
  id: true, number: true, status: true, priority: true, startDate: true, endDate: true, itemDescription: true,
  scheduleCommittedAt: true, scheduleCommittedById: true, projectEngineerId: true, assignedOperatorId: true, releasedAt: true,
  item: { select: { code: true, name: true } },
  operations: { where: { status: { in: [...OPEN_OPERATION] } }, orderBy: [{ sequence: "asc" }, { id: "asc" }], select: OP_SELECT },
} satisfies Prisma.JobcardSelect;

type JobRow = Prisma.JobcardGetPayload<{ select: typeof JOB_SELECT }>;
type OpRow = JobRow["operations"][number];

const opLabel = (number: string, op: { sequence: number; processName: string }) => `${number}/${op.sequence} ${op.processName}`;
const hasWindow = (op: { plannedStart: Date | null; plannedEnd: Date | null }) => Boolean(op.plannedStart && op.plannedEnd && op.plannedEnd > op.plannedStart);
/** A planned window that still lies (at least partly) ahead of `fromMs`; a passed one is stale for a not-started operation. */
const hasLiveWindow = (op: { plannedStart: Date | null; plannedEnd: Date | null }, fromMs: number) => hasWindow(op) && op.plannedEnd!.getTime() > fromMs;
const dueOf = (j: { endDate: Date | null }) => (j.endDate ? istMidnightMs(addDayKey(storedDayKey(j.endDate), 1)) : null);
const earliestOf = (j: { startDate: Date | null }) => (j.startDate ? istMidnightMs(storedDayKey(j.startDate)) : null);

/** Jobcard ids (of the given ones) the user may see; null when the role is not row-scoped. */
async function visibleJobcards(user: SessionUser | undefined, ids: number[], db: DbClient): Promise<Set<number> | null> {
  if (!user || !isJobcardScopedRole(user.role)) return null;
  if (!ids.length) return new Set();
  const scope = await jobcardWhereForUser(user, db);
  const rows = await db.jobcard.findMany({ where: { AND: [scope, { id: { in: ids } }] }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** jobcards:write, the read scope and the owning Project Engineer (the routing / jobcard write rule). */
async function assertJobcardWritable(db: DbClient, user: SessionUser, jc: { id: number; number: string; assignedOperatorId: number | null; projectEngineerId: number | null }) {
  if (!can(user.role, "jobcards", "write")) throw new HttpError("Your role cannot change jobcard operations", 403);
  const denied = await jobcardAccessError(user, jc, db);
  if (denied) throw denied;
  const writeDenied = jobcardWriteAccessError(user, jc);
  if (writeDenied) throw writeDenied;
}

/* ═══════════════════════════════ preview ═══════════════════════════════ */

export type ScheduleInput = { jobcardIds?: number[] | null; from?: string | Date | null; horizonDays?: number | null };

export type PlanProposal = {
  operationId: number;
  jobcardId: number;
  jobcardNumber: string;
  sequence: number;
  processName: string;
  resourceKey: string;
  resourceKind: ResourceKind;
  resourceCode: string;
  resourceLabel: string;
  machineId: number | null;
  workCenterId: number | null;
  hours: number;
  plannedStart: string;
  plannedEnd: string;
  previousStart: string | null;
  previousEnd: string | null;
  changed: boolean;
};

export type PlanIssue = {
  operationId: number | null;
  jobcardId: number;
  jobcardNumber: string;
  sequence: number | null;
  processName: string | null;
  reason: string;
  status: number;
};

export type PlanJobSummary = {
  id: number;
  number: string;
  item: string;
  priority: string;
  status: string;
  startDate: string | null;
  endDate: string | null;
  committedAt: string | null;
  mode: "REPLAN" | "FILL";
  openOperations: number;
  scheduled: number;
  blocked: number;
  plannedStart: string | null;
  plannedFinish: string | null;
  late: boolean;
  lateDays: number;
};

export type PlanBooking = {
  operationId: number | null;
  jobcardId: number | null;
  jobcardNumber: string | null;
  label: string;
  hidden: boolean;
  resourceKeys: string[];
  resourceCode: string;
  start: string;
  end: string;
  kind: "COMMITTED" | "RUNNING" | "PROPOSED";
};

export type PlanResourceState = {
  key: string;
  kind: ResourceKind;
  code: string;
  label: string;
  capacity: number | null;
  unavailable: string | null;
  blockedFrom: string | null;
  blockedReason: string | null;
};

export type PlanPreview = {
  from: string;
  to: string;
  horizonDays: number;
  generatedAt: string;
  proposals: PlanProposal[];
  issues: PlanIssue[];
  jobcards: PlanJobSummary[];
  skipped: { jobcardId: number; jobcardNumber: string | null; reason: string }[];
  bookings: PlanBooking[];
  resources: PlanResourceState[];
  warnings: string[];
};

/** Start of a plan: now (to the minute) unless a later day or time is asked for. */
function resolveFrom(raw: unknown, now: number, warnings: string[]): number {
  const nowMin = ceilToMinute(now);
  if (raw === null || raw === undefined || raw === "") return nowMin;
  const ms = parsePlannerDateTime(raw);
  if (ms === null) throw new HttpError("From must be a date (YYYY-MM-DD) or a date-time (YYYY-MM-DDTHH:MM, IST)", 400);
  if (ms < nowMin) {
    if (istDayKey(ms) !== istDayKey(now)) warnings.push(`${fmtIstDateTime(ms)} is in the past — the plan starts now (${fmtIstDateTime(nowMin)})`);
    return nowMin;
  }
  return ceilToMinute(ms);
}

const previewSchema = z.object({
  jobcardIds: z.array(idValue).max(200, "can list at most 200 jobcards").optional().nullable(),
  from: z.union([z.string().max(40), z.null()]).optional(),
  horizonDays: z.union([z.number(), z.string(), z.null()]).optional()
    .transform((v) => (v === null || v === undefined || v === "" ? undefined : Number(v)))
    .refine((v) => v === undefined || (Number.isInteger(v) && v >= 1 && v <= MAX_HORIZON_DAYS), `must be a whole number from 1 to ${MAX_HORIZON_DAYS}`),
});

/** POST /planner/preview body → scheduleJobcards input. */
export function parsePreviewInput(body: Record<string, unknown>): ScheduleInput {
  const d = parseInput(previewSchema, body, LABELS);
  const ids = d.jobcardIds ?? undefined;
  if (ids && new Set(ids).size !== ids.length) throw new HttpError("Jobcards must be listed once each", 400);
  return { jobcardIds: ids && ids.length ? ids : undefined, from: d.from ?? undefined, horizonDays: d.horizonDays ?? undefined };
}

/**
 * Propose a finite-capacity schedule without writing anything.
 *  - jobcardIds given: those open jobcards are re-planned in full (every NOT_STARTED operation).
 *  - otherwise: every open jobcard the user can see that has NOT_STARTED operations outside a
 *    committed schedule (uncommitted jobcards in full; committed ones only for their unplanned operations).
 * Everything else that is committed or running holds its capacity. Under the release gate an
 * unreleased draft work order goes to `skipped` instead (default mode: only those the user can see).
 */
export async function scheduleJobcards(
  input: ScheduleInput,
  opts: { user?: SessionUser; db?: DbClient; now?: number } = {},
): Promise<PlanPreview> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? Date.now();
  const user = opts.user;
  const warnings: string[] = [];
  const fromMs = resolveFrom(input.from, now, warnings);
  const horizonDays = input.horizonDays ?? DEFAULT_HORIZON_DAYS;
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > MAX_HORIZON_DAYS) {
    throw new HttpError(`Horizon days must be a whole number from 1 to ${MAX_HORIZON_DAYS}`, 400);
  }
  const toMs = fromMs + horizonDays * DAY_MS;

  const explicit = input.jobcardIds && input.jobcardIds.length ? [...new Set(input.jobcardIds)] : null;
  const [plant, holding, explicitRows, controls] = await Promise.all([
    loadPlant(db, fromMs, toMs),
    db.jobcard.findMany({
      where: { status: { in: [...HOLDING_JOBCARD] }, operations: { some: { status: { in: [...OPEN_OPERATION] } } } },
      select: JOB_SELECT,
      orderBy: { id: "asc" },
    }),
    explicit ? db.jobcard.findMany({ where: { id: { in: explicit } }, select: { id: true, number: true, status: true, releasedAt: true } }) : Promise.resolve([]),
    getControls(db),
  ]);
  const byId = new Map(holding.map((j) => [j.id, j]));
  const visible = await visibleJobcards(user, holding.map((j) => j.id).concat(explicitRows.map((r) => r.id)), db);
  const canSee = (id: number) => visible === null || visible.has(id);
  // Unreleased work orders are not planned; their committed slots (if any) stay as bookings below.
  const gate = releaseGateOn(controls);
  let awaitingCount = 0;

  const skipped: PlanPreview["skipped"] = [];
  const modes = new Map<number, "REPLAN" | "FILL">();
  if (explicit) {
    for (const id of explicit) {
      const row = explicitRows.find((r) => r.id === id);
      if (!row) throw new HttpError(`Jobcard #${id} not found`, 404);
      if (!canSee(id)) throw new HttpError(`Jobcard #${id} is not accessible to you`, 403);
      if (!(OPEN_JOBCARD as readonly string[]).includes(row.status)) {
        skipped.push({ jobcardId: id, jobcardNumber: row.number, reason: `${row.number} is ${statusWord(row.status)} — only draft or in-progress jobcards are planned` });
        continue;
      }
      const j = byId.get(id);
      if (!j || !j.operations.some((o) => o.status === "NOT_STARTED")) {
        skipped.push({ jobcardId: id, jobcardNumber: row.number, reason: `${row.number} has no operation left to plan (add operations or apply its routing)` });
        continue;
      }
      if (gate && awaitingRelease(row)) {
        skipped.push({ jobcardId: id, jobcardNumber: row.number, reason: notReleasedReason(row.number) });
        awaitingCount += 1;
        continue;
      }
      modes.set(id, "REPLAN");
    }
  } else {
    for (const j of holding) {
      if (!(OPEN_JOBCARD as readonly string[]).includes(j.status) || !canSee(j.id)) continue;
      const waiting = j.operations.filter((o) => o.status === "NOT_STARTED");
      if (!waiting.length) continue;
      // Uncommitted: planned in full. Committed: fill operations without a slot, and those whose
      // slot passed without a start.
      const mode = !j.scheduleCommittedAt ? "REPLAN" : waiting.some((o) => !hasLiveWindow(o, fromMs)) ? "FILL" : null;
      if (!mode) continue;
      if (gate && awaitingRelease(j)) {
        skipped.push({ jobcardId: j.id, jobcardNumber: j.number, reason: notReleasedReason(j.number) });
        awaitingCount += 1;
        continue;
      }
      modes.set(j.id, mode);
    }
  }

  const { cache, get, keysOf } = resourceCache(plant, now);
  const bookings: EngineBooking[] = [];
  const running: { opId: number; resourceKeys: string[]; minutes: number; label: string }[] = [];
  const opInfo = new Map<number, { job: JobRow; op: OpRow; keys: string[] }>();
  for (const j of holding) {
    for (const op of j.operations) {
      const keys = keysOf(op);
      opInfo.set(op.id, { job: j, op, keys });
      if (modes.has(j.id)) continue;
      if (op.status === "IN_PROGRESS") running.push({ opId: op.id, resourceKeys: keys, minutes: remainingMinutes(op.estimatedHours, op.actualHours), label: opLabel(j.number, op) });
      else if (j.scheduleCommittedAt && hasWindow(op) && op.plannedEnd!.getTime() > fromMs) {
        bookings.push({ opId: op.id, resourceKeys: keys, start: op.plannedStart!.getTime(), end: op.plannedEnd!.getTime(), label: opLabel(j.number, op) });
      }
    }
  }

  const candidates = [...modes.keys()].map((id) => byId.get(id)!).sort((a, b) => compareJobs(
    { priority: a.priority, due: dueOf(a), earliest: earliestOf(a), number: a.number, id: a.id },
    { priority: b.priority, due: dueOf(b), earliest: earliestOf(b), number: b.number, id: b.id },
  ));
  const jobs: EngineJob[] = candidates.map((j) => ({
    id: j.id,
    label: j.number,
    earliest: Math.max(fromMs, earliestOf(j) ?? fromMs),
    due: dueOf(j),
    ops: j.operations.map((op) => {
      const keys = opInfo.get(op.id)!.keys;
      if (op.status === "IN_PROGRESS") return { id: op.id, sequence: op.sequence, label: opLabel(j.number, op), resourceKeys: keys, minutes: remainingMinutes(op.estimatedHours, op.actualHours), mode: "RUNNING" as const };
      if (modes.get(j.id) === "FILL" && hasLiveWindow(op, fromMs)) {
        return { id: op.id, sequence: op.sequence, label: opLabel(j.number, op), resourceKeys: keys, minutes: operationMinutes(op.estimatedHours), mode: "FIXED" as const, fixed: { start: op.plannedStart!.getTime(), end: op.plannedEnd!.getTime() } };
      }
      return { id: op.id, sequence: op.sequence, label: opLabel(j.number, op), resourceKeys: keys, minutes: operationMinutes(op.estimatedHours), mode: "PLACE" as const };
    }),
  }));
  for (const job of jobs) for (const op of job.ops) for (const k of op.resourceKeys) get(k);
  for (const b of bookings) for (const k of b.resourceKeys) get(k);
  for (const r of running) for (const k of r.resourceKeys) get(k);

  const result = runSchedule({ fromMs, horizonEnd: toMs, resources: cache, bookings, running, jobs });

  const proposals: PlanProposal[] = result.placements.map((p) => {
    const { job, op, keys } = opInfo.get(p.opId)!;
    const prevStart = op.plannedStart ? op.plannedStart.getTime() : null;
    const prevEnd = op.plannedEnd ? op.plannedEnd.getTime() : null;
    const res = cache.get(keys[0])!;
    return {
      operationId: op.id, jobcardId: job.id, jobcardNumber: job.number, sequence: op.sequence, processName: op.processName,
      resourceKey: keys[0], resourceKind: resourceKindOf(keys[0]), resourceCode: resourceCodeOf(plant, keys[0]), resourceLabel: res.label,
      machineId: op.machineId, workCenterId: op.workCenterId ?? (op.machineId ? plant.machines.get(op.machineId)?.workCenterId ?? null : null),
      hours: r2(operationMinutes(op.estimatedHours) / 60),
      plannedStart: iso(p.start)!, plannedEnd: iso(p.end)!, previousStart: iso(prevStart), previousEnd: iso(prevEnd),
      changed: prevStart !== p.start || prevEnd !== p.end,
    };
  });
  const issues: PlanIssue[] = result.failures.map((f) => {
    const { job, op } = opInfo.get(f.opId)!;
    return { operationId: op.id, jobcardId: job.id, jobcardNumber: job.number, sequence: op.sequence, processName: op.processName, reason: f.reason, status: f.status };
  });
  const outcome = new Map(result.jobs.map((o) => [o.id, o]));
  const jobSummaries: PlanJobSummary[] = candidates.map((j) => {
    const o = outcome.get(j.id)!;
    return {
      id: j.id, number: j.number, item: j.item ? `${j.item.code} · ${j.item.name}` : j.itemDescription, priority: j.priority, status: j.status,
      startDate: j.startDate ? storedDayKey(j.startDate) : null, endDate: j.endDate ? storedDayKey(j.endDate) : null,
      committedAt: j.scheduleCommittedAt ? j.scheduleCommittedAt.toISOString() : null, mode: modes.get(j.id)!,
      openOperations: j.operations.length, scheduled: o.placed, blocked: o.failed,
      plannedStart: iso(o.start), plannedFinish: iso(o.finish), late: o.late, lateDays: o.lateDays,
    };
  });

  const placedIds = new Set(result.placements.map((p) => p.opId));
  const shown: PlanBooking[] = result.occupancy.filter((b) => b.end > fromMs && b.end > b.start).map((b) => {
    const info = b.opId !== null ? opInfo.get(b.opId) : undefined;
    const hidden = !info || !canSee(info.job.id);
    const kind: PlanBooking["kind"] = b.opId !== null && placedIds.has(b.opId) ? "PROPOSED" : info?.op.status === "IN_PROGRESS" ? "RUNNING" : "COMMITTED";
    return {
      operationId: hidden ? null : b.opId, jobcardId: hidden ? null : info!.job.id, jobcardNumber: hidden ? null : info!.job.number,
      label: hidden ? "Other work (not visible to you)" : b.label, hidden, resourceKeys: b.resourceKeys, resourceCode: resourceCodeOf(plant, b.resourceKeys[0]),
      start: iso(Math.max(b.start, fromMs))!, end: iso(Math.min(b.end, toMs))!, kind,
    };
  }).sort((a, b) => a.start.localeCompare(b.start));

  const resources: PlanResourceState[] = [...cache.values()].map((r) => ({
    key: r.key, kind: resourceKindOf(r.key), code: resourceCodeOf(plant, r.key), label: r.label,
    capacity: Number.isFinite(r.capacity) ? r.capacity : null, unavailable: r.unavailable,
    blockedFrom: r.blockedFrom ? iso(r.blockedFrom.at) : null, blockedReason: r.blockedFrom?.reason ?? null,
  })).sort((a, b) => a.kind.localeCompare(b.kind) || a.code.localeCompare(b.code));

  if (!plant.shifts.length) warnings.push("No active shifts are defined — the default calendar is used (Monday to Saturday from 09:00 IST, work-centre hours per day)");
  const noResource = jobs.reduce((n, j) => n + j.ops.filter((o) => o.mode === "PLACE" && o.resourceKeys[0] === PLANT_KEY).length, 0);
  if (noResource) warnings.push(`${noResource} operation(s) have no machine or work centre — they are placed on the plant calendar without a capacity check`);
  const noEstimate = candidates.reduce((n, j) => n + j.operations.filter((o) => o.status === "NOT_STARTED" && num(o.estimatedHours) <= 0).length, 0);
  if (noEstimate) warnings.push(`${noEstimate} operation(s) have no estimated hours — 1 h each is assumed`);
  const overdue = candidates.reduce((n, j) => n + (modes.get(j.id) !== "FILL" ? 0
    : j.operations.filter((o) => o.status === "NOT_STARTED" && hasWindow(o) && !hasLiveWindow(o, fromMs)).length), 0);
  if (overdue) warnings.push(`${overdue} committed operation(s) passed their planned slot without starting — they are planned again`);
  // Committed slots that a stoppage or a retired machine now makes impossible (kept as they are).
  const stuck: string[] = [];
  const checkStuck = (jobId: number, label: string, keys: string[], end: number) => {
    if (!canSee(jobId)) return;
    const hit = keys.find((k) => {
      const r = cache.get(k);
      return Boolean(r && (r.unavailable || (r.blockedFrom && r.blockedFrom.at < end)));
    });
    if (hit) stuck.push(`${label} on ${resourceCodeOf(plant, hit)}`);
  };
  for (const b of bookings) if (b.opId !== null) checkStuck(opInfo.get(b.opId)!.job.id, b.label, b.resourceKeys, b.end);
  for (const job of jobs) for (const op of job.ops) if (op.mode === "FIXED" && op.fixed) checkStuck(job.id, op.label, op.resourceKeys, op.fixed.end);
  if (stuck.length) {
    warnings.push(`${stuck.length} committed operation(s) sit on a machine or work centre that is down or unavailable: ${stuck.slice(0, 5).join("; ")}${stuck.length > 5 ? "; …" : ""} — select their jobcards to re-plan them, or move them`);
  }
  // A committed jobcard re-planned in full gives up its old slots: say what committing does to the
  // operations that could not be placed.
  for (const j of jobSummaries) {
    if (j.mode !== "REPLAN" || !j.blocked) continue;
    if (j.scheduled > 0) warnings.push(`${j.number}: ${j.blocked} operation(s) could not be placed — committing this preview leaves them unplanned`);
    else if (j.committedAt) {
      warnings.push(`${j.number}: nothing could be placed — committing this preview releases its committed schedule and leaves its operations unplanned (deselect it to keep the schedule)`);
    }
  }
  // Material (advisory while a short release is allowed): a planned jobcard whose open material
  // requirement is still short may not start on its slot. It is planned all the same.
  const plannedJobs = jobSummaries.filter((j) => j.scheduled > 0);
  if (!controls.releaseRequiresMaterial && plannedJobs.length) {
    const shortMrs = await db.materialRequirement.findMany({
      where: { jobcardId: { in: plannedJobs.map((j) => j.id) }, status: { in: [...SHORT_MR_STATUSES] }, lines: { some: { shortQty: { gt: 0 } } } },
      select: { number: true, jobcardId: true },
      orderBy: { id: "asc" },
    });
    const mrsByJob = new Map<number, string[]>();
    for (const mr of shortMrs) {
      if (mr.jobcardId !== null) mrsByJob.set(mr.jobcardId, [...(mrsByJob.get(mr.jobcardId) ?? []), mr.number]);
    }
    for (const j of plannedJobs) {
      const numbers = mrsByJob.get(j.id);
      if (numbers) warnings.push(`${j.number} is short of material (${numbers.join(", ")}) — it may not start on its planned slot`);
    }
  }
  if (!explicit && !candidates.length) {
    warnings.push(awaitingCount
      ? `Nothing to plan: ${awaitingCount} jobcard(s) waiting to be planned are not released — release their work orders first`
      : "Nothing to plan: every open jobcard you can see is already in a committed schedule (pick jobcards to re-plan them)");
  }

  return {
    from: iso(fromMs)!, to: iso(toMs)!, horizonDays, generatedAt: new Date(now).toISOString(),
    proposals, issues, jobcards: jobSummaries, skipped, bookings: shown, resources, warnings,
  };
}

/* ═══════════════════════════════ commit ═══════════════════════════════ */

const commitSchema = z.object({
  from: z.union([z.string().max(40), z.null()]).optional(),
  proposals: z.array(z.object({
    operationId: idValue,
    plannedStart: z.string().max(40),
    plannedEnd: z.string().max(40),
    resourceKey: z.union([z.string().max(24), z.null()]).optional(),
  })).min(1, "must list at least one operation").max(MAX_PROPOSALS, `can list at most ${MAX_PROPOSALS} operations`),
  // Jobcards the preview re-planned in full: their other not-started operations lose stale dates.
  replan: z.array(idValue).max(MAX_PROPOSALS).optional(),
  // The preview's generatedAt: a commitment made after it is never released by this commit.
  previewedAt: z.union([z.string().max(40), z.null()]).optional(),
});

type CommitOp = Prisma.JobcardOperationGetPayload<{
  select: typeof OP_SELECT & { jobcard: { select: { id: true; number: true; status: true; scheduleCommittedAt: true; projectEngineerId: true; assignedOperatorId: true; releasedAt: true } } };
}>;

/** Committed bookings and running work from the database, for the commit and manual-plan checks. */
async function loadOccupancy(
  tx: DbClient,
  plantRes: ReturnType<typeof resourceCache>,
  fromMs: number,
  excludeOpIds: Set<number>,
  horizonEnd: number,
): Promise<{ occupancy: Map<string, EngineBooking[]>; running: Map<number, Interval | null>; ops: (OpRow & { jobcard: { id: number; number: string; scheduleCommittedAt: Date | null } })[] }> {
  const rows = await tx.jobcardOperation.findMany({
    where: { status: { in: [...OPEN_OPERATION] }, jobcard: { status: { in: [...HOLDING_JOBCARD] } } },
    select: { ...OP_SELECT, jobcard: { select: { id: true, number: true, scheduleCommittedAt: true } } },
  });
  const occupancy = new Map<string, EngineBooking[]>();
  const running = new Map<number, Interval | null>();
  for (const op of rows) {
    if (excludeOpIds.has(op.id)) continue;
    const keys = plantRes.keysOf(op);
    const label = opLabel(op.jobcard.number, op);
    if (op.status === "IN_PROGRESS") {
      const iv = runningOccupancy(plantRes.get(keys[0]), fromMs, remainingMinutes(op.estimatedHours, op.actualHours));
      running.set(op.id, iv);
      const span = iv ?? { start: fromMs, end: horizonEnd };
      if (span.end > span.start) addOccupancy(occupancy, { opId: op.id, resourceKeys: keys, start: span.start, end: span.end, label: `${label} (in progress)` });
    } else if (op.jobcard.scheduleCommittedAt && hasWindow(op) && op.plannedEnd!.getTime() > fromMs) {
      addOccupancy(occupancy, { opId: op.id, resourceKeys: keys, start: op.plannedStart!.getTime(), end: op.plannedEnd!.getTime(), label });
    }
  }
  return { occupancy, running, ops: rows };
}

function conflictMessage(what: string, resource: string, start: number, end: number, other: EngineBooking): string {
  return `${what} on ${resource} (${fmtIstDateTime(start)} to ${fmtIstDateTime(end)}) overlaps ${other.label} (${fmtIstDateTime(other.start)} to ${fmtIstDateTime(other.end)})`;
}

/**
 * POST /planner/commit — write previewed proposals. Refuses operations that are no longer NOT_STARTED
 * (409), moved to another resource (409), on an unavailable machine (422), out of sequence (422) or
 * overlapping capacity that was committed meanwhile (409), and, under the release gate, unreleased
 * draft work orders (409). Marks each jobcard's schedule committed.
 */
export async function commitSchedule(body: Record<string, unknown>, user: SessionUser, db: typeof prisma = prisma, now: number = Date.now()): Promise<Response> {
  const input = parseInput(commitSchema, body, LABELS);
  const seen = new Set<number>();
  const props = input.proposals.map((p, i) => {
    if (seen.has(p.operationId)) throw new HttpError(`Operation ${p.operationId} is listed twice`, 400);
    seen.add(p.operationId);
    const start = parsePlannerDateTime(p.plannedStart);
    const end = parsePlannerDateTime(p.plannedEnd);
    if (start === null || end === null) throw new HttpError(`Item ${i + 1}: planned start and end must be date-times`, 400);
    if (end <= start) throw new HttpError(`Item ${i + 1}: planned end must be after the planned start`, 422);
    if (end - start > MAX_HORIZON_DAYS * DAY_MS) throw new HttpError(`Item ${i + 1}: an operation cannot be planned over more than ${MAX_HORIZON_DAYS} days`, 422);
    return { opId: p.operationId, start: ceilToMinute(start), end: ceilToMinute(end), resourceKey: p.resourceKey ?? null };
  });
  const fromRaw = input.from ? parsePlannerDateTime(input.from) : now;
  if (fromRaw === null) throw new HttpError("From must be the date-time the preview started from", 400);
  if (fromRaw < now - MAX_PREVIEW_AGE_MS) throw new HttpError("This preview is more than 12 hours old — preview the plan again", 409);
  if (fromRaw > now + MAX_HORIZON_DAYS * DAY_MS) throw new HttpError(`From cannot be more than ${MAX_HORIZON_DAYS} days ahead`, 422);
  const fromMs = Math.max(ceilToMinute(fromRaw), 0);
  const earliestAllowed = Math.min(fromMs, ceilToMinute(now)) - MINUTE_MS;
  for (const p of props) {
    if (p.start < earliestAllowed) throw new HttpError(`Operation ${p.opId} would start in the past (${fmtIstDateTime(p.start)}) — preview the plan again`, 422);
  }
  const minStart = Math.min(...props.map((p) => p.start), fromMs);
  const maxEnd = Math.max(...props.map((p) => p.end), fromMs + DAY_MS);
  const horizonEnd = Math.max(maxEnd, fromMs + MAX_HORIZON_DAYS * DAY_MS) + DAY_MS;

  const replanAsked = new Set(input.replan ?? []);
  const previewedRaw = input.previewedAt ? parsePlannerDateTime(input.previewedAt) : null;
  if (input.previewedAt && previewedRaw === null) throw new HttpError("Previewed at must be the preview's generatedAt date-time", 400);
  const previewedAt = previewedRaw ?? fromMs;
  const result = await db.$transaction(async (tx) => {
    const rows: CommitOp[] = await tx.jobcardOperation.findMany({
      where: { id: { in: props.map((p) => p.opId) } },
      select: { ...OP_SELECT, jobcard: { select: { id: true, number: true, status: true, scheduleCommittedAt: true, projectEngineerId: true, assignedOperatorId: true, releasedAt: true } } },
    });
    const byOp = new Map(rows.map((r) => [r.id, r]));
    for (const p of props) if (!byOp.has(p.opId)) throw new HttpError(`Operation ${p.opId} not found`, 404);
    const jobcards = new Map(rows.map((r) => [r.jobcard.id, r.jobcard]));
    const committedAt = new Date(now);
    // Take the write lock first: concurrent commits are serialised before any capacity is read.
    await tx.jobcard.updateMany({ where: { id: { in: [...jobcards.keys()] } }, data: { scheduleCommittedAt: committedAt, scheduleCommittedById: user.id } });
    // Release gate, read inside the transaction (a preview taken before the flag came on, or a crafted body).
    const gate = releaseGateOn(await getControls(tx));
    for (const jc of jobcards.values()) {
      if (!(OPEN_JOBCARD as readonly string[]).includes(jc.status)) {
        throw new HttpError(`Jobcard ${jc.number} is ${statusWord(jc.status)} — only draft or in-progress jobcards can be scheduled`, 409);
      }
      await assertJobcardWritable(tx, user, jc);
      if (gate && awaitingRelease(jc)) {
        throw new HttpError(`Jobcard ${jc.number} is not released — release the work order before committing its schedule`, 409);
      }
    }
    for (const p of props) {
      const op = byOp.get(p.opId)!;
      if (op.status !== "NOT_STARTED") {
        throw new HttpError(`${opLabel(op.jobcard.number, op)} is ${statusWord(op.status)} — it changed after the preview; preview the plan again`, 409);
      }
    }
    // A jobcard planned in full (never committed before, or re-planned on request): its not-started
    // operations outside this commit could not be placed, so stale dates (for example round-2 day
    // windows) are cleared instead of turning into unchecked bookings.
    const replanIds = [...jobcards.values()].filter((jc) => !jc.scheduleCommittedAt || replanAsked.has(jc.id)).map((jc) => jc.id);
    const leftovers = replanIds.length ? await tx.jobcardOperation.findMany({
      where: { jobcardId: { in: replanIds }, status: "NOT_STARTED", id: { notIn: props.map((p) => p.opId) }, OR: [{ plannedStart: { not: null } }, { plannedEnd: { not: null } }] },
      select: { id: true, jobcardId: true, sequence: true, plannedStart: true, plannedEnd: true },
    }) : [];
    if (leftovers.length) {
      await tx.jobcardOperation.updateMany({ where: { id: { in: leftovers.map((o) => o.id) }, status: "NOT_STARTED" }, data: { plannedStart: null, plannedEnd: null } });
    }
    // A committed jobcard the preview re-planned in full without placing anything: its old slots held
    // no capacity in that preview (other proposals may use them), so they are cleared and the
    // commitment is released. Uncommitted ones are left alone (their dates hold no capacity).
    const releasedJobcards: { id: number; number: string; unplanned: number }[] = [];
    const orphanIds = [...replanAsked].filter((id) => !jobcards.has(id));
    // Committed after the preview (by someone else): that schedule is newer than this preview and stays.
    const orphans = orphanIds.length ? await tx.jobcard.findMany({
      where: { id: { in: orphanIds }, scheduleCommittedAt: { not: null, lte: new Date(previewedAt) }, status: { in: [...OPEN_JOBCARD] } },
      select: { id: true, number: true, status: true, scheduleCommittedAt: true, projectEngineerId: true, assignedOperatorId: true },
      orderBy: { id: "asc" },
    }) : [];
    for (const jc of orphans) {
      await assertJobcardWritable(tx, user, jc);
      const stale = await tx.jobcardOperation.findMany({
        where: { jobcardId: jc.id, status: "NOT_STARTED", OR: [{ plannedStart: { not: null } }, { plannedEnd: { not: null } }] },
        select: { id: true, sequence: true, plannedStart: true, plannedEnd: true },
      });
      if (stale.length) {
        await tx.jobcardOperation.updateMany({ where: { id: { in: stale.map((o) => o.id) }, status: "NOT_STARTED" }, data: { plannedStart: null, plannedEnd: null } });
      }
      await tx.jobcard.updateMany({ where: { id: jc.id }, data: { scheduleCommittedAt: null, scheduleCommittedById: null } });
      const committedOn = fmtIstDay(jc.scheduleCommittedAt!.getTime());
      await tx.jobcardNote.create({
        data: {
          jobcardId: jc.id, kind: "SCHEDULE", authorId: user.id,
          body: `Re-planned in full, but no operation could be placed: the committed finite schedule (${committedOn}) is released and ${stale.length} operation(s) are left unplanned`,
        },
      });
      await audit(user.email, "RELEASE_SCHEDULE", "Jobcard", jc.id, tx, {
        userId: user.id,
        details: {
          route: "planner-commit", reason: "re-planned in full; no operation could be placed", committedAt: jc.scheduleCommittedAt!.toISOString(),
          unplanned: stale.map((o) => ({ id: o.id, sequence: o.sequence, before: { start: o.plannedStart?.toISOString() ?? null, end: o.plannedEnd?.toISOString() ?? null } })),
        },
      });
      releasedJobcards.push({ id: jc.id, number: jc.number, unplanned: stale.length });
    }

    const plant = await loadPlant(tx, Math.min(minStart, fromMs) - DAY_MS, horizonEnd);
    const res = resourceCache(plant, now);
    const planned = props.map((p) => {
      const op = byOp.get(p.opId)!;
      const keys = res.keysOf(op);
      if (p.resourceKey && p.resourceKey !== keys[0]) {
        throw new HttpError(`${opLabel(op.jobcard.number, op)} was moved to another machine or work centre after the preview — preview the plan again`, 409);
      }
      for (const k of keys) {
        const r = res.get(k);
        if (r.unavailable) throw new HttpError(`${opLabel(op.jobcard.number, op)}: ${r.unavailable}`, 422);
        if (r.blockedFrom && r.blockedFrom.at < p.end) throw new HttpError(`${opLabel(op.jobcard.number, op)}: ${r.blockedFrom.reason}`, 422);
      }
      if (workingTimeBetween(res.get(keys[0]).windows, p.start, p.end) <= 0) {
        throw new HttpError(`${opLabel(op.jobcard.number, op)}: there is no working time on ${res.get(keys[0]).label} between ${fmtIstDateTime(p.start)} and ${fmtIstDateTime(p.end)}`, 422);
      }
      return { ...p, op, keys, label: opLabel(op.jobcard.number, op) };
    });

    const { occupancy, running, ops } = await loadOccupancy(tx, res, fromMs, new Set(props.map((p) => p.opId)), horizonEnd);

    // Sequence: inside each jobcard, a group starts only after every earlier group has finished. Checked
    // both ways for each operation of this commit: its slot must not start before an earlier step ends,
    // nor end after a later step that keeps its committed slot starts. Work in progress counts as an
    // earlier step only (it has started already); a not-started slot that has passed holds nothing.
    const plannedById = new Map(planned.map((p) => [p.opId, p]));
    for (const jcId of jobcards.keys()) {
      const number = jobcards.get(jcId)!.number;
      const spans = ops.filter((o) => o.jobcardId === jcId).flatMap((o) => {
        const p = plannedById.get(o.id);
        if (p) return [{ op: o, sequence: o.sequence, start: p.start, end: p.end, planned: true, running: false }];
        if (o.status === "IN_PROGRESS") {
          const iv = running.get(o.id);
          return [{ op: o, sequence: o.sequence, start: iv?.start ?? fromMs, end: iv ? iv.end : horizonEnd, planned: false, running: true }];
        }
        return hasLiveWindow(o, fromMs)
          ? [{ op: o, sequence: o.sequence, start: o.plannedStart!.getTime(), end: o.plannedEnd!.getTime(), planned: false, running: false }]
          : [];
      });
      const groups = sequenceGroups(spans);
      for (let gi = 0; gi < groups.length; gi += 1) {
        for (let gj = gi + 1; gj < groups.length; gj += 1) {
          for (const a of groups[gi]) {
            for (const b of groups[gj]) {
              if (b.running || !(a.planned || b.planned) || b.start >= a.end) continue;
              if (b.planned) {
                throw new HttpError(`${opLabel(number, b.op)} would start at ${fmtIstDateTime(b.start)}, before ${opLabel(number, a.op)} finishes (${fmtIstDateTime(a.end)}) — preview the plan again`, 422);
              }
              throw new HttpError(`${opLabel(number, a.op)} would finish at ${fmtIstDateTime(a.end)}, after ${opLabel(number, b.op)} starts (${fmtIstDateTime(b.start)}), which keeps its committed slot — re-plan jobcard ${number} in full or move ${opLabel(number, b.op)} first`, 422);
            }
          }
        }
      }
    }

    // No double booking: against committed capacity, running work and each other.
    const capacityOf = (key: string) => res.get(key).capacity;
    for (const p of [...planned].sort((a, b) => a.start - b.start || a.opId - b.opId)) {
      const clash = findConflict(occupancy, { resourceKeys: p.keys, start: p.start, end: p.end }, capacityOf);
      if (clash) throw new HttpError(`${conflictMessage(p.label, resourceCodeOf(plant, p.keys[0]), p.start, p.end, clash)} — preview the plan again`, 409);
      addOccupancy(occupancy, { opId: p.opId, resourceKeys: p.keys, start: p.start, end: p.end, label: p.label });
    }

    for (const p of planned) {
      const claimed = await tx.jobcardOperation.updateMany({
        where: { id: p.opId, status: "NOT_STARTED" },
        data: { plannedStart: new Date(p.start), plannedEnd: new Date(p.end) },
      });
      if (claimed.count !== 1) throw new HttpError(`${p.label} changed while the schedule was being committed — preview the plan again`, 409);
    }
    const summary = [];
    for (const jc of jobcards.values()) {
      const mine = planned.filter((p) => p.op.jobcardId === jc.id).sort((a, b) => a.start - b.start);
      const start = Math.min(...mine.map((p) => p.start));
      const finish = Math.max(...mine.map((p) => p.end));
      const released = leftovers.filter((o) => o.jobcardId === jc.id);
      await tx.jobcardNote.create({
        data: {
          jobcardId: jc.id, kind: "SCHEDULE", authorId: user.id,
          body: (`Finite schedule committed: ${mine.length} operation(s), ${fmtIstDateTime(start)} to ${fmtIstDateTime(finish)} (${[...new Set(mine.map((p) => resourceCodeOf(plant, p.keys[0])))].join(", ")})`
            + (released.length ? `; ${released.length} operation(s) left unplanned: ${released.map((o) => o.sequence).join(", ")}` : "")).slice(0, 2000),
        },
      });
      await audit(user.email, "COMMIT_SCHEDULE", "Jobcard", jc.id, tx, {
        userId: user.id,
        details: {
          from: iso(fromMs),
          operations: mine.map((p) => ({
            id: p.opId, sequence: p.op.sequence, resource: p.keys[0],
            before: { start: p.op.plannedStart?.toISOString() ?? null, end: p.op.plannedEnd?.toISOString() ?? null },
            after: { start: iso(p.start), end: iso(p.end) },
          })),
          unplanned: released.map((o) => ({ id: o.id, sequence: o.sequence, before: { start: o.plannedStart?.toISOString() ?? null, end: o.plannedEnd?.toISOString() ?? null } })),
        },
      });
      summary.push({ id: jc.id, number: jc.number, operations: mine.length, unplanned: released.length, plannedStart: iso(start), plannedFinish: iso(finish) });
    }
    return { committed: planned.length, committedAt: committedAt.toISOString(), jobcards: summary, released: releasedJobcards };
  });
  return ok(result);
}

/* ═══════════════════════════════ manual plan ═══════════════════════════════ */

const planSchema = z.object({
  plannedStart: z.union([z.string().max(40), z.null()]).optional(),
  plannedEnd: z.union([z.string().max(40), z.null()]).optional(),
  machineId: z.union([z.number(), z.string(), z.null()]).optional()
    .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
    .refine((v) => v !== -1, "must be a valid record id"),
  clear: flag,
  reason: reasonText,
});

/**
 * PUT /jobcard-operations/:id/plan — move one NOT_STARTED operation of a committed schedule:
 * { plannedStart, plannedEnd? (default: start + its hours on the resource calendar), machineId?, reason? }
 * or { clear: true } to take it out of the schedule. 422 for an unavailable machine, 409 on overlap.
 * Under the release gate an unreleased draft work order may only be cleared (a move is a 409).
 */
export async function planOperation(operationId: number, body: Record<string, unknown>, user: SessionUser, db: typeof prisma = prisma, now: number = Date.now()): Promise<Response> {
  const input = parseInput(planSchema, body, LABELS);
  const result = await db.$transaction(async (tx) => {
    const op = await tx.jobcardOperation.findUnique({
      where: { id: operationId },
      select: { ...OP_SELECT, jobcard: { select: { id: true, number: true, status: true, scheduleCommittedAt: true, projectEngineerId: true, assignedOperatorId: true, releasedAt: true } } },
    });
    if (!op) throw new HttpError("Operation not found", 404);
    const jc = op.jobcard;
    const label = opLabel(jc.number, op);
    await assertJobcardWritable(tx, user, jc);
    if (!(OPEN_JOBCARD as readonly string[]).includes(jc.status)) {
      throw new HttpError(`Jobcard ${jc.number} is ${statusWord(jc.status)} — ${jc.status === "ON_HOLD" ? "resume it before planning" : "it can no longer be planned"}`, 409);
    }
    if (op.status !== "NOT_STARTED") throw new HttpError(`${label} is ${statusWord(op.status)} — only operations that have not started can be planned`, 409);
    if (!jc.scheduleCommittedAt) {
      throw new HttpError(`Jobcard ${jc.number} has no committed finite schedule yet — preview and commit it in the planner first, then adjust single operations`, 409);
    }
    const before = { start: op.plannedStart?.toISOString() ?? null, end: op.plannedEnd?.toISOString() ?? null, machineId: op.machineId };

    if (input.clear) {
      const claimed = await tx.jobcardOperation.updateMany({ where: { id: op.id, status: "NOT_STARTED" }, data: { plannedStart: null, plannedEnd: null } });
      if (claimed.count !== 1) throw new HttpError(`${label} changed meanwhile — reload and try again`, 409);
      await audit(user.email, "UNPLAN_OPERATION", "JobcardOperation", op.id, tx, { userId: user.id, details: { jobcardId: jc.id, before, reason: input.reason || null } });
      return { operation: { id: op.id, plannedStart: null, plannedEnd: null, machineId: op.machineId }, warnings: [] as string[] };
    }
    // Release gate: a slot committed before the rule came in may be cleared (above), not moved.
    if (awaitingRelease(jc) && releaseGateOn(await getControls(tx))) {
      throw new HttpError(`Jobcard ${jc.number} is not released — release the work order before planning it (its slot can still be cleared)`, 409);
    }

    let machineId = op.machineId;
    if (input.machineId !== undefined && input.machineId !== op.machineId) {
      if (input.machineId === null) machineId = null;
      else {
        const m = await tx.machine.findUnique({ where: { id: input.machineId }, select: { id: true, code: true, status: true, workCenterId: true, workCenter: { select: { code: true } } } });
        if (!m) throw new HttpError("Machine not found", 422);
        if (m.status === "RETIRED") throw new HttpError(`Machine ${m.code} is retired — plan the operation on an active machine`, 422);
        if (op.workCenterId && m.workCenterId && m.workCenterId !== op.workCenterId) {
          throw new HttpError(`Machine ${m.code} belongs to work centre ${m.workCenter?.code ?? m.workCenterId}, not to this operation's work centre — pick a machine of the same work centre`, 422);
        }
        machineId = m.id;
      }
    }

    const startRaw = parsePlannerDateTime(input.plannedStart ?? null);
    if (startRaw === null) throw new HttpError("Planned start is required (YYYY-MM-DDTHH:MM, IST)", 400);
    if (startRaw < istMidnightMs(istDayKey(now))) throw new HttpError("Planned start cannot be before today", 422);
    let start = ceilToMinute(startRaw);
    const explicitEnd = input.plannedEnd ? parsePlannerDateTime(input.plannedEnd) : null;
    if (input.plannedEnd && explicitEnd === null) throw new HttpError("Planned end must be a date-time (YYYY-MM-DDTHH:MM, IST)", 400);
    const horizonEnd = start + MAX_HORIZON_DAYS * DAY_MS;
    const plant = await loadPlant(tx, Math.min(start, now) - DAY_MS, horizonEnd + DAY_MS);
    const res = resourceCache(plant, now);
    const keys = res.keysOf({ machineId, workCenterId: op.workCenterId });
    const primary = res.get(keys[0]);
    for (const k of keys) {
      const r = res.get(k);
      if (r.unavailable) throw new HttpError(r.unavailable, 422);
    }
    const warnings: string[] = [];
    const minutes = operationMinutes(op.estimatedHours);
    let end: number;
    if (explicitEnd !== null) {
      end = ceilToMinute(explicitEnd);
      if (end <= start) throw new HttpError("Planned end must be after the planned start", 422);
      if (end - start > MAX_LOAD_DAYS * DAY_MS) throw new HttpError(`An operation cannot be planned over more than ${MAX_LOAD_DAYS} days`, 422);
      const work = workingTimeBetween(primary.windows, start, end) / MINUTE_MS;
      if (work <= 0) throw new HttpError(`There is no working time on ${primary.label} between ${fmtIstDateTime(start)} and ${fmtIstDateTime(end)}`, 422);
      if (work + 0.5 < minutes) warnings.push(`The window holds ${r2(work / 60)} h of working time on ${primary.label}; the estimate is ${r2(minutes / 60)} h`);
    } else {
      const snapped = snapForward(primary.windows, start);
      const blocked = keys.map((k) => res.get(k).blockedFrom).find((b) => b);
      if (snapped === null) throw new HttpError(blocked ? blocked.reason : `There is no working time on ${primary.label} after ${fmtIstDateTime(start)}`, 422);
      if (snapped > start) warnings.push(`${fmtIstDateTime(start)} is outside working time on ${primary.label} — the start moved to ${fmtIstDateTime(snapped)}`);
      start = snapped;
      const computed = addWorkingTime(primary.windows, start, minutes * MINUTE_MS);
      if (computed === null) {
        throw new HttpError(blocked ? `${blocked.reason}; the ${r2(minutes / 60)} h operation does not fit before it` : `The ${r2(minutes / 60)} h operation does not fit on ${primary.label} within ${MAX_HORIZON_DAYS} days`, 422);
      }
      end = computed;
    }
    for (const k of keys) {
      const b = res.get(k).blockedFrom;
      if (b && b.at < end) throw new HttpError(b.reason, 422);
    }

    // Write lock before reading capacity: re-stamp the committed schedule.
    await tx.jobcard.update({ where: { id: jc.id }, data: { scheduleCommittedAt: new Date(now), scheduleCommittedById: user.id } });
    const { occupancy, running, ops } = await loadOccupancy(tx, res, ceilToMinute(now), new Set([op.id]), horizonEnd + DAY_MS);
    const clash = findConflict(occupancy, { resourceKeys: keys, start, end }, (k) => res.get(k).capacity);
    if (clash) throw new HttpError(`${conflictMessage(label, resourceCodeOf(plant, keys[0]), start, end, clash)} — pick another time or machine`, 409);

    // Sequence is advisory here: the planner may overlap steps on purpose.
    for (const other of ops.filter((o) => o.jobcardId === jc.id && o.id !== op.id)) {
      const iv = other.status === "IN_PROGRESS" ? running.get(other.id) ?? null : hasWindow(other) ? { start: other.plannedStart!.getTime(), end: other.plannedEnd!.getTime() } : null;
      if (!iv) continue;
      if (other.sequence < op.sequence && iv.end > start) warnings.push(`Starts before ${opLabel(jc.number, other)} is planned to finish (${fmtIstDateTime(iv.end)})`);
      if (other.sequence > op.sequence && other.status === "NOT_STARTED" && iv.start < end) warnings.push(`Finishes after ${opLabel(jc.number, other)} is planned to start (${fmtIstDateTime(iv.start)})`);
    }

    const claimed = await tx.jobcardOperation.updateMany({
      where: { id: op.id, status: "NOT_STARTED" },
      data: { plannedStart: new Date(start), plannedEnd: new Date(end), ...(machineId !== op.machineId ? { machineId } : {}) },
    });
    if (claimed.count !== 1) throw new HttpError(`${label} changed meanwhile — reload and try again`, 409);
    const resourceCode = resourceCodeOf(plant, keys[0]);
    await tx.jobcardNote.create({
      data: {
        jobcardId: jc.id, kind: "SCHEDULE", authorId: user.id,
        body: `Operation ${op.sequence} ${op.processName} planned ${fmtIstDateTime(start)} to ${fmtIstDateTime(end)} on ${resourceCode}${input.reason ? ` — ${input.reason}` : ""}`.slice(0, 2000),
      },
    });
    await audit(user.email, "PLAN_OPERATION", "JobcardOperation", op.id, tx, {
      userId: user.id,
      details: { jobcardId: jc.id, before, after: { start: iso(start), end: iso(end), machineId }, resource: keys[0], reason: input.reason || null, warnings },
    });
    return {
      operation: { id: op.id, plannedStart: iso(start), plannedEnd: iso(end), machineId, resourceKey: keys[0], resourceCode, hours: r2(minutes / 60) },
      warnings,
    };
  });
  return ok(result);
}

/* ═══════════════════════════════ load view ═══════════════════════════════ */

export type LoadQuery = { from?: string | null; to?: string | null; days?: number | null };

export type LoadCell = { date: string; availableHours: number | null; bookedHours: number; utilisationPct: number | null };
export type LoadRow = {
  key: string;
  kind: ResourceKind;
  id: number | null;
  code: string;
  name: string;
  parentCode: string | null;
  capacity: number | null;
  state: "AVAILABLE" | "UNAVAILABLE" | "DOWN";
  stateReason: string | null;
  cells: LoadCell[];
  availableHours: number | null;
  bookedHours: number;
  utilisationPct: number | null;
};

export type PlannerLoad = {
  from: string;
  to: string;
  days: { date: string; label: string; holiday: string | null }[];
  rows: LoadRow[];
  bookings: PlanBooking[];
  unplanned: { operations: number; jobcards: number };
  /** Committed, not started, and the slot has passed (planned again by the default preview). */
  overdue: { operations: number; jobcards: number };
  committedJobcards: number;
  lateJobcards: { id: number; number: string; finish: string; endDate: string; lateDays: number }[];
};

/** Resolve ?from=&to= (YYYY-MM-DD, IST days; default today and 14 days). */
export function resolveLoadRange(query: LoadQuery, now: number = Date.now()): { fromDay: string; toDay: string } {
  const today = istDayKey(now);
  if (query.from && !isIsoDay(query.from)) throw new HttpError("From must be a date (YYYY-MM-DD)", 400);
  if (query.to && !isIsoDay(query.to)) throw new HttpError("To must be a date (YYYY-MM-DD)", 400);
  const fromDay = query.from || today;
  const days = query.days && Number.isInteger(query.days) && query.days > 0 ? Math.min(query.days, MAX_LOAD_DAYS) : 14;
  const toDay = query.to || addDayKey(fromDay, days - 1);
  if (toDay < fromDay) throw new HttpError("To must be on or after From", 400);
  if ((Date.parse(`${toDay}T00:00:00.000Z`) - Date.parse(`${fromDay}T00:00:00.000Z`)) / DAY_MS + 1 > MAX_LOAD_DAYS) {
    throw new HttpError(`The load view covers at most ${MAX_LOAD_DAYS} days`, 400);
  }
  return { fromDay, toDay };
}

/**
 * GET /planner/load — working hours available and booked per machine and work centre and day
 * (committed schedules plus work in progress), with the bookings for the board. Jobcards outside a
 * row-scoped user's view are counted but shown as "other work".
 */
export async function plannerLoad(user: SessionUser, query: LoadQuery = {}, db: DbClient = prisma, now: number = Date.now()): Promise<PlannerLoad> {
  const { fromDay, toDay } = resolveLoadRange(query, now);
  const fromMs = istMidnightMs(fromDay);
  const toMs = istMidnightMs(addDayKey(toDay, 1));
  const nowMin = ceilToMinute(now);
  const plant = await loadPlant(db, Math.min(fromMs, nowMin), Math.max(toMs, nowMin + DAY_MS));
  const res = resourceCache(plant, now);
  const [rows, openJobs] = await Promise.all([
    db.jobcardOperation.findMany({
      where: { status: { in: [...OPEN_OPERATION] }, jobcard: { status: { in: [...HOLDING_JOBCARD] } } },
      select: { ...OP_SELECT, jobcard: { select: { id: true, number: true, status: true, endDate: true, scheduleCommittedAt: true } } },
    }),
    db.jobcard.findMany({ where: { status: { in: [...OPEN_JOBCARD] } }, select: { id: true } }),
  ]);
  const visible = await visibleJobcards(user, [...new Set(rows.map((r) => r.jobcardId))], db);
  const canSee = (id: number) => visible === null || visible.has(id);

  const runFrom = Math.max(fromMs, nowMin);
  const bookings: (EngineBooking & { kind: PlanBooking["kind"]; jobcardId: number; jobcardNumber: string })[] = [];
  const unplannedJobs = new Set<number>();
  let unplannedOps = 0;
  const overdueJobs = new Set<number>();
  let overdueOps = 0;
  const committedJobs = new Set<number>();
  const finishByJob = new Map<number, number>();
  const openIds = new Set(openJobs.map((j) => j.id));
  for (const op of rows) {
    const keys = res.keysOf(op);
    const label = opLabel(op.jobcard.number, op);
    if (op.jobcard.scheduleCommittedAt) committedJobs.add(op.jobcardId);
    if (op.status === "IN_PROGRESS") {
      if (runFrom >= toMs) continue;
      const iv = runningOccupancy(res.get(keys[0]), runFrom, remainingMinutes(op.estimatedHours, op.actualHours));
      const span = iv ?? { start: runFrom, end: toMs };
      if (span.end > span.start) bookings.push({ opId: op.id, resourceKeys: keys, start: span.start, end: span.end, label: `${label} (in progress)`, kind: "RUNNING", jobcardId: op.jobcardId, jobcardNumber: op.jobcard.number });
      continue;
    }
    if (op.jobcard.scheduleCommittedAt && hasWindow(op)) {
      const s = op.plannedStart!.getTime(), e = op.plannedEnd!.getTime();
      finishByJob.set(op.jobcardId, Math.max(finishByJob.get(op.jobcardId) ?? 0, e));
      if (e > fromMs && s < toMs) bookings.push({ opId: op.id, resourceKeys: keys, start: s, end: e, label, kind: "COMMITTED", jobcardId: op.jobcardId, jobcardNumber: op.jobcard.number });
      // The slot passed and the operation never started: the default preview plans it again.
      if (e <= nowMin && openIds.has(op.jobcardId) && canSee(op.jobcardId)) {
        overdueOps += 1;
        overdueJobs.add(op.jobcardId);
      }
    } else if (openIds.has(op.jobcardId) && canSee(op.jobcardId)) {
      unplannedOps += 1;
      unplannedJobs.add(op.jobcardId);
    }
  }

  const dayKeys: string[] = [];
  for (let d = fromDay; d <= toDay; d = addDayKey(d, 1)) dayKeys.push(d);
  const byKey = new Map<string, typeof bookings>();
  for (const b of bookings) for (const k of b.resourceKeys) (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(b);

  const rowFor = (key: string, parentCode: string | null): LoadRow => {
    const r = res.get(key);
    const kind = resourceKindOf(key);
    const id = kind === "PLANT" ? null : Number(key.slice(2));
    const name = kind === "MACHINE" ? plant.machines.get(id!)?.name ?? key : kind === "WORK_CENTER" ? plant.workCenters.get(id!)?.name ?? key : "No machine or work centre";
    const mine = byKey.get(key) ?? [];
    const finite = Number.isFinite(r.capacity);
    const cells: LoadCell[] = dayKeys.map((day) => {
      const a = istMidnightMs(day), b = istMidnightMs(addDayKey(day, 1));
      const avail = finite ? (workingTimeBetween(r.windows, a, b) / MINUTE_MS) * r.capacity : null;
      const booked = mine.reduce((sum, bk) => sum + workingTimeBetween(r.windows, Math.max(bk.start, a), Math.min(bk.end, b)) / MINUTE_MS, 0);
      return {
        date: day,
        availableHours: avail === null ? null : r2(avail / 60),
        bookedHours: r2(booked / 60),
        utilisationPct: avail ? Math.round((booked / avail) * 100) : null,
      };
    });
    const availableHours = finite ? r2(cells.reduce((s, c) => s + (c.availableHours ?? 0), 0)) : null;
    const bookedHours = r2(cells.reduce((s, c) => s + c.bookedHours, 0));
    const down = r.blockedFrom && r.blockedFrom.at <= Math.max(nowMin, fromMs);
    return {
      key, kind, id, code: resourceCodeOf(plant, key), name, parentCode,
      capacity: finite ? r.capacity : null,
      state: r.unavailable ? "UNAVAILABLE" : down ? "DOWN" : "AVAILABLE",
      stateReason: r.unavailable ?? r.blockedFrom?.reason ?? null,
      cells, availableHours, bookedHours,
      utilisationPct: availableHours ? Math.round((bookedHours / availableHours) * 100) : null,
    };
  };

  const out: LoadRow[] = [];
  const centers = [...plant.workCenters.values()].sort((a, b) => a.code.localeCompare(b.code));
  const machines = [...plant.machines.values()].sort((a, b) => a.code.localeCompare(b.code));
  const used = (key: string) => (byKey.get(key)?.length ?? 0) > 0;
  for (const w of centers) {
    const wKey = workCenterKey(w.id);
    const mine = machines.filter((m) => m.workCenterId === w.id && (m.status !== "RETIRED" || used(machineKey(m.id))));
    if (!w.isActive && !used(wKey) && !mine.some((m) => used(machineKey(m.id)))) continue;
    out.push(rowFor(wKey, null));
    for (const m of mine) out.push(rowFor(machineKey(m.id), w.code));
  }
  for (const m of machines) {
    if (m.workCenterId && plant.workCenters.has(m.workCenterId)) continue;
    if (m.status === "RETIRED" && !used(machineKey(m.id))) continue;
    out.push(rowFor(machineKey(m.id), null));
  }
  if (used(PLANT_KEY)) out.push(rowFor(PLANT_KEY, null));

  const late: PlannerLoad["lateJobcards"] = [];
  for (const [jobId, finish] of finishByJob) {
    const row = rows.find((r) => r.jobcardId === jobId)!;
    const due = dueOf(row.jobcard);
    if (due !== null && finish > due && canSee(jobId)) {
      late.push({ id: jobId, number: row.jobcard.number, finish: iso(finish)!, endDate: storedDayKey(row.jobcard.endDate!), lateDays: Math.max(1, Math.round((Date.parse(`${istDayKey(finish - 1)}T00:00:00.000Z`) - Date.parse(`${storedDayKey(row.jobcard.endDate!)}T00:00:00.000Z`)) / DAY_MS)) });
    }
  }
  late.sort((a, b) => b.lateDays - a.lateDays || a.number.localeCompare(b.number));

  return {
    from: fromDay,
    to: toDay,
    days: dayKeys.map((d) => ({ date: d, label: shortDayLabel(d), holiday: plant.holidays.get(d) ?? null })),
    rows: out,
    bookings: bookings
      .map((b) => {
        const hidden = !canSee(b.jobcardId);
        return {
          operationId: hidden ? null : b.opId, jobcardId: hidden ? null : b.jobcardId, jobcardNumber: hidden ? null : b.jobcardNumber,
          label: hidden ? "Other work (not visible to you)" : b.label, hidden, resourceKeys: b.resourceKeys, resourceCode: resourceCodeOf(plant, b.resourceKeys[0]),
          start: iso(b.start)!, end: iso(b.end)!, kind: b.kind,
        };
      })
      .sort((a, b) => a.start.localeCompare(b.start) || a.resourceCode.localeCompare(b.resourceCode)),
    unplanned: { operations: unplannedOps, jobcards: unplannedJobs.size },
    overdue: { operations: overdueOps, jobcards: overdueJobs.size },
    committedJobcards: [...committedJobs].filter((id) => canSee(id) && openIds.has(id)).length,
    lateJobcards: late,
  };
}

/* ═══════════════════════════════ routing guard ═══════════════════════════════ */

/** Whether a POST /jobcards/:id/apply-routing body plans dates (the round-2 default is yes). */
export function applyRoutingPlansDates(body: Record<string, unknown>): boolean {
  const v = body.schedule;
  if (v === undefined || v === null || v === "") return true;
  return v === true || v === "true" || v === "1" || v === 1 || v === "on" || v === "yes";
}

const forceFlag = (v: unknown) => v === true || v === "true" || v === "1" || v === 1 || v === "on" || v === "yes";

/**
 * Guard in front of round-2 POST /jobcards/:id/plan-operations and apply-routing (with dates): a
 * jobcard with a committed finite schedule answers 409 unless a manager sends { force: true, reason }.
 * The forced path releases the commitment (audit + note) and returns null so round-2 routing runs.
 * Returns null whenever there is nothing to guard or round 2 refuses the call anyway.
 */
export async function guardCommittedSchedule(
  jobcardId: number,
  route: "plan-operations" | "apply-routing",
  body: Record<string, unknown>,
  user: SessionUser,
  db: typeof prisma = prisma,
): Promise<Response | null> {
  const jc = await db.jobcard.findUnique({
    where: { id: jobcardId },
    select: { id: true, number: true, status: true, scheduleCommittedAt: true, projectEngineerId: true, assignedOperatorId: true },
  });
  if (!jc || !jc.scheduleCommittedAt) return null;
  if (jc.status === "COMPLETED" || jc.status === "CANCELLED") return null;
  // Round 2 answers its own 403 to users who may not change this jobcard.
  if (!can(user.role, "jobcards", "write") || (await jobcardAccessError(user, jc, db)) || jobcardWriteAccessError(user, jc)) return null;
  const committedOn = fmtIstDay(jc.scheduleCommittedAt.getTime());
  if (!forceFlag(body.force)) {
    throw new HttpError(`Jobcard ${jc.number} has a committed finite schedule (${committedOn}); re-plan it in the planner, or send force with a reason`, 409);
  }
  if (!isManager(user)) throw new HttpError("Only an Admin or Manager can override a committed finite schedule — re-plan it in the planner instead", 403);
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 3) throw new HttpError("Give a reason (at least 3 characters) for overriding the committed finite schedule", 422);
  if (reason.length > 500) throw new HttpError("Reason must be at most 500 characters", 422);
  // Release only when round 2 is going to run: when it refuses (nothing open to plan, a routing that
  // cannot be applied, a bad body), it answers its own error and the commitment stays.
  if (route === "plan-operations") {
    const open = await db.jobcardOperation.count({ where: { jobcardId: jc.id, status: { in: [...OPEN_OPERATION] } } });
    if (!open) return null;
  } else {
    try {
      const plan = await planApplyRouting(db, jc.id, parseApplyInput(body));
      if (!plan.canApply || !plan.source) return null;
    } catch {
      return null;
    }
  }
  await db.$transaction(async (tx) => {
    const released = await tx.jobcard.updateMany({
      where: { id: jc.id, scheduleCommittedAt: { not: null } },
      data: { scheduleCommittedAt: null, scheduleCommittedById: null },
    });
    if (!released.count) return;
    await tx.jobcardNote.create({
      data: {
        jobcardId: jc.id, kind: "SCHEDULE", authorId: user.id,
        body: `Committed finite schedule (${committedOn}) released for ${route === "plan-operations" ? "a routing re-plan" : "applying the routing"}: ${reason}`.slice(0, 2000),
      },
    });
    await audit(user.email, "RELEASE_SCHEDULE", "Jobcard", jc.id, tx, {
      userId: user.id,
      details: { route, reason, committedAt: jc.scheduleCommittedAt!.toISOString() },
    });
  });
  return null;
}

/* ═══════════════════════════════ planner page ═══════════════════════════════ */

export type CandidateJobcard = {
  id: number;
  number: string;
  item: string;
  priority: string;
  endDate: string | null;
  committedAt: string | null;
  openOperations: number;
  unplannedOperations: number;
  /** Under the release gate: a draft work order that is not released yet (the preview skips it). */
  awaitingRelease: boolean;
};

export type CommittedOperation = {
  id: number;
  jobcardId: number;
  jobcardNumber: string;
  sequence: number;
  processName: string;
  hours: number | null;
  plannedStart: string;
  plannedEnd: string;
  machineId: number | null;
  machineCode: string | null;
  workCenterId: number | null;
  workCenterCode: string | null;
};

export type MachineOption = { id: number; code: string; name: string; workCenterId: number | null };

export type PlannerBoard = {
  load: PlannerLoad;
  candidates: CandidateJobcard[];
  committed: CommittedOperation[];
  machines: MachineOption[];
  activeWorkCenters: number;
};

/**
 * Data of the /scheduling/planner page: the load view plus the jobcards the user may preview, the
 * committed operations in the range (for manual moves) and the machines to move them to.
 */
export async function plannerBoard(user: SessionUser, query: LoadQuery = {}, db: DbClient = prisma, now: number = Date.now()): Promise<PlannerBoard> {
  const load = await plannerLoad(user, query, db, now);
  const rangeStart = new Date(istMidnightMs(load.from));
  const rangeEnd = new Date(istMidnightMs(addDayKey(load.to, 1)));
  const scope = await jobcardWhereForUser(user, db);
  const [candidateRows, committedRows, machineRows, activeWorkCenters, controls] = await Promise.all([
    db.jobcard.findMany({
      where: { AND: [scope, { status: { in: [...OPEN_JOBCARD] } }, { operations: { some: { status: "NOT_STARTED" } } }] },
      select: {
        id: true, number: true, itemDescription: true, priority: true, endDate: true, scheduleCommittedAt: true, status: true, releasedAt: true,
        operations: { where: { status: "NOT_STARTED" }, select: { plannedStart: true, plannedEnd: true } },
      },
      orderBy: { number: "asc" },
      take: 300,
    }),
    db.jobcardOperation.findMany({
      where: {
        status: "NOT_STARTED",
        plannedStart: { not: null, lt: rangeEnd },
        plannedEnd: { gt: rangeStart },
        jobcard: { is: { AND: [scope, { scheduleCommittedAt: { not: null } }, { status: { in: [...OPEN_JOBCARD] } }] } },
      },
      select: {
        id: true, sequence: true, processName: true, estimatedHours: true, plannedStart: true, plannedEnd: true, machineId: true, workCenterId: true,
        machine: { select: { code: true } },
        workCenter: { select: { code: true } },
        jobcard: { select: { id: true, number: true } },
      },
      orderBy: [{ plannedStart: "asc" }, { id: "asc" }],
      take: 300,
    }),
    db.machine.findMany({ where: { status: { not: "RETIRED" } }, select: { id: true, code: true, name: true, workCenterId: true }, orderBy: { code: "asc" } }),
    db.workCenter.count({ where: { isActive: true } }),
    getControls(db),
  ]);
  const gate = releaseGateOn(controls);
  return {
    load,
    candidates: candidateRows.map((j) => ({
      id: j.id,
      number: j.number,
      item: j.itemDescription,
      priority: j.priority,
      endDate: j.endDate ? storedDayKey(j.endDate) : null,
      committedAt: j.scheduleCommittedAt ? j.scheduleCommittedAt.toISOString() : null,
      openOperations: j.operations.length,
      unplannedOperations: j.operations.filter((o) => !o.plannedStart || !o.plannedEnd).length,
      awaitingRelease: gate && awaitingRelease(j),
    })),
    committed: committedRows.map((o) => ({
      id: o.id,
      jobcardId: o.jobcard.id,
      jobcardNumber: o.jobcard.number,
      sequence: o.sequence,
      processName: o.processName,
      hours: o.estimatedHours === null ? null : num(o.estimatedHours),
      plannedStart: o.plannedStart!.toISOString(),
      plannedEnd: o.plannedEnd!.toISOString(),
      machineId: o.machineId,
      machineCode: o.machine?.code ?? null,
      workCenterId: o.workCenterId,
      workCenterCode: o.workCenter?.code ?? null,
    })),
    machines: machineRows.map((m) => ({ id: m.id, code: m.code, name: m.name, workCenterId: m.workCenterId })),
    activeWorkCenters,
  };
}
