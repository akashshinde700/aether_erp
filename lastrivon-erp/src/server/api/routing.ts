import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok } from "@/lib/api";
import { posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { businessDay, todayISO } from "@/lib/format";
import { isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser, jobcardWriteAccessError } from "@/lib/scoping";
import {
  BUCKET_BEFORE, BUCKET_LATER, BUCKET_PAST_DUE, BUCKET_UNSCHEDULED, DEFAULT_WORKING_MASK, ITEM_TYPE_LABEL, ROUTABLE_ITEM_TYPES,
  WINDOW_SOURCE_LABEL, WORK_CENTER_KINDS, WORK_CENTER_KIND_LABEL,
  addDays, buildCapacityPlan, dailyCapacityHours, dayKey, describeMask, forwardSchedule, istDay, lateDays, makeCalendar,
  normaliseBatchQty, operationEstimatedHours, r2, r3, remainingHours, resolveLoadWindow, routingStandard, stationHoursPerDay,
  stepStandard, unionMasks,
  type CapacityPlan, type RoutingStandard, type RoutingStepStandard, type WindowSource, type WorkCalendar, type WorkCenterKindKey,
} from "@/lib/capacity";

/* ═══════════════════════════════ input helpers ═══════════════════════════════ */

const text = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? undefined : String(v).trim()))
  .refine((v) => v === undefined || v.length <= max, `must be at most ${max} characters`);
const idRef = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "must be a valid record id");
const decimalIn = (min: number, max: number) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || (typeof v === "string" && v.trim() === "") ? undefined : Number(v)))
  .refine((v) => v === undefined || (Number.isFinite(v) && v >= min && v <= max), `must be between ${min} and ${max}`);
const intIn = (min: number, max: number) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || (typeof v === "string" && v.trim() === "") ? undefined : Number(v)))
  .refine((v) => v === undefined || (Number.isInteger(v) && v >= min && v <= max), `must be a whole number from ${min} to ${max}`);
const flag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? undefined : v === true || v === "true" || v === "1" || v === 1 || v === "on" || v === "yes"));
const idList = (max: number) => z.array(z.union([z.number(), z.string()])).max(max, `can list at most ${max} records`).optional()
  .transform((arr) => (arr === undefined ? undefined : arr.map((v) => posInt(v) ?? -1)))
  .refine((arr) => arr === undefined || (arr.every((v) => v > 0) && new Set(arr).size === arr.length), "must be distinct valid record ids");

const FIELD_LABELS: Record<string, string> = {
  code: "Code", name: "Name", departmentId: "Department", kind: "Kind", capacityHoursPerDay: "Capacity hours per day",
  efficiencyPct: "Efficiency %", costPerHour: "Cost per hour", parallelStations: "Parallel stations", isActive: "Active",
  remarks: "Remarks", machineIds: "Machines", sequence: "Sequence", operationName: "Operation name", workCenterId: "Work center",
  processId: "Process", setupMinutes: "Setup minutes", runMinutesPerUnit: "Run minutes per unit", queueMinutes: "Queue minutes",
  moveMinutes: "Move minutes", isOutsourced: "Outsourced", vendorId: "Vendor", outsourceRate: "Outsource rate",
  inspectionRequired: "Inspection required", instructions: "Instructions", bomId: "BOM", operations: "Operations",
  sourceItemId: "Source item", mode: "Mode", schedule: "Plan dates", sourceBomId: "Source BOM", targetBomId: "Target BOM",
};

/** zod parse with plain-English messages ("Operation 3: Setup minutes must be between 0 and 100000"). */
function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input);
  if (res.success) return res.data;
  const issue = res.error.issues[0];
  const path = issue?.path ?? [];
  const key = String(path[path.length - 1] ?? "");
  const opIndex = path[0] === "operations" && typeof path[1] === "number" ? path[1] : null;
  const label = FIELD_LABELS[key] ?? (key ? key : "Request");
  const message = issue?.message ?? "is invalid";
  const where = opIndex !== null ? `Operation ${opIndex + 1}: ` : "";
  throw new HttpError(`${where}${label}${message.startsWith("must") ? " " : ": "}${message}`, 400);
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
const dayIso = (d: Date | null | undefined): string | null => (d ? dayKey(istDay(d)) : null);

function normaliseCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "-");
}
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9._/-]{0,19}$/;

const OPEN_JOBCARD = ["DRAFT", "IN_PROGRESS"] as const;
const OPEN_OPERATION = ["NOT_STARTED", "IN_PROGRESS"] as const;

/* ═══════════════════════════════ calendars ═══════════════════════════════ */

export type PlantCalendars = {
  plant: WorkCalendar;
  forWorkCenter: (workCenterId: number | null) => WorkCalendar;
  /** "Mon–Sat (default)" or "from shifts" — shown on the capacity page. */
  plantSource: "SHIFTS" | "DEFAULT";
  holidays: { date: string; name: string }[];
};

/**
 * Working days of a work center, read the way the OEE module reads shifts (a plant-wide shift,
 * Shift.workCenterId null, applies to every work center; a work center's own shifts run in
 * addition): a day works when any active plant-wide shift or any active shift of the work center
 * runs on it. Without any active shift that applies, Monday to Saturday. Holiday rows are always
 * off.
 */
export async function loadCalendars(db: DbClient, from: Date): Promise<PlantCalendars> {
  const [holidayRows, shifts] = await Promise.all([
    db.holiday.findMany({ where: { date: { gte: addDays(from, -1) } }, select: { date: true, name: true }, orderBy: { date: "asc" } }),
    db.shift.findMany({ where: { isActive: true }, select: { workCenterId: true, daysMask: true } }),
  ]);
  const holidayDates = holidayRows.map((h) => h.date);
  const plantMasks = shifts.filter((s) => s.workCenterId === null).map((s) => s.daysMask);
  const plantMask = unionMasks(plantMasks);
  const plant = makeCalendar(plantMask ?? DEFAULT_WORKING_MASK, holidayDates);
  const cache = new Map<number, WorkCalendar>();
  const forWorkCenter = (id: number | null): WorkCalendar => {
    if (id === null) return plant;
    const hit = cache.get(id);
    if (hit) return hit;
    const own = shifts.filter((s) => s.workCenterId === id).map((s) => s.daysMask);
    const mask = own.length ? unionMasks([...plantMasks, ...own]) : plantMask;
    const cal = mask ? makeCalendar(mask, holidayDates) : plant;
    cache.set(id, cal);
    return cal;
  };
  return {
    plant,
    forWorkCenter,
    plantSource: plantMask ? "SHIFTS" : "DEFAULT",
    holidays: holidayRows.map((h) => ({ date: dayKey(istDay(h.date)), name: h.name })),
  };
}

/* ═══════════════════════════════ work centers ═══════════════════════════════ */

export type WorkCenterMachine = { id: number; code: string; name: string; status: string; departmentName: string | null };

export type WorkCenterRow = {
  id: number;
  code: string;
  name: string;
  kind: WorkCenterKindKey;
  kindLabel: string;
  departmentId: number | null;
  departmentName: string | null;
  capacityHoursPerDay: number;
  efficiencyPct: number;
  costPerHour: number;
  parallelStations: number;
  /** capacity hours × stations × efficiency. */
  dailyCapacityHours: number;
  isActive: boolean;
  remarks: string | null;
  machines: WorkCenterMachine[];
  routingOps: number;
  routedItems: number;
  openOps: number;
  openHours: number;
  updatedAt: string;
};

const WORK_CENTER_INCLUDE = {
  department: { select: { id: true, name: true } },
  machines: { select: { id: true, code: true, name: true, status: true, department: { select: { name: true } } }, orderBy: { code: "asc" } },
} satisfies Prisma.WorkCenterInclude;

type WorkCenterWithRelations = Prisma.WorkCenterGetPayload<{ include: typeof WORK_CENTER_INCLUDE }>;

function toWorkCenterRow(
  wc: WorkCenterWithRelations,
  usage: { routingOps: number; routedItems: number; openOps: number; openHours: number },
): WorkCenterRow {
  const kind = (WORK_CENTER_KINDS as readonly string[]).includes(wc.kind) ? (wc.kind as WorkCenterKindKey) : "MACHINE";
  return {
    id: wc.id,
    code: wc.code,
    name: wc.name,
    kind,
    kindLabel: WORK_CENTER_KIND_LABEL[kind],
    departmentId: wc.departmentId,
    departmentName: wc.department?.name ?? null,
    capacityHoursPerDay: num(wc.capacityHoursPerDay),
    efficiencyPct: num(wc.efficiencyPct),
    costPerHour: num(wc.costPerHour),
    parallelStations: wc.parallelStations,
    dailyCapacityHours: dailyCapacityHours(wc),
    isActive: wc.isActive,
    remarks: wc.remarks,
    machines: wc.machines.map((m) => ({ id: m.id, code: m.code, name: m.name, status: m.status, departmentName: m.department?.name ?? null })),
    ...usage,
    updatedAt: wc.updatedAt.toISOString(),
  };
}

/** Work centers with their machines, routing use and open jobcard load (hours still to do). */
export async function loadWorkCenters(db: DbClient = prisma, where: Prisma.WorkCenterWhereInput = {}): Promise<WorkCenterRow[]> {
  const centers = await db.workCenter.findMany({ where, include: WORK_CENTER_INCLUDE, orderBy: [{ isActive: "desc" }, { code: "asc" }] });
  if (!centers.length) return [];
  const ids = centers.map((c) => c.id);
  const [routeOps, openOps] = await Promise.all([
    db.routingOperation.findMany({ where: { workCenterId: { in: ids }, isActive: true }, select: { workCenterId: true, itemId: true } }),
    db.jobcardOperation.findMany({
      where: { workCenterId: { in: ids }, status: { in: [...OPEN_OPERATION] }, jobcard: { status: { in: [...OPEN_JOBCARD, "ON_HOLD"] } } },
      select: { workCenterId: true, estimatedHours: true, actualHours: true },
    }),
  ]);
  return centers.map((c) => {
    const mineRoute = routeOps.filter((r) => r.workCenterId === c.id);
    const mineOpen = openOps.filter((o) => o.workCenterId === c.id);
    return toWorkCenterRow(c, {
      routingOps: mineRoute.length,
      routedItems: new Set(mineRoute.map((r) => r.itemId)).size,
      openOps: mineOpen.length,
      openHours: r2(mineOpen.reduce((s, o) => s + remainingHours(o.estimatedHours, o.actualHours), 0)),
    });
  });
}

export async function loadWorkCenter(id: number, db: DbClient = prisma): Promise<WorkCenterRow | null> {
  const [row] = await loadWorkCenters(db, { id });
  return row ?? null;
}

const workCenterSchema = z.object({
  code: text(20),
  name: text(120),
  departmentId: idRef,
  kind: z.enum(WORK_CENTER_KINDS).optional(),
  capacityHoursPerDay: decimalIn(0, 24),
  efficiencyPct: decimalIn(1, 200),
  costPerHour: decimalIn(0, 1_000_000),
  parallelStations: intIn(1, 100),
  isActive: flag,
  remarks: text(1000),
  machineIds: idList(200),
});

async function assertDepartment(db: DbClient, id: number | null | undefined): Promise<void> {
  if (!id) return;
  const dept = await db.department.findUnique({ where: { id }, select: { isActive: true, name: true } });
  if (!dept) throw new HttpError("Department not found", 422);
  if (!dept.isActive) throw new HttpError(`Department ${dept.name} is inactive`, 422);
}

/**
 * Make `machineIds` exactly the machines of a work center. Machines dropped from the list are
 * released; machines that sat in another work center move (reported as warnings).
 */
async function assignMachines(db: DbClient, workCenterId: number, machineIds: number[]): Promise<string[]> {
  const warnings: string[] = [];
  const machines = machineIds.length
    ? await db.machine.findMany({ where: { id: { in: machineIds } }, include: { workCenter: { select: { id: true, code: true } } } })
    : [];
  if (machines.length !== machineIds.length) throw new HttpError("A selected machine no longer exists", 422);
  for (const m of machines) {
    if (m.workCenterId === workCenterId) continue;
    if (m.status !== "ACTIVE") throw new HttpError(`Machine ${m.code} is retired — reactivate it before assigning it`, 422);
    if (m.workCenter) warnings.push(`Machine ${m.code} moved from work center ${m.workCenter.code}`);
  }
  await db.machine.updateMany({ where: { workCenterId, id: { notIn: machineIds.length ? machineIds : [-1] } }, data: { workCenterId: null } });
  if (machineIds.length) await db.machine.updateMany({ where: { id: { in: machineIds } }, data: { workCenterId } });
  return warnings;
}

export async function createWorkCenter(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseInput(workCenterSchema, body);
  const code = normaliseCode(input.code ?? "");
  if (!code) throw new HttpError("Enter a work center code, e.g. WC-VMC", 422);
  if (!CODE_PATTERN.test(code)) throw new HttpError("Code may use letters, digits, dot, slash, dash and underscore (max 20)", 422);
  if (!input.name) throw new HttpError("Enter the work center name", 422);
  await assertDepartment(prisma, input.departmentId);
  const result = await prisma.$transaction(async (tx) => {
    const clash = await tx.workCenter.findUnique({ where: { code }, select: { id: true } });
    if (clash) throw new HttpError(`Work center code ${code} is already used`, 409);
    const wc = await tx.workCenter.create({
      data: {
        code,
        name: input.name!,
        departmentId: input.departmentId ?? null,
        kind: input.kind ?? "MACHINE",
        capacityHoursPerDay: input.capacityHoursPerDay ?? 8,
        efficiencyPct: input.efficiencyPct ?? 100,
        costPerHour: r2(input.costPerHour ?? 0),
        parallelStations: input.parallelStations ?? 1,
        isActive: input.isActive ?? true,
        remarks: input.remarks || null,
      },
    });
    const warnings = input.machineIds?.length ? await assignMachines(tx, wc.id, input.machineIds) : [];
    await audit(user.email, "CREATE", "WorkCenter", wc.id, tx);
    return { id: wc.id, code: wc.code, warnings };
  });
  return ok(result, 201);
}

/** Open work and routings that still point at a work center (warnings when it is deactivated). */
async function workCenterUsage(db: DbClient, id: number) {
  const [routingOps, openOps] = await Promise.all([
    db.routingOperation.count({ where: { workCenterId: id, isActive: true } }),
    db.jobcardOperation.count({ where: { workCenterId: id, status: { in: [...OPEN_OPERATION] }, jobcard: { status: { in: [...OPEN_JOBCARD, "ON_HOLD"] } } } }),
  ]);
  return { routingOps, openOps };
}

export async function updateWorkCenter(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseInput(workCenterSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    const wc = await tx.workCenter.findUnique({ where: { id } });
    if (!wc) throw new HttpError("Work center not found", 404);
    const data: Prisma.WorkCenterUncheckedUpdateInput = {};
    if (input.code !== undefined) {
      const code = normaliseCode(input.code);
      if (!code || !CODE_PATTERN.test(code)) throw new HttpError("Code may use letters, digits, dot, slash, dash and underscore (max 20)", 422);
      if (code !== wc.code) {
        const clash = await tx.workCenter.findUnique({ where: { code }, select: { id: true } });
        if (clash) throw new HttpError(`Work center code ${code} is already used`, 409);
        data.code = code;
      }
    }
    if (input.name !== undefined) {
      if (!input.name) throw new HttpError("The work center name cannot be empty", 422);
      data.name = input.name;
    }
    // Only a changed department must be active: the edit form always sends the current one, and a
    // work center whose department was deactivated later must stay editable.
    if (input.departmentId !== undefined && input.departmentId !== wc.departmentId) {
      await assertDepartment(tx, input.departmentId);
      data.departmentId = input.departmentId;
    }
    if (input.kind !== undefined) data.kind = input.kind;
    if (input.capacityHoursPerDay !== undefined) data.capacityHoursPerDay = input.capacityHoursPerDay;
    if (input.efficiencyPct !== undefined) data.efficiencyPct = input.efficiencyPct;
    if (input.costPerHour !== undefined) data.costPerHour = r2(input.costPerHour);
    if (input.parallelStations !== undefined) data.parallelStations = input.parallelStations;
    if (input.remarks !== undefined) data.remarks = input.remarks || null;
    const warnings: string[] = [];
    if (input.isActive !== undefined && input.isActive !== wc.isActive) {
      data.isActive = input.isActive;
      if (!input.isActive) {
        const usage = await workCenterUsage(tx, id);
        if (usage.routingOps) warnings.push(`${usage.routingOps} routing operation(s) use this work center — routings with it cannot be applied to jobcards until you choose another work center`);
        if (usage.openOps) warnings.push(`${usage.openOps} open jobcard operation(s) still run here; they stay on the capacity plan until finished`);
      }
    }
    await tx.workCenter.update({ where: { id }, data });
    if (input.machineIds !== undefined) warnings.push(...(await assignMachines(tx, id, input.machineIds)));
    await audit(user.email, data.isActive === false ? "DEACTIVATE" : data.isActive === true ? "ACTIVATE" : "UPDATE", "WorkCenter", id, tx);
    return { id, warnings };
  });
  return ok(result);
}

export async function setWorkCenterMachines(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseInput(z.object({ machineIds: idList(200) }), body);
  if (input.machineIds === undefined) throw new HttpError("Send machineIds: the full list of machines for this work center", 400);
  const machineIds = input.machineIds;
  const result = await prisma.$transaction(async (tx) => {
    const wc = await tx.workCenter.findUnique({ where: { id }, select: { id: true } });
    if (!wc) throw new HttpError("Work center not found", 404);
    const warnings = await assignMachines(tx, id, machineIds);
    await audit(user.email, "ASSIGN_MACHINES", "WorkCenter", id, tx);
    return { id, machines: machineIds.length, warnings };
  });
  return ok(result);
}

/** Delete only an unused work center; anything with history must be deactivated instead. */
export async function deleteWorkCenter(id: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const wc = await tx.workCenter.findUnique({ where: { id }, select: { id: true, code: true } });
    if (!wc) throw new HttpError("Work center not found", 404);
    const [routing, jobOps, logs, downtimes, shifts] = await Promise.all([
      tx.routingOperation.count({ where: { workCenterId: id } }),
      tx.jobcardOperation.count({ where: { workCenterId: id } }),
      tx.machineLog.count({ where: { workCenterId: id } }),
      tx.machineDowntime.count({ where: { workCenterId: id } }),
      tx.shift.count({ where: { workCenterId: id } }),
    ]);
    const uses = [
      routing ? `${routing} routing operation(s)` : "",
      jobOps ? `${jobOps} jobcard operation(s)` : "",
      logs ? `${logs} machine log(s)` : "",
      downtimes ? `${downtimes} downtime record(s)` : "",
      shifts ? `${shifts} shift(s)` : "",
    ].filter(Boolean);
    if (uses.length) throw new HttpError(`${wc.code} is used by ${uses.join(", ")} — deactivate it instead so history keeps its work center`, 409);
    await tx.machine.updateMany({ where: { workCenterId: id }, data: { workCenterId: null } });
    await tx.workCenter.delete({ where: { id } });
    await audit(user.email, "DELETE", "WorkCenter", id, tx);
    return { id, deleted: true };
  });
  return ok(result);
}

/* ═══════════════════════════════ routings ═══════════════════════════════ */

export type RoutingOpRow = {
  id: number;
  sequence: number;
  operationName: string;
  workCenterId: number | null;
  workCenter: { id: number; code: string; name: string; costPerHour: number; isActive: boolean; departmentName: string | null } | null;
  processId: number | null;
  process: { id: number; code: string; name: string; isActive: boolean } | null;
  setupMinutes: number;
  runMinutesPerUnit: number;
  queueMinutes: number;
  moveMinutes: number;
  isOutsourced: boolean;
  vendorId: number | null;
  vendor: { id: number; code: string; name: string } | null;
  outsourceRate: number | null;
  inspectionRequired: boolean;
  instructions: string | null;
  usedOnJobcards: number;
  standard: RoutingStepStandard;
};

export type RoutingDetail = {
  item: { id: number; code: string; name: string; type: string; typeLabel: string; uom: string | null; isActive: boolean; routable: boolean };
  bomId: number | null;
  bom: { id: number; code: string; name: string; revision: number } | null;
  boms: { id: number; code: string; name: string; revision: number; isActive: boolean; ops: number }[];
  defaultRouteOps: number;
  operations: RoutingOpRow[];
  batchQty: number;
  defaultBatchQty: number;
  standard: RoutingStandard;
  updatedAt: string | null;
  archivedOps: number;
};

const ROUTE_OP_INCLUDE = {
  workCenter: { select: { id: true, code: true, name: true, costPerHour: true, isActive: true, department: { select: { name: true } } } },
  process: { select: { id: true, code: true, name: true, isActive: true } },
  vendor: { select: { id: true, code: true, name: true } },
  _count: { select: { jobcardOperations: true } },
} satisfies Prisma.RoutingOperationInclude;

type RouteOpWithRelations = Prisma.RoutingOperationGetPayload<{ include: typeof ROUTE_OP_INCLUDE }>;

function stepOf(op: { setupMinutes: unknown; runMinutesPerUnit: unknown; queueMinutes: unknown; moveMinutes: unknown; isOutsourced: boolean; outsourceRate: unknown; workCenter: { costPerHour: unknown } | null }) {
  return {
    setupMinutes: num(op.setupMinutes),
    runMinutesPerUnit: num(op.runMinutesPerUnit),
    queueMinutes: num(op.queueMinutes),
    moveMinutes: num(op.moveMinutes),
    costPerHour: op.workCenter ? num(op.workCenter.costPerHour) : null,
    isOutsourced: op.isOutsourced,
    outsourceRate: numOrNull(op.outsourceRate),
  };
}

function toRoutingOpRow(op: RouteOpWithRelations, batchQty: number): RoutingOpRow {
  return {
    id: op.id,
    sequence: op.sequence,
    operationName: op.operationName,
    workCenterId: op.workCenterId,
    workCenter: op.workCenter
      ? { id: op.workCenter.id, code: op.workCenter.code, name: op.workCenter.name, costPerHour: num(op.workCenter.costPerHour), isActive: op.workCenter.isActive, departmentName: op.workCenter.department?.name ?? null }
      : null,
    processId: op.processId,
    process: op.process,
    setupMinutes: num(op.setupMinutes),
    runMinutesPerUnit: num(op.runMinutesPerUnit),
    queueMinutes: num(op.queueMinutes),
    moveMinutes: num(op.moveMinutes),
    isOutsourced: op.isOutsourced,
    vendorId: op.vendorId,
    vendor: op.vendor,
    outsourceRate: numOrNull(op.outsourceRate),
    inspectionRequired: op.inspectionRequired,
    instructions: op.instructions,
    usedOnJobcards: op._count.jobcardOperations,
    standard: stepStandard(stepOf(op), batchQty),
  };
}

/** The standard batch used for per-unit setup absorption: the item's reorder quantity, else 1. */
function defaultBatchOf(item: { reorderQty: unknown }): number {
  return normaliseBatchQty(num(item.reorderQty) > 0 ? num(item.reorderQty) : 1);
}

/** An item's route (default, or BOM-specific with `bomId`) with standard time and cost. */
export async function loadRouting(
  itemId: number,
  opts: { bomId?: number | null; batchQty?: number | null } = {},
  db: DbClient = prisma,
): Promise<RoutingDetail | null> {
  const item = await db.item.findUnique({
    where: { id: itemId },
    select: { id: true, code: true, name: true, type: true, isActive: true, reorderQty: true, uom: { select: { code: true } } },
  });
  if (!item) return null;
  const bomId = opts.bomId ?? null;
  const [boms, ops, archivedOps, defaultRouteOps] = await Promise.all([
    db.bom.findMany({ where: { finishedItemId: itemId }, select: { id: true, code: true, name: true, revision: true, isActive: true }, orderBy: [{ isActive: "desc" }, { code: "asc" }] }),
    db.routingOperation.findMany({ where: { itemId, bomId, isActive: true }, include: ROUTE_OP_INCLUDE, orderBy: [{ sequence: "asc" }, { id: "asc" }] }),
    db.routingOperation.count({ where: { itemId, bomId, isActive: false } }),
    db.routingOperation.count({ where: { itemId, bomId: null, isActive: true } }),
  ]);
  const bomRouteCounts = boms.length
    ? await db.routingOperation.groupBy({ by: ["bomId"], where: { itemId, bomId: { in: boms.map((b) => b.id) }, isActive: true }, _count: { _all: true } })
    : [];
  const bom = bomId ? boms.find((b) => b.id === bomId) ?? null : null;
  if (bomId && !bom) throw new HttpError("That BOM does not belong to this item", 422);
  const defaultBatchQty = defaultBatchOf(item);
  const batchQty = opts.batchQty && opts.batchQty > 0 ? normaliseBatchQty(opts.batchQty) : defaultBatchQty;
  const rows = ops.map((op) => toRoutingOpRow(op, batchQty));
  const updated = ops.reduce<Date | null>((latest, op) => (!latest || op.updatedAt > latest ? op.updatedAt : latest), null);
  return {
    item: {
      id: item.id, code: item.code, name: item.name, type: item.type, typeLabel: ITEM_TYPE_LABEL[item.type] ?? item.type,
      uom: item.uom?.code ?? null, isActive: item.isActive, routable: (ROUTABLE_ITEM_TYPES as readonly string[]).includes(item.type),
    },
    bomId,
    bom: bom ? { id: bom.id, code: bom.code, name: bom.name, revision: bom.revision } : null,
    boms: boms.map((b) => ({ ...b, ops: bomRouteCounts.find((c) => c.bomId === b.id)?._count._all ?? 0 })),
    defaultRouteOps,
    operations: rows,
    batchQty,
    defaultBatchQty,
    standard: routingStandard(ops.map(stepOf), batchQty),
    updatedAt: iso(updated),
    archivedOps,
  };
}

export type RoutingSummaryRow = {
  itemId: number;
  code: string;
  name: string;
  type: string;
  typeLabel: string;
  isActive: boolean;
  hasRouting: boolean;
  ops: number;
  workCenters: string;
  setupMinutes: number;
  runMinutesPerUnit: number;
  batchQty: number;
  minutesPerUnit: number;
  costPerUnit: number;
  unpricedSteps: number;
  outsourcedSteps: number;
  inspectionSteps: number;
  bomRoutes: number;
  updatedAt: string | null;
};

/** Every routable item (finished goods, sub-assemblies) and anything else that has a route. */
export async function loadRoutingSummaries(db: DbClient = prisma): Promise<RoutingSummaryRow[]> {
  const items = await db.item.findMany({
    where: { OR: [{ type: { in: [...ROUTABLE_ITEM_TYPES] } }, { routingOperations: { some: { isActive: true } } }] },
    select: {
      id: true, code: true, name: true, type: true, isActive: true, reorderQty: true,
      routingOperations: {
        where: { isActive: true },
        select: {
          bomId: true, sequence: true, setupMinutes: true, runMinutesPerUnit: true, queueMinutes: true, moveMinutes: true,
          isOutsourced: true, outsourceRate: true, inspectionRequired: true, updatedAt: true,
          workCenter: { select: { code: true, costPerHour: true } },
        },
        orderBy: { sequence: "asc" },
      },
    },
    orderBy: { code: "asc" },
  });
  return items.map((it) => {
    const route = it.routingOperations.filter((o) => o.bomId === null);
    const batchQty = defaultBatchOf(it);
    const std = routingStandard(route.map(stepOf), batchQty);
    const updated = it.routingOperations.reduce<Date | null>((l, o) => (!l || o.updatedAt > l ? o.updatedAt : l), null);
    return {
      itemId: it.id,
      code: it.code,
      name: it.name,
      type: it.type,
      typeLabel: ITEM_TYPE_LABEL[it.type] ?? it.type,
      isActive: it.isActive,
      hasRouting: route.length > 0,
      ops: route.length,
      workCenters: [...new Set(route.map((o) => o.workCenter?.code).filter(Boolean))].join(", "),
      setupMinutes: std.setupMinutes,
      runMinutesPerUnit: std.runMinutesPerUnit,
      batchQty,
      minutesPerUnit: std.minutesPerUnit,
      costPerUnit: std.costPerUnit,
      unpricedSteps: std.unpricedSteps,
      outsourcedSteps: route.filter((o) => o.isOutsourced).length,
      inspectionSteps: route.filter((o) => o.inspectionRequired).length,
      bomRoutes: new Set(it.routingOperations.filter((o) => o.bomId !== null).map((o) => o.bomId)).size,
      updatedAt: iso(updated),
    };
  });
}

const routeOpSchema = z.object({
  id: idRef,
  sequence: intIn(1, 9999),
  operationName: text(120),
  workCenterId: idRef,
  processId: idRef,
  setupMinutes: decimalIn(0, 100_000),
  runMinutesPerUnit: decimalIn(0, 100_000),
  queueMinutes: decimalIn(0, 100_000),
  moveMinutes: decimalIn(0, 100_000),
  isOutsourced: flag,
  vendorId: idRef,
  outsourceRate: decimalIn(0, 10_000_000),
  inspectionRequired: flag,
  instructions: text(2000),
});

/** Steps one route may hold (the editor and the copy share the limit). */
const MAX_ROUTE_STEPS = 100;

const routingSchema = z.object({
  bomId: idRef,
  operations: z.array(routeOpSchema).max(MAX_ROUTE_STEPS, `can have at most ${MAX_ROUTE_STEPS} steps`),
});

type RouteOpInput = z.infer<typeof routeOpSchema>;

type NormalizedOp = {
  id: number | null;
  sequence: number;
  operationName: string;
  workCenterId: number | null;
  processId: number | null;
  setupMinutes: number;
  runMinutesPerUnit: number;
  queueMinutes: number;
  moveMinutes: number;
  isOutsourced: boolean;
  vendorId: number | null;
  outsourceRate: number | null;
  inspectionRequired: boolean;
  instructions: string | null;
};

async function loadRoutableItem(db: DbClient, itemId: number, requireRoutable: boolean) {
  const item = await db.item.findUnique({ where: { id: itemId }, select: { id: true, code: true, name: true, type: true, isActive: true } });
  if (!item) throw new HttpError("Item not found", 404);
  if (requireRoutable && !(ROUTABLE_ITEM_TYPES as readonly string[]).includes(item.type)) {
    throw new HttpError(`${item.code} is a ${ITEM_TYPE_LABEL[item.type]?.toLowerCase() ?? item.type} — routings are for finished goods and sub-assemblies`, 422);
  }
  return item;
}

async function assertBomOfItem(db: DbClient, bomId: number | null | undefined, itemId: number, label = "BOM"): Promise<{ id: number; code: string } | null> {
  if (!bomId) return null;
  const bom = await db.bom.findUnique({ where: { id: bomId }, select: { id: true, code: true, finishedItemId: true } });
  if (!bom) throw new HttpError(`${label} not found`, 422);
  if (bom.finishedItemId !== itemId) throw new HttpError(`${label} ${bom.code} is for a different item`, 422);
  return { id: bom.id, code: bom.code };
}

/**
 * Validate route steps against the masters: unique sequences, a name (or a process to name it),
 * active work centers / processes and a supplier for outsourced steps.
 */
async function normaliseRouteOps(db: DbClient, raw: RouteOpInput[]): Promise<NormalizedOp[]> {
  const wcIds = [...new Set(raw.map((o) => o.workCenterId).filter((v): v is number => typeof v === "number"))];
  const processIds = [...new Set(raw.map((o) => o.processId).filter((v): v is number => typeof v === "number"))];
  const vendorIds = [...new Set(raw.filter((o) => o.isOutsourced).map((o) => o.vendorId).filter((v): v is number => typeof v === "number"))];
  const [wcs, processes, vendors] = await Promise.all([
    wcIds.length ? db.workCenter.findMany({ where: { id: { in: wcIds } }, select: { id: true, code: true, isActive: true } }) : [],
    processIds.length ? db.process.findMany({ where: { id: { in: processIds } }, select: { id: true, code: true, name: true, isActive: true } }) : [],
    vendorIds.length ? db.party.findMany({ where: { id: { in: vendorIds } }, select: { id: true, name: true, type: true, isActive: true } }) : [],
  ]);
  const seen = new Map<number, number>();
  const out: NormalizedOp[] = [];
  raw.forEach((o, i) => {
    const where = `Operation ${i + 1}`;
    const sequence = o.sequence ?? (i + 1) * 10;
    const dup = seen.get(sequence);
    if (dup !== undefined) throw new HttpError(`Sequence ${sequence} is used by operations ${dup + 1} and ${i + 1} — give each step its own number`, 422);
    seen.set(sequence, i);
    const wc = o.workCenterId ? wcs.find((w) => w.id === o.workCenterId) : null;
    if (o.workCenterId && !wc) throw new HttpError(`${where}: work center not found`, 422);
    if (wc && !wc.isActive) throw new HttpError(`${where}: work center ${wc.code} is inactive — choose an active one`, 422);
    const proc = o.processId ? processes.find((p) => p.id === o.processId) : null;
    if (o.processId && !proc) throw new HttpError(`${where}: process not found`, 422);
    if (proc && !proc.isActive) throw new HttpError(`${where}: process ${proc.code} is inactive`, 422);
    const name = o.operationName || proc?.name || "";
    if (!name) throw new HttpError(`${where}: enter an operation name or choose a process`, 422);
    const outsourced = o.isOutsourced ?? false;
    let vendorId: number | null = null;
    if (outsourced && o.vendorId) {
      const v = vendors.find((p) => p.id === o.vendorId);
      if (!v) throw new HttpError(`${where}: vendor not found`, 422);
      if (v.type === "CUSTOMER") throw new HttpError(`${where}: ${v.name} is a customer — choose a supplier for outsourced work`, 422);
      if (!v.isActive) throw new HttpError(`${where}: vendor ${v.name} is inactive`, 422);
      vendorId = v.id;
    }
    out.push({
      id: o.id ?? null,
      sequence,
      operationName: name,
      workCenterId: wc?.id ?? null,
      processId: proc?.id ?? null,
      setupMinutes: r3(o.setupMinutes ?? 0),
      runMinutesPerUnit: r3(o.runMinutesPerUnit ?? 0),
      queueMinutes: r3(o.queueMinutes ?? 0),
      moveMinutes: r3(o.moveMinutes ?? 0),
      isOutsourced: outsourced,
      vendorId,
      outsourceRate: outsourced && o.outsourceRate !== undefined ? r2(o.outsourceRate) : null,
      inspectionRequired: o.inspectionRequired ?? false,
      instructions: o.instructions || null,
    });
  });
  return out.sort((a, b) => a.sequence - b.sequence);
}

/**
 * Replace a route: steps with an id are updated, new ones created, and dropped ones deleted —
 * or archived (isActive false) when a jobcard operation was made from them, so that link stays.
 */
async function replaceRoute(db: DbClient, itemId: number, bomId: number | null, ops: NormalizedOp[]) {
  const existing = await db.routingOperation.findMany({
    where: { itemId, bomId, isActive: true },
    select: { id: true, _count: { select: { jobcardOperations: true } } },
  });
  const existingIds = new Set(existing.map((e) => e.id));
  const listed = new Set<number>();
  for (const op of ops) {
    if (op.id === null) continue;
    // The same step twice would update one row twice and silently drop the first version.
    if (listed.has(op.id)) throw new HttpError(`Operation #${op.id} is listed twice — each saved step can appear only once`, 422);
    listed.add(op.id);
    if (!existingIds.has(op.id)) throw new HttpError(`Operation #${op.id} is not part of this routing — reload the page`, 409);
  }
  const keep = new Set(ops.map((o) => o.id).filter((v): v is number => v !== null));
  let deleted = 0;
  let archived = 0;
  for (const e of existing) {
    if (keep.has(e.id)) continue;
    if (e._count.jobcardOperations > 0) {
      await db.routingOperation.update({ where: { id: e.id }, data: { isActive: false } });
      archived += 1;
    } else {
      await db.routingOperation.delete({ where: { id: e.id } });
      deleted += 1;
    }
  }
  let created = 0;
  let updated = 0;
  for (const op of ops) {
    const data = {
      sequence: op.sequence,
      operationName: op.operationName,
      workCenterId: op.workCenterId,
      processId: op.processId,
      setupMinutes: op.setupMinutes,
      runMinutesPerUnit: op.runMinutesPerUnit,
      queueMinutes: op.queueMinutes,
      moveMinutes: op.moveMinutes,
      isOutsourced: op.isOutsourced,
      vendorId: op.vendorId,
      outsourceRate: op.outsourceRate,
      inspectionRequired: op.inspectionRequired,
      instructions: op.instructions,
    };
    if (op.id !== null) {
      await db.routingOperation.update({ where: { id: op.id }, data });
      updated += 1;
    } else {
      await db.routingOperation.create({ data: { itemId, bomId, ...data } });
      created += 1;
    }
  }
  return { created, updated, deleted, archived };
}

/** PUT /routings/:itemId — replace the item's default route (or a BOM-specific route with bomId). */
export async function saveRouting(itemId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseInput(routingSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    await loadRoutableItem(tx, itemId, input.operations.length > 0);
    const bom = await assertBomOfItem(tx, input.bomId, itemId);
    const ops = await normaliseRouteOps(tx, input.operations);
    const counts = await replaceRoute(tx, itemId, bom?.id ?? null, ops);
    await audit(user.email, ops.length ? "SAVE" : "CLEAR", "Routing", itemId, tx);
    return { itemId, bomId: bom?.id ?? null, operations: ops.length, ...counts };
  });
  return ok(result);
}

const copySchema = z.object({
  mode: z.enum(["replace", "append"]).optional(),
  sourceBomId: idRef,
  targetBomId: idRef,
});

/**
 * POST /routings/:itemId/copy-from/:otherItemId — copy another item's route (or another BOM
 * route of the same item). Inactive work centers, processes and vendors are left blank and
 * reported, so the copy never carries a master that cannot be used.
 */
export async function copyRouting(itemId: number, otherItemId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseInput(copySchema, body);
  const mode = input.mode ?? "replace";
  const result = await prisma.$transaction(async (tx) => {
    const target = await loadRoutableItem(tx, itemId, true);
    const source = await tx.item.findUnique({ where: { id: otherItemId }, select: { id: true, code: true } });
    if (!source) throw new HttpError("Source item not found", 404);
    const targetBom = await assertBomOfItem(tx, input.targetBomId, itemId, "Target BOM");
    const sourceBom = await assertBomOfItem(tx, input.sourceBomId, otherItemId, "Source BOM");
    if (source.id === target.id && (sourceBom?.id ?? null) === (targetBom?.id ?? null)) {
      throw new HttpError("Choose a different item (or a different BOM route) to copy from", 422);
    }
    const srcOps = await tx.routingOperation.findMany({
      where: { itemId: source.id, bomId: sourceBom?.id ?? null, isActive: true },
      include: { workCenter: { select: { code: true, isActive: true } }, process: { select: { code: true, isActive: true } }, vendor: { select: { name: true, isActive: true, type: true } } },
      orderBy: [{ sequence: "asc" }, { id: "asc" }],
    });
    if (!srcOps.length) throw new HttpError(`${source.code}${sourceBom ? ` (${sourceBom.code})` : ""} has no routing to copy`, 422);
    const warnings: string[] = [];
    const existing = mode === "append"
      ? await tx.routingOperation.findMany({ where: { itemId, bomId: targetBom?.id ?? null, isActive: true }, orderBy: { sequence: "asc" } })
      : [];
    const maxSeq = existing.reduce((m, e) => Math.max(m, e.sequence), 0);
    const base = Math.ceil((maxSeq + 1) / 10) * 10;
    const copied: NormalizedOp[] = srcOps.map((o, i) => {
      const wcOk = o.workCenter?.isActive ?? false;
      const procOk = o.process?.isActive ?? false;
      const vendorOk = Boolean(o.vendor?.isActive && o.vendor.type !== "CUSTOMER");
      if (o.workCenterId && !wcOk) warnings.push(`Step ${o.sequence} ${o.operationName}: work center ${o.workCenter?.code} is inactive — left blank`);
      if (o.processId && !procOk) warnings.push(`Step ${o.sequence} ${o.operationName}: process ${o.process?.code} is inactive — left blank`);
      if (o.isOutsourced && o.vendorId && !vendorOk) warnings.push(`Step ${o.sequence} ${o.operationName}: vendor ${o.vendor?.name} is inactive — left blank`);
      return {
        id: null,
        sequence: mode === "append" ? base + i * 10 : o.sequence,
        operationName: o.operationName,
        workCenterId: wcOk ? o.workCenterId : null,
        processId: procOk ? o.processId : null,
        setupMinutes: num(o.setupMinutes),
        runMinutesPerUnit: num(o.runMinutesPerUnit),
        queueMinutes: num(o.queueMinutes),
        moveMinutes: num(o.moveMinutes),
        isOutsourced: o.isOutsourced,
        vendorId: o.isOutsourced && vendorOk ? o.vendorId : null,
        outsourceRate: o.isOutsourced ? numOrNull(o.outsourceRate) : null,
        inspectionRequired: o.inspectionRequired,
        instructions: o.instructions,
      };
    });
    if (copied.some((o) => o.sequence > 9999)) throw new HttpError("The combined routing would need sequence numbers above 9999 — renumber the steps first", 422);
    if (existing.length + copied.length > MAX_ROUTE_STEPS) {
      throw new HttpError(`The combined routing would have ${existing.length + copied.length} steps — a routing can have at most ${MAX_ROUTE_STEPS}`, 422);
    }
    const keepExisting: NormalizedOp[] = existing.map((e) => ({
      id: e.id, sequence: e.sequence, operationName: e.operationName, workCenterId: e.workCenterId, processId: e.processId,
      setupMinutes: num(e.setupMinutes), runMinutesPerUnit: num(e.runMinutesPerUnit), queueMinutes: num(e.queueMinutes),
      moveMinutes: num(e.moveMinutes), isOutsourced: e.isOutsourced, vendorId: e.vendorId, outsourceRate: numOrNull(e.outsourceRate),
      inspectionRequired: e.inspectionRequired, instructions: e.instructions,
    }));
    const counts = await replaceRoute(tx, itemId, targetBom?.id ?? null, [...keepExisting, ...copied]);
    await audit(user.email, "COPY", "Routing", itemId, tx);
    return { itemId, bomId: targetBom?.id ?? null, source: source.code, mode, copied: copied.length, warnings, ...counts };
  });
  return ok(result);
}

/* ═══════════════════════════════ apply to a jobcard ═══════════════════════════════ */

export type ApplyRoutingInput = { sourceItemId?: number | null; bomId?: number | null; mode?: "replace" | "append"; schedule?: boolean };

export type PlannedJobcardOp = {
  routingOperationId: number;
  sequence: number;
  processName: string;
  processId: number | null;
  stage: string | null;
  requiresApproval: boolean;
  departmentId: number | null;
  departmentName: string | null;
  workCenterId: number | null;
  workCenterCode: string | null;
  workCenterName: string | null;
  machineName: string | null;
  instructions: string | null;
  estimatedHours: number;
  setupMinutes: number;
  runMinutesPerUnit: number;
  isOutsourced: boolean;
  vendorName: string | null;
  inspectionRequired: boolean;
  plannedStart: string | null;
  plannedEnd: string | null;
};

export type ApplyBlocker = { message: string; status: number };

export type ApplyRoutingPlan = {
  jobcard: {
    id: number; number: string; status: string; itemId: number | null; itemCode: string | null; itemName: string | null;
    itemDescription: string; qtyOrdered: number; qtyProduced: number; startDate: string | null; endDate: string | null;
    projectEngineerId: number | null;
  };
  source: { itemId: number; code: string; name: string; bomId: number | null; bomCode: string | null; routeKind: "BOM" | "DEFAULT"; bomDetected: boolean } | null;
  bomOptions: { id: number; code: string; name: string; hasRoute: boolean }[];
  mode: "replace" | "append";
  schedule: boolean;
  existing: {
    total: number;
    removable: number;
    tasksRemoved: number;
    alreadyApplied: number;
    started: { sequence: number; processName: string; reason: string }[];
  };
  operations: PlannedJobcardOp[];
  totalHours: number;
  plannedStart: string | null;
  plannedFinish: string | null;
  dueDate: string | null;
  lateDays: number;
  warnings: string[];
  blockers: ApplyBlocker[];
  canApply: boolean;
};

const applySchema = z.object({
  sourceItemId: idRef,
  bomId: idRef,
  mode: z.enum(["replace", "append"]).optional(),
  schedule: flag,
});

export function parseApplyInput(body: Record<string, unknown>): ApplyRoutingInput {
  const input = parseInput(applySchema, body);
  return { sourceItemId: input.sourceItemId, bomId: input.bomId, mode: input.mode, schedule: input.schedule };
}

const JOBCARD_PLAN_INCLUDE = {
  item: { select: { id: true, code: true, name: true } },
  operations: {
    orderBy: [{ sequence: "asc" }, { id: "asc" }],
    include: {
      assignees: { select: { status: true } },
      _count: { select: { machineLogs: true } },
    },
  },
  batches: { where: { bomId: { not: null } }, select: { bomId: true }, orderBy: { id: "desc" }, take: 1 },
  notes: { where: { kind: "BOM" }, select: { body: true }, orderBy: { id: "desc" }, take: 1 },
} satisfies Prisma.JobcardInclude;

type JobcardForPlan = Prisma.JobcardGetPayload<{ include: typeof JOBCARD_PLAN_INCLUDE }>;

async function loadJobcardForPlan(db: DbClient, jobcardId: number): Promise<JobcardForPlan> {
  const jc = await db.jobcard.findUnique({ where: { id: jobcardId }, include: JOBCARD_PLAN_INCLUDE });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  return jc;
}

/** Why an existing operation counts as started (null when it is still untouched). */
function startedReason(op: JobcardForPlan["operations"][number]): string | null {
  if (op.status !== "NOT_STARTED") return op.status.replace(/_/g, " ").toLowerCase();
  if (op.startedAt) return "start recorded";
  if (num(op.actualHours) > 0) return "actual hours booked";
  if (op.assignees.some((a) => a.status !== "NOT_STARTED" && a.status !== "CANCELLED")) return "operator task under way";
  if (op._count.machineLogs > 0) return "production logged";
  return null;
}

function composeInstructions(op: { instructions: string | null; inspectionRequired: boolean; isOutsourced: boolean; vendor: { name: string } | null }): string | null {
  const parts = [
    op.instructions?.trim() || "",
    op.isOutsourced ? `Outsourced${op.vendor ? ` to ${op.vendor.name}` : ""}.` : "",
    op.inspectionRequired ? "Inspection required before the next operation." : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" ").slice(0, 2000) : null;
}

/**
 * Work out what applying a routing to a jobcard would do, without writing anything:
 * the operations to create (estimated hours for the ordered quantity, department from the
 * work center, planned dates), what is replaced, and anything that blocks it.
 */
export async function planApplyRouting(db: DbClient, jobcardId: number, input: ApplyRoutingInput): Promise<ApplyRoutingPlan> {
  const jc = await loadJobcardForPlan(db, jobcardId);
  const mode = input.mode ?? "replace";
  const schedule = input.schedule ?? true;
  const blockers: ApplyBlocker[] = [];
  const warnings: string[] = [];
  const qtyOrdered = num(jc.qtyOrdered);

  if (jc.status === "COMPLETED" || jc.status === "CANCELLED") {
    blockers.push({ message: `Jobcard ${jc.number} is ${jc.status.toLowerCase()} — revert it before changing its operations`, status: 409 });
  }
  const started = jc.operations
    .map((op) => ({ op, reason: startedReason(op) }))
    .filter((x): x is { op: JobcardForPlan["operations"][number]; reason: string } => x.reason !== null)
    .map(({ op, reason }) => ({ sequence: op.sequence, processName: op.processName, reason }));
  if (started.length) {
    blockers.push({
      message: `Work is already recorded on this jobcard (${started.map((s) => `${s.sequence} ${s.processName}: ${s.reason}`).join("; ")}) — a routing can only be applied before any operation starts`,
      status: 409,
    });
  }

  // Source route: an explicit item, else the jobcard's own item.
  const sourceItemId = input.sourceItemId ?? jc.itemId ?? null;
  const sourceItem = sourceItemId
    ? await db.item.findUnique({ where: { id: sourceItemId }, select: { id: true, code: true, name: true } })
    : null;
  if (input.sourceItemId && !sourceItem) throw new HttpError("Source item not found", 404);
  if (!sourceItem) blockers.push({ message: "This jobcard has no item — choose the item whose routing should be applied", status: 422 });
  if (sourceItem && jc.itemId && sourceItem.id !== jc.itemId) warnings.push(`Using the routing of ${sourceItem.code}, not the jobcard's own item ${jc.item?.code ?? ""}`.trim());

  const boms = sourceItem
    ? await db.bom.findMany({ where: { finishedItemId: sourceItem.id }, select: { id: true, code: true, name: true, isActive: true }, orderBy: { code: "asc" } })
    : [];
  const bomRoutes = boms.length
    ? await db.routingOperation.groupBy({ by: ["bomId"], where: { itemId: sourceItem!.id, bomId: { in: boms.map((b) => b.id) }, isActive: true }, _count: { _all: true } })
    : [];
  const hasRoute = (bomId: number) => bomRoutes.some((r) => r.bomId === bomId && r._count._all > 0);
  let bomId: number | null = null;
  let bomDetected = false;
  if (input.bomId) {
    const bom = boms.find((b) => b.id === input.bomId);
    if (!bom) throw new HttpError("That BOM does not belong to the source item", 422);
    if (hasRoute(bom.id)) bomId = bom.id;
    else warnings.push(`BOM ${bom.code} has no route of its own — the item's default route is used`);
  } else if (input.bomId === undefined && sourceItem) {
    // The BOM this job is built from: its latest production batch, else the "Planned from BOM" note.
    const batchBom = jc.batches[0]?.bomId ?? null;
    const noteCode = jc.notes[0]?.body.match(/^Planned from BOM (\S+)/)?.[1] ?? null;
    const detected = boms.find((b) => b.id === batchBom) ?? (noteCode ? boms.find((b) => b.code === noteCode) : undefined);
    if (detected && hasRoute(detected.id)) {
      bomId = detected.id;
      bomDetected = true;
    }
  }

  const routeOps = sourceItem
    ? await db.routingOperation.findMany({
        where: { itemId: sourceItem.id, bomId, isActive: true },
        include: {
          workCenter: { include: { department: { select: { id: true, name: true, isActive: true } }, machines: { where: { status: "ACTIVE" }, select: { name: true } } } },
          process: { select: { id: true, code: true, stage: true, requiresApproval: true, departmentId: true, isActive: true, department: { select: { name: true, isActive: true } } } },
          vendor: { select: { name: true } },
        },
        orderBy: [{ sequence: "asc" }, { id: "asc" }],
      })
    : [];
  if (sourceItem && !routeOps.length) {
    blockers.push({ message: `${sourceItem.code} has no routing yet — define its operations under Routings first`, status: 422 });
  }

  // Existing operations: replace removes them all (none may have started); append skips route steps already applied.
  const appliedIds = new Set(jc.operations.map((o) => o.routingOperationId).filter((v): v is number => v !== null));
  const toApply = mode === "append" ? routeOps.filter((op) => !appliedIds.has(op.id)) : routeOps;
  const alreadyApplied = mode === "append" ? routeOps.length - toApply.length : 0;
  if (mode === "append" && routeOps.length && !toApply.length) {
    blockers.push({ message: "Every step of this routing is already on the jobcard — nothing to add", status: 409 });
  }
  const removable = mode === "replace" ? jc.operations.length : 0;
  const tasksRemoved = mode === "replace" ? jc.operations.reduce((s, o) => s + o.assignees.length, 0) : 0;
  if (removable) warnings.push(`${removable} existing operation(s) will be replaced${tasksRemoved ? `, together with ${tasksRemoved} unstarted operator task assignment(s)` : ""}`);

  for (const op of toApply) {
    if (op.workCenter && !op.workCenter.isActive) {
      blockers.push({ message: `Step ${op.sequence} ${op.operationName} runs on inactive work center ${op.workCenter.code} — update the routing first`, status: 422 });
    }
    const dept = op.workCenter?.department ?? (op.process?.department ? { id: op.process.departmentId!, name: op.process.department.name, isActive: op.process.department.isActive } : null);
    if (dept && !dept.isActive) {
      blockers.push({ message: `Step ${op.sequence} ${op.operationName} belongs to inactive department ${dept.name}`, status: 422 });
    }
    if (!op.workCenterId) warnings.push(`Step ${op.sequence} ${op.operationName} has no work center, so it will not show on the capacity plan`);
    if (num(op.setupMinutes) === 0 && num(op.runMinutesPerUnit) === 0) warnings.push(`Step ${op.sequence} ${op.operationName} has no setup or run time — 0 h estimated`);
  }

  // Sequences: replace keeps the routing's numbers; append continues after the last step in tens.
  const maxSeq = mode === "append" ? jc.operations.reduce((m, o) => Math.max(m, o.sequence), 0) : 0;
  const base = Math.ceil((maxSeq + 1) / 10) * 10;
  const planned: PlannedJobcardOp[] = toApply.map((op, i) => {
    const wc = op.workCenter;
    const departmentId = wc?.departmentId ?? op.process?.departmentId ?? null;
    const departmentName = wc?.department?.name ?? op.process?.department?.name ?? null;
    return {
      routingOperationId: op.id,
      sequence: mode === "append" ? base + i * 10 : op.sequence,
      processName: op.operationName,
      processId: op.processId,
      stage: op.process?.stage ?? null,
      requiresApproval: Boolean(op.process?.requiresApproval) || op.inspectionRequired,
      departmentId,
      departmentName,
      workCenterId: op.workCenterId,
      workCenterCode: wc?.code ?? null,
      workCenterName: wc?.name ?? null,
      machineName: wc && wc.machines.length === 1 ? wc.machines[0].name : null,
      instructions: composeInstructions(op),
      estimatedHours: operationEstimatedHours(op.setupMinutes, op.runMinutesPerUnit, qtyOrdered),
      setupMinutes: num(op.setupMinutes),
      runMinutesPerUnit: num(op.runMinutesPerUnit),
      isOutsourced: op.isOutsourced,
      vendorName: op.vendor?.name ?? null,
      inspectionRequired: op.inspectionRequired,
      plannedStart: null,
      plannedEnd: null,
    };
  });

  // Planned dates: forward from the jobcard start (never before today), step after step.
  const today = businessDay();
  let plannedStart: string | null = null;
  let plannedFinish: string | null = null;
  if (schedule && planned.length) {
    let from = jc.startDate ? istDay(jc.startDate) : today;
    if (from.getTime() < today.getTime()) from = today;
    if (mode === "append") {
      const lastEnd = jc.operations.reduce<Date | null>((m, o) => (o.plannedEnd && (!m || o.plannedEnd > m) ? o.plannedEnd : m), null);
      if (lastEnd && istDay(lastEnd).getTime() > from.getTime()) from = istDay(lastEnd);
    }
    const calendars = await loadCalendars(db, from);
    const steps = toApply.map((op, i) => ({
      hours: planned[i].estimatedHours,
      hoursPerDay: stationHoursPerDay(op.workCenter ? { capacityHoursPerDay: num(op.workCenter.capacityHoursPerDay), efficiencyPct: num(op.workCenter.efficiencyPct), parallelStations: op.workCenter.parallelStations } : null),
      queueMinutes: num(op.queueMinutes),
      moveMinutes: num(op.moveMinutes),
      calendar: calendars.forWorkCenter(op.workCenterId),
    }));
    const placed = forwardSchedule(from, steps);
    placed.forEach((p, i) => {
      planned[i].plannedStart = dayKey(p.start);
      planned[i].plannedEnd = dayKey(p.end);
    });
    plannedStart = planned[0].plannedStart;
    plannedFinish = planned[planned.length - 1].plannedEnd;
  }
  const late = plannedFinish && jc.endDate ? lateDays(new Date(`${plannedFinish}T00:00:00.000Z`), jc.endDate) : 0;
  if (late > 0) warnings.push(`Planned finish ${plannedFinish} is ${late} day(s) after the jobcard end date ${dayIso(jc.endDate)}`);

  return {
    jobcard: {
      id: jc.id, number: jc.number, status: jc.status, itemId: jc.itemId, itemCode: jc.item?.code ?? null, itemName: jc.item?.name ?? null,
      itemDescription: jc.itemDescription, qtyOrdered, qtyProduced: num(jc.qtyProduced), startDate: dayIso(jc.startDate), endDate: dayIso(jc.endDate),
      projectEngineerId: jc.projectEngineerId,
    },
    source: sourceItem
      ? { itemId: sourceItem.id, code: sourceItem.code, name: sourceItem.name, bomId, bomCode: boms.find((b) => b.id === bomId)?.code ?? null, routeKind: bomId ? "BOM" : "DEFAULT", bomDetected }
      : null,
    bomOptions: boms.map((b) => ({ id: b.id, code: b.code, name: b.name, hasRoute: hasRoute(b.id) })),
    mode,
    schedule,
    existing: { total: jc.operations.length, removable, tasksRemoved, alreadyApplied, started },
    operations: planned,
    totalHours: r3(planned.reduce((s, p) => s + p.estimatedHours, 0)),
    plannedStart,
    plannedFinish,
    dueDate: dayIso(jc.endDate),
    lateDays: late,
    warnings,
    blockers,
    canApply: blockers.length === 0 && planned.length > 0,
  };
}

/** Read access to the jobcard (the same row scope as the jobcard pages). */
async function assertJobcardReadable(db: DbClient, user: SessionUser, jobcardId: number) {
  const jc = await db.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, assignedOperatorId: true, projectEngineerId: true } });
  if (!jc) throw new HttpError("Jobcard not found", 404);
  const denied = await jobcardAccessError(user, jc, db);
  if (denied) throw denied;
  return jc;
}

/** Write access: jobcards:write, the read scope, and only the owning Project Engineer. */
async function assertJobcardWritable(db: DbClient, user: SessionUser, jobcardId: number) {
  if (!can(user.role, "jobcards", "write")) throw new HttpError("Your role cannot change jobcard operations", 403);
  const jc = await assertJobcardReadable(db, user, jobcardId);
  const denied = jobcardWriteAccessError(user, jc);
  if (denied) throw denied;
  return jc;
}

/** GET /jobcards/:id/apply-routing — preview (dry run) for the apply dialog and page. */
export async function previewApplyRouting(jobcardId: number, input: ApplyRoutingInput, user: SessionUser, db: DbClient = prisma): Promise<ApplyRoutingPlan> {
  if (!can(user.role, "jobcards", "read")) throw new HttpError("Your role cannot read jobcards", 403);
  await assertJobcardReadable(db, user, jobcardId);
  return planApplyRouting(db, jobcardId, input);
}

export type ApplyRoutingResult = {
  jobcardId: number;
  number: string;
  mode: "replace" | "append";
  source: NonNullable<ApplyRoutingPlan["source"]>;
  created: number;
  removed: number;
  tasksRemoved: number;
  skipped: number;
  totalHours: number;
  plannedStart: string | null;
  plannedFinish: string | null;
  lateDays: number;
  warnings: string[];
};

/**
 * Apply a routing inside an open transaction (permission checks are the caller's job):
 * refuses with the plan's first blocker, re-checks that nothing started, replaces or appends
 * the operations, and records a ROUTING note plus an APPLY_ROUTING audit row.
 */
export async function applyRoutingTx(
  tx: DbClient,
  jobcardId: number,
  input: ApplyRoutingInput,
  actor: { id: number | null; email: string },
): Promise<ApplyRoutingResult> {
  const plan = await planApplyRouting(tx, jobcardId, input);
  const blocker = plan.blockers[0];
  if (blocker) throw new HttpError(blocker.message, blocker.status);
  if (!plan.operations.length || !plan.source) throw new HttpError("The routing has no operations to apply", 422);
  let removed = 0;
  if (plan.mode === "replace" && plan.existing.removable) {
    // Re-check inside the transaction: nothing may have started since the plan was read.
    const startedNow = await tx.jobcardOperation.count({
      where: {
        jobcardId,
        OR: [
          { status: { not: "NOT_STARTED" } },
          { startedAt: { not: null } },
          { actualHours: { gt: 0 } },
          { assignees: { some: { status: { notIn: ["NOT_STARTED", "CANCELLED"] } } } },
          { machineLogs: { some: {} } },
        ],
      },
    });
    if (startedNow) throw new HttpError("An operation started while the routing was being applied — reload and try again", 409);
    removed = (await tx.jobcardOperation.deleteMany({ where: { jobcardId } })).count;
  }
  for (const op of plan.operations) {
    await tx.jobcardOperation.create({
      data: {
        jobcardId,
        sequence: op.sequence,
        processName: op.processName,
        processId: op.processId,
        stage: op.stage,
        requiresApproval: op.requiresApproval,
        departmentId: op.departmentId,
        machineName: op.machineName,
        instructions: op.instructions,
        estimatedHours: op.estimatedHours,
        workCenterId: op.workCenterId,
        routingOperationId: op.routingOperationId,
        plannedStart: op.plannedStart ? new Date(`${op.plannedStart}T00:00:00.000Z`) : null,
        plannedEnd: op.plannedEnd ? new Date(`${op.plannedEnd}T00:00:00.000Z`) : null,
        status: "NOT_STARTED",
      },
    });
  }
  const src = plan.source;
  const routeLabel = src.routeKind === "BOM" ? `the ${src.bomCode} route of ${src.code}` : `the routing of ${src.code}`;
  await tx.jobcardNote.create({
    data: {
      jobcardId,
      kind: "ROUTING",
      authorId: actor.id,
      body: `Operations ${plan.mode === "append" ? "added from" : "set from"} ${routeLabel}: ${plan.operations.length} step(s), ${plan.totalHours} h estimated for ${plan.jobcard.qtyOrdered} unit(s)`
        + (removed ? `; replaced ${removed} unstarted operation(s)` : "")
        + (plan.plannedFinish ? `; planned ${plan.plannedStart} to ${plan.plannedFinish}` : ""),
    },
  });
  await audit(actor.email, "APPLY_ROUTING", "Jobcard", jobcardId, tx);
  return {
    jobcardId,
    number: plan.jobcard.number,
    mode: plan.mode,
    source: src,
    created: plan.operations.length,
    removed,
    tasksRemoved: plan.existing.tasksRemoved,
    skipped: plan.existing.alreadyApplied,
    totalHours: plan.totalHours,
    plannedStart: plan.plannedStart,
    plannedFinish: plan.plannedFinish,
    lateDays: plan.lateDays,
    warnings: plan.warnings,
  };
}

/**
 * POST /jobcards/:id/apply-routing — create the jobcard's operations from the routing.
 * Needs jobcards:write and the jobcard write scope; 409 when any operation has started
 * (or the jobcard is closed); everything in one transaction.
 */
export async function applyRouting(jobcardId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseApplyInput(body);
  const result = await prisma.$transaction(async (tx) => {
    await assertJobcardWritable(tx, user, jobcardId);
    return applyRoutingTx(tx, jobcardId, input, { id: user.id, email: user.email });
  });
  return ok(result);
}

/**
 * POST /jobcards/:id/plan-operations — (re)compute plannedStart / plannedEnd of the open
 * operations from today (or the jobcard start), using their remaining hours. Finished steps keep theirs.
 */
export async function planJobcardOperations(jobcardId: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    await assertJobcardWritable(tx, user, jobcardId);
    const jc = await tx.jobcard.findUnique({
      where: { id: jobcardId },
      select: {
        id: true, number: true, status: true, startDate: true, endDate: true,
        operations: {
          where: { status: { in: [...OPEN_OPERATION] } },
          orderBy: [{ sequence: "asc" }, { id: "asc" }],
          select: {
            id: true, sequence: true, processName: true, estimatedHours: true, actualHours: true, workCenterId: true,
            workCenter: { select: { capacityHoursPerDay: true, efficiencyPct: true, parallelStations: true } },
            routingOperation: { select: { queueMinutes: true, moveMinutes: true } },
          },
        },
      },
    });
    if (!jc) throw new HttpError("Jobcard not found", 404);
    if (jc.status === "COMPLETED" || jc.status === "CANCELLED") throw new HttpError(`Jobcard ${jc.number} is ${jc.status.toLowerCase()}`, 409);
    if (!jc.operations.length) throw new HttpError("This jobcard has no open operations to plan", 422);
    const today = businessDay();
    let from = jc.startDate ? istDay(jc.startDate) : today;
    if (from.getTime() < today.getTime()) from = today;
    const calendars = await loadCalendars(tx, from);
    const placed = forwardSchedule(from, jc.operations.map((op) => ({
      hours: remainingHours(op.estimatedHours, op.actualHours),
      hoursPerDay: stationHoursPerDay(op.workCenter ? { capacityHoursPerDay: num(op.workCenter.capacityHoursPerDay), efficiencyPct: num(op.workCenter.efficiencyPct), parallelStations: op.workCenter.parallelStations } : null),
      queueMinutes: num(op.routingOperation?.queueMinutes),
      moveMinutes: num(op.routingOperation?.moveMinutes),
      calendar: calendars.forWorkCenter(op.workCenterId),
    })));
    for (let i = 0; i < jc.operations.length; i += 1) {
      await tx.jobcardOperation.update({ where: { id: jc.operations[i].id }, data: { plannedStart: placed[i].start, plannedEnd: placed[i].end } });
    }
    await audit(user.email, "PLAN_OPERATIONS", "Jobcard", jobcardId, tx);
    const finish = placed[placed.length - 1].end;
    return {
      jobcardId,
      planned: placed.length,
      plannedStart: dayKey(placed[0].start),
      plannedFinish: dayKey(finish),
      lateDays: lateDays(finish, jc.endDate),
      operations: jc.operations.map((op, i) => ({ id: op.id, sequence: op.sequence, processName: op.processName, plannedStart: dayKey(placed[i].start), plannedEnd: dayKey(placed[i].end) })),
    };
  });
  return ok(result);
}

/* ═══════════════════════════════ capacity ═══════════════════════════════ */

export type CapacityQuery = {
  from?: string | null;
  weeks?: number | null;
  departmentId?: number | null;
  includeOnHold?: boolean;
  /** Drill-down: a work center id, or "none" for operations without a work center. */
  workCenter?: number | "none" | null;
  /** Drill-down bucket: a week key (Monday, YYYY-MM-DD), PAST_DUE, UNSCHEDULED, BEFORE or LATER. */
  bucket?: string | null;
};

export type CapacityDrillRow = {
  jobcardId: number;
  number: string;
  status: string;
  priority: string;
  item: string;
  party: string | null;
  startDate: string | null;
  endDate: string | null;
  operationId: number;
  sequence: number;
  processName: string;
  operationStatus: string;
  hours: number;
  remainingHours: number;
  windowSource: WindowSource;
  windowLabel: string;
  plannedStart: string | null;
  plannedEnd: string | null;
  projectEngineerId: number | null;
};

export type CapacityDrill = {
  workCenter: { id: number; code: string; name: string } | null;
  bucket: string;
  bucketLabel: string;
  rows: CapacityDrillRow[];
  totalHours: number;
  hidden: { jobcards: number; hours: number };
};

export type CapacityResult = {
  plan: CapacityPlan;
  query: { from: string; weeks: number; departmentId: number | null; includeOnHold: boolean };
  departments: { id: number; name: string }[];
  onHold: { jobcards: number; hours: number; included: boolean };
  opsWithoutEstimate: number;
  plantCalendar: { source: "SHIFTS" | "DEFAULT"; label: string };
  holidays: { date: string; name: string }[];
  drill: CapacityDrill | null;
};

const MAX_WEEKS = 12;

export function bucketLabel(bucket: string, plan: CapacityPlan): string {
  if (bucket === BUCKET_PAST_DUE) return "Past due (window ended before today)";
  if (bucket === BUCKET_UNSCHEDULED) return "Unscheduled (no dates on the jobcard)";
  if (bucket === BUCKET_BEFORE) return `Before ${plan.from} (due from today until the plan start)`;
  if (bucket === BUCKET_LATER) return `After ${plan.horizonEnd}`;
  return plan.weeks.find((w) => w.key === bucket)?.label ?? bucket;
}

/**
 * Load vs capacity for the next weeks. Aggregates are plant-wide planning data; the drill-down
 * lists only the jobcards the caller may open (other jobcards are summed into one line).
 *
 * `from` (a day after today) only moves the first planning week: load is still spread from
 * today, so work due between today and `from` is reported in the BEFORE bucket — it is not
 * past due, and it is not squeezed into the first week.
 */
export async function loadCapacity(user: SessionUser, query: CapacityQuery = {}, db: DbClient = prisma): Promise<CapacityResult> {
  const today = businessDay();
  let from = today;
  if (query.from && /^\d{4}-\d{2}-\d{2}$/.test(query.from)) {
    const d = new Date(`${query.from}T00:00:00.000Z`);
    // Only a real calendar day counts ("2030-02-31" is not rolled over into March).
    if (!Number.isNaN(d.getTime()) && dayKey(d) === query.from && d.getTime() > today.getTime()) from = d;
  }
  const weeks = Math.min(Math.max(Math.floor(query.weeks ?? 6) || 6, 1), MAX_WEEKS);
  const departmentId = query.departmentId ?? null;
  const includeOnHold = query.includeOnHold ?? false;
  const jobcardStatuses = includeOnHold ? [...OPEN_JOBCARD, "ON_HOLD" as const] : [...OPEN_JOBCARD];

  const [centers, departments, calendars, opRows, heldOps] = await Promise.all([
    db.workCenter.findMany({
      where: departmentId ? { departmentId } : {},
      include: { department: { select: { id: true, name: true } } },
      orderBy: { code: "asc" },
    }),
    db.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    // From today, not `from`: load between today and a later plan start is spread over real working days.
    loadCalendars(db, today),
    db.jobcardOperation.findMany({
      where: {
        status: { in: [...OPEN_OPERATION] },
        jobcard: { status: { in: jobcardStatuses } },
        ...(departmentId ? { OR: [{ workCenter: { departmentId } }, { workCenterId: null, departmentId }] } : {}),
      },
      select: {
        id: true, jobcardId: true, sequence: true, processName: true, status: true, workCenterId: true, estimatedHours: true, actualHours: true,
        plannedStart: true, plannedEnd: true,
        jobcard: {
          select: {
            id: true, number: true, status: true, priority: true, startDate: true, endDate: true, itemDescription: true, projectEngineerId: true,
            item: { select: { code: true, name: true } }, party: { select: { name: true } },
          },
        },
      },
      orderBy: [{ jobcardId: "asc" }, { sequence: "asc" }],
    }),
    includeOnHold
      ? Promise.resolve([])
      : db.jobcardOperation.findMany({
          where: {
            status: { in: [...OPEN_OPERATION] },
            jobcard: { status: "ON_HOLD" },
            ...(departmentId ? { OR: [{ workCenter: { departmentId } }, { workCenterId: null, departmentId }] } : {}),
          },
          select: { jobcardId: true, estimatedHours: true, actualHours: true },
        }),
  ]);

  const ops = opRows.map((op) => ({
    row: op,
    remaining: remainingHours(op.estimatedHours, op.actualHours),
    window: resolveLoadWindow(op, op.jobcard),
  }));
  const plan = buildCapacityPlan({
    today,
    from,
    weeks,
    plantCalendar: calendars.plant,
    workCenters: centers.map((c) => ({
      id: c.id, code: c.code, name: c.name, kind: c.kind, departmentId: c.departmentId, departmentName: c.department?.name ?? null,
      isActive: c.isActive, capacityHoursPerDay: num(c.capacityHoursPerDay), efficiencyPct: num(c.efficiencyPct), parallelStations: c.parallelStations,
      calendar: calendars.forWorkCenter(c.id),
    })),
    ops: ops.map((o) => ({ id: o.row.id, jobcardId: o.row.jobcardId, workCenterId: o.row.workCenterId, remainingHours: o.remaining, window: o.window })),
  });

  let drill: CapacityDrill | null = null;
  const bucket = query.bucket ?? null;
  if (query.workCenter !== undefined && query.workCenter !== null && bucket) {
    const wcId = query.workCenter === "none" ? null : query.workCenter;
    const wc = wcId === null ? null : centers.find((c) => c.id === wcId) ?? null;
    if (wcId === null || wc) {
      const allocs = plan.allocations.filter((a) => a.workCenterId === wcId && a.bucket === bucket);
      const byOp = new Map(ops.map((o) => [o.row.id, o]));
      const jobcardIds = [...new Set(allocs.map((a) => a.jobcardId))];
      let visible = new Set(jobcardIds);
      if (isJobcardScopedRole(user.role) && jobcardIds.length) {
        const scope = await jobcardWhereForUser(user, db);
        const rows = await db.jobcard.findMany({ where: { AND: [scope, { id: { in: jobcardIds } }] }, select: { id: true } });
        visible = new Set(rows.map((r) => r.id));
      }
      const rows: CapacityDrillRow[] = [];
      let hiddenHours = 0;
      const hiddenJobcards = new Set<number>();
      for (const a of allocs) {
        const o = byOp.get(a.opId);
        if (!o) continue;
        if (!visible.has(a.jobcardId)) {
          hiddenHours += a.hours;
          hiddenJobcards.add(a.jobcardId);
          continue;
        }
        const j = o.row.jobcard;
        rows.push({
          jobcardId: j.id,
          number: j.number,
          status: j.status,
          priority: j.priority,
          item: j.item ? `${j.item.code} · ${j.item.name}` : j.itemDescription,
          party: j.party?.name ?? null,
          startDate: dayIso(j.startDate),
          endDate: dayIso(j.endDate),
          operationId: o.row.id,
          sequence: o.row.sequence,
          processName: o.row.processName,
          operationStatus: o.row.status,
          hours: r2(a.hours),
          remainingHours: r2(o.remaining),
          windowSource: o.window.source,
          windowLabel: WINDOW_SOURCE_LABEL[o.window.source],
          plannedStart: dayIso(o.row.plannedStart),
          plannedEnd: dayIso(o.row.plannedEnd),
          projectEngineerId: j.projectEngineerId,
        });
      }
      rows.sort((x, y) => y.hours - x.hours || x.number.localeCompare(y.number) || x.sequence - y.sequence);
      drill = {
        workCenter: wc ? { id: wc.id, code: wc.code, name: wc.name } : null,
        bucket,
        bucketLabel: bucketLabel(bucket, plan),
        rows,
        totalHours: r2(rows.reduce((s, r) => s + r.hours, 0) + hiddenHours),
        hidden: { jobcards: hiddenJobcards.size, hours: r2(hiddenHours) },
      };
    }
  }

  return {
    plan,
    query: { from: dayKey(from), weeks, departmentId, includeOnHold },
    departments,
    onHold: {
      jobcards: new Set(heldOps.map((o) => o.jobcardId)).size,
      hours: r2(heldOps.reduce((s, o) => s + remainingHours(o.estimatedHours, o.actualHours), 0)),
      included: includeOnHold,
    },
    opsWithoutEstimate: opRows.filter((o) => num(o.estimatedHours) <= 0).length,
    plantCalendar: { source: calendars.plantSource, label: `${describeMask(calendars.plant.mask)}${calendars.plantSource === "DEFAULT" ? " (default — no shifts defined)" : " (from shifts)"}` },
    holidays: calendars.holidays.filter((h) => h.date >= dayKey(from) && h.date <= plan.horizonEnd),
    drill,
  };
}

/** Parse GET /capacity query parameters. */
export function capacityQueryFrom(sp: URLSearchParams): CapacityQuery {
  const wcRaw = sp.get("workCenterId") ?? sp.get("wc");
  const workCenter = wcRaw === "none" ? "none" : posInt(wcRaw);
  const weeks = Number(sp.get("weeks"));
  return {
    from: sp.get("from"),
    weeks: Number.isFinite(weeks) && weeks > 0 ? weeks : null,
    departmentId: posInt(sp.get("departmentId") ?? sp.get("dept")),
    includeOnHold: sp.get("onHold") === "1" || sp.get("onHold") === "true",
    workCenter,
    bucket: sp.get("bucket") ?? sp.get("week"),
  };
}

/** Today's IST day as YYYY-MM-DD (exported for pages that default date inputs). */
export function todayKey(): string {
  return todayISO();
}
