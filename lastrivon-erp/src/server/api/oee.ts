import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, errorResponse, HttpError, ok, posInt } from "@/lib/api";
import { parseBody } from "@/lib/validation";
import { can } from "@/lib/permissions";
import { notifyUsers } from "@/lib/notify";
import { isJobcardScopedRole, jobcardWhereForUser } from "@/lib/scoping";
import { todayISO } from "@/lib/format";
import {
  DAY_MINUTES, DOWNTIME_CATEGORY_KEYS, MINUTE_MS,
  addDays, buildOeeReport, categoryDefaultPlanned, crossesMidnight, dayCount, dayList, dayToDate, daysMaskLabel,
  downtimeCategoryLabel, fmtDuration, isIsoDay, isValidDaysMask, isWorkingDay, istClockLabel, istMidnight, logFactors,
  longDayLabel, minutesBetween, normalizeHHMM, parseHHMM, parseIstDateTime, plannedProduction, r2, r3, shiftAppliesTo,
  shiftNetMinutes, shiftScopesMeet, shiftSpanMinutes, shiftWindow, shiftWindowsForDays, shiftsOverlap, slotExpected, storedDay,
  expectedShiftSlots, weekdayIndex, type Interval, type OeeReport,
} from "@/lib/oee";

/*
 * Shifts, holidays, machine downtime, production (machine) logs and the OEE report.
 *   Module "oee"      — shifts, holidays and the OEE report (masters and analysis).
 *   Module "downtime" — stoppages and production logs (shop-floor capture; operators write).
 * Row rule: an operator may change or delete only the entries they logged themselves, within 24 hours
 * of logging them, and may not backdate new entries (48 hours for stoppages, today / yesterday for logs).
 * Row scope: operators, project engineers and department heads read, change and delete only the
 * production logs of machineLogWhereForUser; any other log is a 404 to them.
 * Nothing here posts stock or journals.
 */

const DAY_MS = 86_400_000;
/** Clock drift tolerated between a phone and the server before a time counts as "in the future". */
const FUTURE_SLACK_MS = 5 * MINUTE_MS;
const OPERATOR_EDIT_WINDOW_MS = DAY_MS;
const OPERATOR_BACKDATE_MS = 2 * DAY_MS;
const MAX_STOP_MS = 366 * DAY_MS;
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    return errorResponse(err);
  }
}

/* ───────── input helpers ───────── */

const text = (max = 200) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? undefined : String(v).trim()))
  .refine((v) => v === undefined || v.length <= max, `must be at most ${max} characters`);
/** undefined = not sent (keep), null = cleared, number = id. */
const idRef = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "invalid id");
const numberIn = (label: string, min: number, max: number, int = false) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || (typeof v === "string" && v.trim() === "") ? undefined : Number(v)))
  .refine((v) => v === undefined || (Number.isFinite(v) && v >= min && v <= max && (!int || Number.isInteger(v))),
    `${label} must be ${int ? "a whole number" : "a number"} from ${min} to ${max.toLocaleString("en-IN")}`);
const flag = z.union([z.boolean(), z.string(), z.number()]).optional();
const dateTimeRef = z.union([z.string(), z.null()]).optional();
const bool = (v: unknown) => v === true || v === "true" || v === "1" || v === 1 || v === "on" || v === "yes";
const has = (body: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(body, key);

function requireRecordId(raw: string | number): number {
  const id = posInt(raw);
  if (!id) throw new HttpError("Invalid record id", 400);
  return id;
}

async function assertInternalUser(db: DbClient, id: number, label: string): Promise<void> {
  const u = await db.user.findFirst({ where: { id, isActive: true, role: { not: "VENDOR" } }, select: { id: true } });
  if (!u) throw new HttpError(`${label} must be an active internal user`, 422);
}

async function userDepartmentId(user: SessionUser, db: DbClient): Promise<number | null> {
  if (user.departmentId !== undefined) return user.departmentId;
  return (await db.user.findUnique({ where: { id: user.id }, select: { departmentId: true } }))?.departmentId ?? null;
}

/**
 * Jobcards a user reaches on the shop floor: everything for unscoped roles; for operators, project
 * engineers and department heads their row scope (lib/scoping), department heads also any jobcard
 * with an operation in their department. Cancelled jobcards are included, so history stays visible.
 * (Defined here, not in lib/scoping: this module imports scoping, so scoping cannot import it back.)
 */
export async function jobcardReachWhere(user: SessionUser, db: DbClient = prisma): Promise<Prisma.JobcardWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  const scope = await jobcardWhereForUser(user, db);
  const deptId = user.role === "DEPARTMENT_HEAD" ? await userDepartmentId(user, db) : null;
  return { OR: [scope, ...(deptId ? [{ operations: { some: { departmentId: deptId } } }] : [])] };
}

/** Jobcards a user may pick on a stoppage or production log: their reach, never a cancelled one. */
export async function jobcardPickerWhere(user: SessionUser, db: DbClient = prisma): Promise<Prisma.JobcardWhereInput> {
  const base: Prisma.JobcardWhereInput = { status: { not: "CANCELLED" } };
  if (!isJobcardScopedRole(user.role)) return base;
  return { AND: [base, await jobcardReachWhere(user, db)] };
}

/**
 * Row scope on production (machine) logs, shared by the API and the pages. Unscoped roles see every
 * log. Operators, project engineers and department heads see logs without a jobcard, logs they
 * entered or ran as the operator, and logs of the jobcards they reach (jobcardReachWhere).
 */
export async function machineLogWhereForUser(user: SessionUser, db: DbClient = prisma): Promise<Prisma.MachineLogWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  return {
    OR: [
      { jobcardId: null },
      { operatorId: user.id },
      { createdById: user.id },
      { jobcard: { is: await jobcardReachWhere(user, db) } },
    ],
  };
}

async function assertJobcardUsable(db: DbClient, user: SessionUser, jobcardId: number): Promise<void> {
  const jc = await db.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, number: true, status: true } });
  if (!jc) throw new HttpError("Jobcard not found", 422);
  if (jc.status === "CANCELLED") throw new HttpError(`Jobcard ${jc.number} is cancelled`, 422);
  if (isJobcardScopedRole(user.role)) {
    const visible = await db.jobcard.count({ where: { AND: [{ id: jobcardId }, await jobcardPickerWhere(user, db)] } });
    if (!visible) throw new HttpError(`Jobcard ${jc.number} is not assigned to you`, 403);
  }
}

/** Operators may change only their own entries, and only within 24 hours of logging them. */
function assertOperatorMayChange(user: SessionUser, ownerId: number | null, createdAt: Date, what: string): void {
  if (user.role !== "OPERATOR") return;
  if (ownerId !== user.id) throw new HttpError(`Operators can change only the ${what}s they logged themselves`, 403);
  if (Date.now() - createdAt.getTime() > OPERATOR_EDIT_WINDOW_MS) {
    throw new HttpError(`This ${what} was logged more than 24 hours ago, so only a department head or manager can change it now`, 403);
  }
}

/* ───────── machine / work-centre target ───────── */

type Target = {
  machine: { id: number; code: string; name: string; status: string; workCenterId: number | null; departmentHeadId: number | null } | null;
  workCenter: { id: number; code: string; name: string; isActive: boolean; parallelStations: number; departmentHeadId: number | null } | null;
  label: string;
};

/**
 * Resolve the machine and / or work centre an entry is for. A machine's own work centre wins; a
 * different explicit work centre is rejected, unless `trustWorkCenter` keeps a stored historical value.
 */
async function resolveTarget(
  db: DbClient,
  machineId: number | null | undefined,
  workCenterId: number | null | undefined,
  opts: { trustWorkCenter?: boolean } = {},
): Promise<Target> {
  let machine: Target["machine"] = null;
  if (machineId) {
    const m = await db.machine.findUnique({
      where: { id: machineId },
      select: { id: true, code: true, name: true, status: true, workCenterId: true, department: { select: { headUserId: true } } },
    });
    if (!m) throw new HttpError("Machine not found", 422);
    machine = { id: m.id, code: m.code, name: m.name, status: m.status, workCenterId: m.workCenterId, departmentHeadId: m.department?.headUserId ?? null };
  }
  if (!opts.trustWorkCenter && machine?.workCenterId && workCenterId && workCenterId !== machine.workCenterId) {
    throw new HttpError(`${machine.code} belongs to another work centre; leave the work centre blank or pick the machine's own`, 422);
  }
  const wcId = opts.trustWorkCenter ? workCenterId ?? machine?.workCenterId ?? null : machine?.workCenterId ?? workCenterId ?? null;
  let workCenter: Target["workCenter"] = null;
  if (wcId) {
    const w = await db.workCenter.findUnique({
      where: { id: wcId },
      select: { id: true, code: true, name: true, isActive: true, parallelStations: true, department: { select: { headUserId: true } } },
    });
    if (!w) throw new HttpError("Work centre not found", 422);
    workCenter = { id: w.id, code: w.code, name: w.name, isActive: w.isActive, parallelStations: w.parallelStations, departmentHeadId: w.department?.headUserId ?? null };
  }
  if (!machine && !workCenter) throw new HttpError("Pick the machine (or the work centre) this entry is for", 422);
  const label = machine ? `${machine.code} · ${machine.name}` : `${workCenter!.code} · ${workCenter!.name}`;
  return { machine, workCenter, label };
}

function assertTargetUsable(t: Target): void {
  if (t.machine?.status === "RETIRED") throw new HttpError(`${t.machine.code} is retired; activate it first`, 422);
  if (!t.machine && t.workCenter && !t.workCenter.isActive) throw new HttpError(`Work centre ${t.workCenter.code} is inactive`, 422);
}

/* ═════════════════════════ Shifts ═════════════════════════ */

const shiftSchema = z.object({
  code: text(20), name: text(80), startTime: text(8), endTime: text(8),
  breakMinutes: numberIn("Break", 0, 720, true), daysMask: text(7), workCenterId: idRef, isActive: flag,
});

type ShiftValues = {
  code: string; name: string; startTime: string; endTime: string; breakMinutes: number; daysMask: string;
  workCenterId: number | null; isActive: boolean;
};

function checkShift(v: ShiftValues): void {
  if (!v.code) throw new HttpError("Shift code is required, e.g. A or GEN", 422);
  if (!/^[A-Z0-9][A-Z0-9._-]*$/.test(v.code)) throw new HttpError("Shift code may use letters, digits, '.', '_' and '-' only", 422);
  if (!v.name) throw new HttpError("Shift name is required", 422);
  if (parseHHMM(v.startTime) === null) throw new HttpError("Start time must be a 24-hour time such as 06:00", 422);
  if (parseHHMM(v.endTime) === null) throw new HttpError("End time must be a 24-hour time such as 14:00", 422);
  const span = shiftSpanMinutes(v);
  if (v.breakMinutes >= span) throw new HttpError(`The break (${v.breakMinutes} min) must be shorter than the shift (${span} min)`, 422);
  if (!isValidDaysMask(v.daysMask)) throw new HttpError("Pick at least one working day", 422);
}

async function assertWorkCenterForShift(db: DbClient, id: number | null): Promise<void> {
  if (!id) return;
  const wc = await db.workCenter.findUnique({ where: { id }, select: { isActive: true, code: true } });
  if (!wc) throw new HttpError("Work centre not found", 422);
  if (!wc.isActive) throw new HttpError(`Work centre ${wc.code} is inactive`, 422);
}

/** Active shifts that share machines may not overlap: a machine is in one shift at a time. */
async function assertNoShiftOverlap(db: DbClient, v: ShiftValues, excludeId?: number): Promise<void> {
  if (!v.isActive) return;
  const others = await db.shift.findMany({
    where: { isActive: true, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { code: true, startTime: true, endTime: true, daysMask: true, workCenterId: true, workCenter: { select: { code: true } } },
  });
  const clash = others.find((o) => shiftScopesMeet(o, v) && shiftsOverlap(o, v));
  if (clash) {
    const where = clash.workCenter ? `work centre ${clash.workCenter.code}` : "the whole plant";
    throw new HttpError(
      `Overlaps shift ${clash.code} (${clash.startTime}–${clash.endTime}, ${daysMaskLabel(clash.daysMask)}, ${where}). A machine can be in only one shift at a time; change the times or days, or deactivate one of them.`,
      409,
    );
  }
}

function shiftView<T extends { startTime: string; endTime: string; breakMinutes: number; daysMask: string }>(s: T) {
  return {
    ...s,
    spanMinutes: shiftSpanMinutes(s),
    netMinutes: shiftNetMinutes(s),
    crossesMidnight: crossesMidnight(s),
    daysLabel: daysMaskLabel(s.daysMask),
  };
}

export async function listShifts(): Promise<Response> {
  return handle(async () => {
    const rows = await prisma.shift.findMany({
      orderBy: [{ isActive: "desc" }, { startTime: "asc" }, { code: "asc" }],
      include: { workCenter: { select: { id: true, code: true, name: true } }, _count: { select: { machineLogs: true } } },
    });
    return ok(rows.map(shiftView));
  });
}

export async function getShift(rawId: string | number): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const row = await prisma.shift.findUnique({
      where: { id },
      include: { workCenter: { select: { id: true, code: true, name: true } }, _count: { select: { machineLogs: true } } },
    });
    if (!row) throw new HttpError("Shift not found", 404);
    return ok(shiftView(row));
  });
}

export async function createShift(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const d = parseBody(shiftSchema, body);
    const v: ShiftValues = {
      code: (d.code ?? "").toUpperCase(),
      name: d.name ?? "",
      startTime: normalizeHHMM(d.startTime) ?? d.startTime ?? "",
      endTime: normalizeHHMM(d.endTime) ?? d.endTime ?? "",
      breakMinutes: d.breakMinutes ?? 0,
      daysMask: d.daysMask || "1111110",
      workCenterId: d.workCenterId ?? null,
      isActive: d.isActive === undefined ? true : bool(d.isActive),
    };
    checkShift(v);
    const row = await prisma.$transaction(async (tx) => {
      if (await tx.shift.findUnique({ where: { code: v.code }, select: { id: true } })) {
        throw new HttpError(`Shift code ${v.code} is already used`, 409);
      }
      await assertWorkCenterForShift(tx, v.workCenterId);
      await assertNoShiftOverlap(tx, v);
      const created = await tx.shift.create({ data: v });
      await audit(user.email, "CREATE", "Shift", created.id, tx);
      return created;
    });
    return ok({ id: row.id });
  });
}

export async function updateShift(rawId: string | number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const d = parseBody(shiftSchema, body);
    const row = await prisma.$transaction(async (tx) => {
      const cur = await tx.shift.findUnique({ where: { id } });
      if (!cur) throw new HttpError("Shift not found", 404);
      const v: ShiftValues = {
        code: d.code !== undefined ? d.code.toUpperCase() : cur.code,
        name: d.name !== undefined ? d.name : cur.name,
        startTime: d.startTime !== undefined ? normalizeHHMM(d.startTime) ?? d.startTime : cur.startTime,
        endTime: d.endTime !== undefined ? normalizeHHMM(d.endTime) ?? d.endTime : cur.endTime,
        breakMinutes: d.breakMinutes ?? cur.breakMinutes,
        daysMask: d.daysMask !== undefined ? d.daysMask : cur.daysMask,
        workCenterId: d.workCenterId !== undefined ? d.workCenterId : cur.workCenterId,
        isActive: d.isActive !== undefined ? bool(d.isActive) : cur.isActive,
      };
      checkShift(v);
      if (v.code !== cur.code && (await tx.shift.findUnique({ where: { code: v.code }, select: { id: true } }))) {
        throw new HttpError(`Shift code ${v.code} is already used`, 409);
      }
      if (v.workCenterId !== cur.workCenterId) await assertWorkCenterForShift(tx, v.workCenterId);
      await assertNoShiftOverlap(tx, v, id);
      const updated = await tx.shift.update({ where: { id }, data: v });
      await audit(user.email, "UPDATE", "Shift", id, tx);
      return updated;
    });
    return ok({ id: row.id });
  });
}

export async function deleteShift(rawId: string | number, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    await prisma.$transaction(async (tx) => {
      const cur = await tx.shift.findUnique({ where: { id }, select: { code: true, _count: { select: { machineLogs: true } } } });
      if (!cur) throw new HttpError("Shift not found", 404);
      if (cur._count.machineLogs > 0) {
        throw new HttpError(`Shift ${cur.code} is used by ${cur._count.machineLogs} production log(s); deactivate it instead so that history keeps its shift`, 409);
      }
      await tx.shift.delete({ where: { id } });
      await audit(user.email, "DELETE", "Shift", id, tx);
    });
    return ok({ ok: true });
  });
}

/* ═════════════════════════ Holidays ═════════════════════════ */

const holidaySchema = z.object({ date: text(10), name: text(100) });

function holidayDay(raw: string | undefined): string {
  if (!raw || !isIsoDay(raw)) throw new HttpError("Holiday date must be a valid date (YYYY-MM-DD)", 422);
  return raw;
}

async function assertHolidayFree(db: DbClient, day: string, excludeId?: number): Promise<void> {
  const taken = await db.holiday.findUnique({ where: { date: dayToDate(day) }, select: { id: true, name: true } });
  if (taken && taken.id !== excludeId) throw new HttpError(`${longDayLabel(day)} is already a holiday (${taken.name})`, 409);
}

export async function listHolidays(sp: URLSearchParams): Promise<Response> {
  return handle(async () => {
    const year = posInt(sp.get("year"));
    const where: Prisma.HolidayWhereInput = year && year >= 2000 && year <= 2100
      ? { date: { gte: dayToDate(`${year}-01-01`), lt: dayToDate(`${year + 1}-01-01`) } }
      : {};
    const rows = await prisma.holiday.findMany({ where, orderBy: { date: "asc" } });
    return ok(rows.map((h) => ({ id: h.id, date: storedDay(h.date), name: h.name, weekday: longDayLabel(storedDay(h.date)).slice(0, 3) })));
  });
}

export async function createHoliday(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const d = parseBody(holidaySchema, body);
    const day = holidayDay(d.date);
    if (!d.name) throw new HttpError("Holiday name is required", 422);
    const row = await prisma.$transaction(async (tx) => {
      await assertHolidayFree(tx, day);
      const created = await tx.holiday.create({ data: { date: dayToDate(day), name: d.name! } });
      await audit(user.email, "CREATE", "Holiday", created.id, tx);
      return created;
    });
    return ok({ id: row.id });
  });
}

export async function updateHoliday(rawId: string | number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const d = parseBody(holidaySchema, body);
    await prisma.$transaction(async (tx) => {
      const cur = await tx.holiday.findUnique({ where: { id } });
      if (!cur) throw new HttpError("Holiday not found", 404);
      const day = d.date !== undefined ? holidayDay(d.date) : storedDay(cur.date);
      const name = d.name !== undefined ? d.name : cur.name;
      if (!name) throw new HttpError("Holiday name is required", 422);
      await assertHolidayFree(tx, day, id);
      await tx.holiday.update({ where: { id }, data: { date: dayToDate(day), name } });
      await audit(user.email, "UPDATE", "Holiday", id, tx);
    });
    return ok({ id });
  });
}

export async function deleteHoliday(rawId: string | number, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    await prisma.$transaction(async (tx) => {
      const cur = await tx.holiday.findUnique({ where: { id }, select: { id: true } });
      if (!cur) throw new HttpError("Holiday not found", 404);
      await tx.holiday.delete({ where: { id } });
      await audit(user.email, "DELETE", "Holiday", id, tx);
    });
    return ok({ ok: true });
  });
}

/** Fixed-date national holidays; festivals move every year and are added by hand. */
export const NATIONAL_HOLIDAYS: readonly (readonly [string, string])[] = [
  ["01-26", "Republic Day"],
  ["08-15", "Independence Day"],
  ["10-02", "Gandhi Jayanti"],
];

const nationalSchema = z.object({ year: z.union([z.number(), z.string()]) });

export async function addNationalHolidays(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const year = Number(parseBody(nationalSchema, body).year);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new HttpError("Year must be between 2000 and 2100", 422);
    const result = await prisma.$transaction(async (tx) => {
      let created = 0, skipped = 0;
      for (const [md, name] of NATIONAL_HOLIDAYS) {
        const date = dayToDate(`${year}-${md}`);
        if (await tx.holiday.findUnique({ where: { date }, select: { id: true } })) {
          skipped += 1;
          continue;
        }
        const row = await tx.holiday.create({ data: { date, name } });
        await audit(user.email, "CREATE", "Holiday", row.id, tx);
        created += 1;
      }
      return { created, skipped };
    });
    return ok(result);
  });
}

/* ═════════════════════════ Downtime ═════════════════════════ */

const downtimeSchema = z.object({
  machineId: idRef, workCenterId: idRef, startAt: dateTimeRef, endAt: dateTimeRef,
  minutes: numberIn("Duration", 1, 527_040, true), category: z.enum(DOWNTIME_CATEGORY_KEYS).optional(), isPlanned: flag,
  reason: text(300), actionTaken: text(1000), reportedById: idRef, jobcardId: idRef,
});

const closeSchema = z.object({ endAt: dateTimeRef, minutes: numberIn("Duration", 1, 527_040, true), actionTaken: text(1000), reason: text(300) });

function parseStart(raw: string | null | undefined, fallback: Date): Date {
  if (!raw) return fallback;
  const d = parseIstDateTime(raw);
  if (!d) throw new HttpError("Start time is not a valid date and time", 400);
  return d;
}

/** End of a stoppage from an end time and / or a duration in minutes (they must agree). */
function resolveEnd(start: Date, endRaw: string | null | undefined, minutes: number | undefined): Date | null {
  let end: Date | null = null;
  if (endRaw) {
    end = parseIstDateTime(endRaw);
    if (!end) throw new HttpError("End time is not a valid date and time", 400);
  }
  if (minutes !== undefined) {
    const byMinutes = new Date(start.getTime() + minutes * MINUTE_MS);
    if (end && Math.abs(end.getTime() - byMinutes.getTime()) >= MINUTE_MS) {
      throw new HttpError("The end time and the duration disagree; give one of them", 422);
    }
    end = end ?? byMinutes;
  }
  return end;
}

function checkStopTimes(start: Date, end: Date | null, now: number): void {
  if (start.getTime() > now + FUTURE_SLACK_MS) throw new HttpError("A stoppage cannot start in the future", 422);
  if (!end) return;
  if (end.getTime() <= start.getTime()) throw new HttpError("The end time must be after the start time", 422);
  if (end.getTime() > now + FUTURE_SLACK_MS) {
    throw new HttpError("The end time cannot be in the future; leave it blank while the machine is still down", 422);
  }
  if (end.getTime() - start.getTime() > MAX_STOP_MS) throw new HttpError("A single stoppage cannot be longer than 366 days", 422);
}

/** One stoppage at a time per machine (or per work centre for whole-centre stops). */
async function assertNoStopOverlap(
  db: DbClient,
  scope: { machineId: number | null; workCenterId: number | null },
  start: Date,
  end: Date | null,
  excludeId?: number,
): Promise<void> {
  const where: Prisma.MachineDowntimeWhereInput = {
    ...(excludeId ? { id: { not: excludeId } } : {}),
    ...(scope.machineId ? { machineId: scope.machineId } : { machineId: null, workCenterId: scope.workCenterId }),
    ...(end ? { startAt: { lt: end } } : {}),
    OR: [{ endAt: null }, { endAt: { gt: start } }],
  };
  const clash = await db.machineDowntime.findFirst({ where, orderBy: { startAt: "asc" }, select: { startAt: true, endAt: true, category: true } });
  if (clash) {
    const span = `${istClockLabel(clash.startAt)}${clash.endAt ? ` to ${istClockLabel(clash.endAt)}` : " (still open)"}`;
    throw new HttpError(
      `This overlaps another stoppage on the same ${scope.machineId ? "machine" : "work centre"}: ${downtimeCategoryLabel(clash.category)} from ${span}. ${clash.endAt ? "Correct that entry" : "Close that stoppage"} first.`,
      409,
    );
  }
}

/** Who hears about a new open stoppage: the department head of the machine (or work centre) and the managers. */
async function stopWatchers(db: DbClient, t: Target, exclude: (number | null)[]): Promise<number[]> {
  const head = t.machine?.departmentHeadId ?? t.workCenter?.departmentHeadId ?? null;
  // Active users only: a department head who has left must not collect alerts nobody reads.
  const rows = await db.user.findMany({
    where: { isActive: true, OR: [{ role: "MANAGER" }, ...(head ? [{ id: head }] : [])] },
    select: { id: true },
  });
  const ids = new Set(rows.map((u) => u.id));
  for (const x of exclude) if (x) ids.delete(x);
  return [...ids];
}

const downtimeInclude = {
  machine: { select: { id: true, code: true, name: true, status: true } },
  workCenter: { select: { id: true, code: true, name: true } },
  reportedBy: { select: { id: true, name: true } },
  jobcard: { select: { id: true, number: true, itemDescription: true } },
} satisfies Prisma.MachineDowntimeInclude;

type DowntimeWithRefs = Prisma.MachineDowntimeGetPayload<{ include: typeof downtimeInclude }>;

function downtimeView(r: DowntimeWithRefs, now = Date.now()) {
  const end = r.endAt ? r.endAt.getTime() : now;
  return {
    id: r.id,
    machineId: r.machineId,
    machine: r.machine,
    workCenterId: r.workCenterId,
    workCenter: r.workCenter,
    startAt: r.startAt.toISOString(),
    endAt: r.endAt ? r.endAt.toISOString() : null,
    open: !r.endAt,
    minutes: r.minutes,
    durationMinutes: Math.max(0, Math.round((end - r.startAt.getTime()) / MINUTE_MS)),
    category: r.category,
    categoryLabel: downtimeCategoryLabel(r.category),
    isPlanned: r.isPlanned,
    reason: r.reason,
    actionTaken: r.actionTaken,
    reportedById: r.reportedById,
    reportedBy: r.reportedBy,
    closedById: r.closedById,
    jobcardId: r.jobcardId,
    jobcard: r.jobcard,
    createdAt: r.createdAt.toISOString(),
  };
}

export async function listDowntime(sp: URLSearchParams): Promise<Response> {
  return handle(async () => {
    const today = todayISO();
    const to = sp.get("to") && isIsoDay(sp.get("to")) ? sp.get("to")! : today;
    const days = Math.min(366, Math.max(1, posInt(sp.get("days")) ?? 30));
    const from = sp.get("from") && isIsoDay(sp.get("from")) ? sp.get("from")! : addDays(to, -(days - 1));
    if (from > to) throw new HttpError("'from' must be on or before 'to'", 422);
    const machineId = posInt(sp.get("machineId"));
    const workCenterId = posInt(sp.get("workCenterId"));
    const category = sp.get("category");
    const openOnly = sp.get("open") === "1";
    const filters: Prisma.MachineDowntimeWhereInput[] = [];
    if (machineId) filters.push({ machineId });
    if (workCenterId) filters.push({ workCenterId });
    if (category && (DOWNTIME_CATEGORY_KEYS as string[]).includes(category)) filters.push({ category: category as (typeof DOWNTIME_CATEGORY_KEYS)[number] });
    if (sp.get("planned") === "1") filters.push({ isPlanned: true });
    if (sp.get("planned") === "0") filters.push({ isPlanned: false });
    if (openOnly) filters.push({ endAt: null });
    else {
      // Every stoppage that overlaps the period: started before its end and still open or ended after its start
      // (a breakdown from the evening before the period that was fixed inside it is listed too).
      filters.push({ startAt: { lt: new Date(istMidnight(addDays(to, 1))) } });
      filters.push({ OR: [{ endAt: null }, { endAt: { gt: new Date(istMidnight(from)) } }] });
    }
    const rows = await prisma.machineDowntime.findMany({ where: { AND: filters }, orderBy: { startAt: "desc" }, take: 1000, include: downtimeInclude });
    const now = Date.now();
    return ok({ from, to, rows: rows.map((r) => downtimeView(r, now)) });
  });
}

export async function getDowntime(rawId: string | number): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const row = await prisma.machineDowntime.findUnique({ where: { id }, include: downtimeInclude });
    if (!row) throw new HttpError("Downtime record not found", 404);
    return ok(downtimeView(row));
  });
}

export async function createDowntime(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const d = parseBody(downtimeSchema, body);
    const now = Date.now();
    const category = d.category ?? "BREAKDOWN";
    const isPlanned = d.isPlanned === undefined ? categoryDefaultPlanned(category) : bool(d.isPlanned);
    if (isPlanned && category === "BREAKDOWN") {
      throw new HttpError("A breakdown cannot be a planned stop; pick Planned maintenance for scheduled work", 422);
    }
    const start = parseStart(d.startAt, new Date(now));
    const end = resolveEnd(start, d.endAt, d.minutes);
    checkStopTimes(start, end, now);
    if (user.role === "OPERATOR") {
      if (d.reportedById && d.reportedById !== user.id) throw new HttpError("Operators report stoppages in their own name", 403);
      if (now - start.getTime() > OPERATOR_BACKDATE_MS) {
        throw new HttpError("Operators can log stoppages from the last 48 hours only; ask your department head to record older ones", 403);
      }
    }
    const actionTaken = d.actionTaken || null;
    if (end && category === "BREAKDOWN" && !actionTaken) throw new HttpError("Describe the action taken to fix the breakdown", 422);
    const reportedById = user.role === "OPERATOR" ? user.id : d.reportedById ?? user.id;

    const row = await prisma.$transaction(async (tx) => {
      const target = await resolveTarget(tx, d.machineId, d.workCenterId);
      assertTargetUsable(target);
      await assertInternalUser(tx, reportedById, "Reported by");
      if (d.jobcardId) await assertJobcardUsable(tx, user, d.jobcardId);
      const scope = { machineId: target.machine?.id ?? null, workCenterId: target.workCenter?.id ?? null };
      await assertNoStopOverlap(tx, scope, start, end);
      const created = await tx.machineDowntime.create({
        data: {
          ...scope,
          startAt: start,
          endAt: end,
          minutes: end ? minutesBetween(start, end) : null,
          category,
          isPlanned,
          reason: d.reason || null,
          actionTaken,
          reportedById,
          closedById: end ? user.id : null,
          jobcardId: d.jobcardId ?? null,
        },
      });
      await audit(user.email, "CREATE", "MachineDowntime", created.id, tx);
      if (!end && !isPlanned) {
        const watchers = await stopWatchers(tx, target, [user.id, reportedById]);
        await notifyUsers(watchers, {
          type: "INFO",
          title: `${target.machine?.code ?? target.workCenter?.code ?? "Machine"} is down: ${downtimeCategoryLabel(category)}`,
          body: [target.label, d.reason, `reported by ${user.name}`].filter(Boolean).join(" · "),
          link: `/downtime/${created.id}`,
        }, tx);
      }
      return created;
    });
    return ok({ id: row.id, open: !row.endAt, minutes: row.minutes });
  });
}

export async function updateDowntime(rawId: string | number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const d = parseBody(downtimeSchema, body);
    const now = Date.now();
    await prisma.$transaction(async (tx) => {
      const cur = await tx.machineDowntime.findUnique({ where: { id } });
      if (!cur) throw new HttpError("Downtime record not found", 404);
      assertOperatorMayChange(user, cur.reportedById, cur.createdAt, "stoppage");

      const category = d.category ?? cur.category;
      const isPlanned = d.isPlanned !== undefined
        ? bool(d.isPlanned)
        : d.category && d.category !== cur.category ? categoryDefaultPlanned(category) : cur.isPlanned;
      if (isPlanned && category === "BREAKDOWN") {
        throw new HttpError("A breakdown cannot be a planned stop; pick Planned maintenance for scheduled work", 422);
      }
      const start = parseStart(d.startAt, cur.startAt);
      // Sending endAt / minutes blank reopens the stoppage; leaving both out keeps the recorded end.
      let end: Date | null = cur.endAt;
      if (has(body, "endAt") || has(body, "minutes")) {
        const blank = (v: unknown) => v === null || v === undefined || v === "";
        end = blank(body.endAt) && blank(body.minutes) ? null : resolveEnd(start, d.endAt, d.minutes);
      }
      checkStopTimes(start, end, now);
      if (user.role === "OPERATOR" && start.getTime() !== cur.startAt.getTime() && now - start.getTime() > OPERATOR_BACKDATE_MS) {
        throw new HttpError("Operators can log stoppages from the last 48 hours only", 403);
      }
      const actionTaken = d.actionTaken !== undefined ? d.actionTaken || null : cur.actionTaken;
      if (end && category === "BREAKDOWN" && !actionTaken) throw new HttpError("Describe the action taken to fix the breakdown", 422);

      const targetChanged = d.machineId !== undefined || d.workCenterId !== undefined;
      const target = targetChanged
        ? await resolveTarget(tx, d.machineId !== undefined ? d.machineId : cur.machineId,
          d.workCenterId !== undefined ? d.workCenterId : d.machineId !== undefined ? null : cur.workCenterId)
        : await resolveTarget(tx, cur.machineId, cur.workCenterId, { trustWorkCenter: true });
      if (targetChanged) assertTargetUsable(target);

      let reportedById = cur.reportedById;
      if (d.reportedById && d.reportedById !== cur.reportedById) {
        if (user.role === "OPERATOR") throw new HttpError("Operators report stoppages in their own name", 403);
        await assertInternalUser(tx, d.reportedById, "Reported by");
        reportedById = d.reportedById;
      }
      const jobcardId = d.jobcardId !== undefined ? d.jobcardId : cur.jobcardId;
      if (jobcardId && jobcardId !== cur.jobcardId) await assertJobcardUsable(tx, user, jobcardId);

      const scope = { machineId: target.machine?.id ?? null, workCenterId: target.workCenter?.id ?? null };
      await assertNoStopOverlap(tx, scope, start, end, id);
      await tx.machineDowntime.update({
        where: { id },
        data: {
          ...scope,
          startAt: start,
          endAt: end,
          minutes: end ? minutesBetween(start, end) : null,
          category,
          isPlanned,
          reason: d.reason !== undefined ? d.reason || null : cur.reason,
          actionTaken,
          reportedById,
          closedById: !end ? null : cur.endAt ? cur.closedById : user.id,
          jobcardId,
        },
      });
      await audit(user.email, "UPDATE", "MachineDowntime", id, tx);
    });
    return ok({ id });
  });
}

/** The machine runs again: record the end (default now) and the action taken. */
export async function closeDowntime(rawId: string | number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const d = parseBody(closeSchema, body);
    const now = Date.now();
    const row = await prisma.machineDowntime.findUnique({
      where: { id },
      include: { machine: { select: { code: true } }, workCenter: { select: { code: true } } },
    });
    if (!row) throw new HttpError("Downtime record not found", 404);
    if (row.endAt) throw new HttpError(`This stoppage was already closed at ${istClockLabel(row.endAt)}`, 409);
    const end = resolveEnd(row.startAt, d.endAt, d.minutes) ?? new Date(now);
    if (end.getTime() <= row.startAt.getTime()) throw new HttpError("The end time must be after the stoppage started", 422);
    if (end.getTime() > now + FUTURE_SLACK_MS) throw new HttpError("The end time cannot be in the future", 422);
    if (end.getTime() - row.startAt.getTime() > MAX_STOP_MS) throw new HttpError("A single stoppage cannot be longer than 366 days", 422);
    if (user.role === "OPERATOR" && now - end.getTime() > OPERATOR_EDIT_WINDOW_MS) {
      throw new HttpError("Operators can close a stoppage with an end time in the last 24 hours only; ask your department head", 403);
    }
    const actionTaken = d.actionTaken || row.actionTaken || null;
    if (row.category === "BREAKDOWN" && !actionTaken) throw new HttpError("Describe the action taken to fix the breakdown", 422);
    const minutes = minutesBetween(row.startAt, end);
    await prisma.$transaction(async (tx) => {
      const res = await tx.machineDowntime.updateMany({
        where: { id, endAt: null },
        data: { endAt: end, minutes, actionTaken, closedById: user.id, ...(d.reason ? { reason: d.reason } : {}) },
      });
      if (res.count !== 1) throw new HttpError("This stoppage was closed by someone else a moment ago", 409);
      await audit(user.email, "CLOSE", "MachineDowntime", id, tx);
      if (!row.isPlanned && row.reportedById && row.reportedById !== user.id) {
        await notifyUsers([row.reportedById], {
          type: "INFO",
          title: `${row.machine?.code ?? row.workCenter?.code ?? "Machine"} is running again`,
          body: `${downtimeCategoryLabel(row.category)} closed by ${user.name} after ${fmtDuration(minutes)}`,
          link: `/downtime/${id}`,
        }, tx);
      }
    });
    return ok({ id, minutes });
  });
}

export async function deleteDowntime(rawId: string | number, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    await prisma.$transaction(async (tx) => {
      const cur = await tx.machineDowntime.findUnique({ where: { id }, select: { reportedById: true, createdAt: true } });
      if (!cur) throw new HttpError("Downtime record not found", 404);
      assertOperatorMayChange(user, cur.reportedById, cur.createdAt, "stoppage");
      await tx.machineDowntime.delete({ where: { id } });
      await audit(user.email, "DELETE", "MachineDowntime", id, tx);
    });
    return ok({ ok: true });
  });
}

/* ═════════════════════════ Production (machine) logs ═════════════════════════ */

/** Most parallel stations a work centre may have (routing master); a whole-centre log counts station-minutes. */
const MAX_STATIONS = 100;

const logSchema = z.object({
  date: text(10), shiftId: idRef, machineId: idRef, workCenterId: idRef, jobcardId: idRef, operationId: idRef, operatorId: idRef,
  // One machine logs at most a day (1 440 min); a whole work centre logs station-minutes (checked per target).
  plannedMinutes: numberIn("Planned minutes", 0, DAY_MINUTES * MAX_STATIONS, true), runMinutes: numberIn("Run minutes", 0, DAY_MINUTES * MAX_STATIONS, true),
  idealCycleSeconds: numberIn("Ideal cycle time", 0, 86_400), totalQty: numberIn("Total quantity", 0, 1e9),
  goodQty: numberIn("Good quantity", 0, 1e9), rejectQty: numberIn("Reject quantity", 0, 1e9), remarks: text(500),
});

type ShiftLite = { id: number; code: string; name: string; startTime: string; endTime: string; breakMinutes: number; daysMask: string; workCenterId: number | null; isActive: boolean };

async function loadShift(db: DbClient, id: number): Promise<ShiftLite> {
  const s = await db.shift.findUnique({
    where: { id },
    select: { id: true, code: true, name: true, startTime: true, endTime: true, breakMinutes: true, daysMask: true, workCenterId: true, isActive: true },
  });
  if (!s) throw new HttpError("Shift not found", 422);
  return s;
}

/** Ideal cycle time for a log: the routing's run minutes per unit (× 60) for the operation or the item. */
export async function idealCycleDefault(
  db: DbClient,
  input: { operationId?: number | null; jobcardId?: number | null; workCenterId?: number | null },
): Promise<{ seconds: number; source: string | null }> {
  let itemId: number | null = null;
  let processId: number | null = null;
  let processName: string | null = null;
  let wcId = input.workCenterId ?? null;
  if (input.operationId) {
    const op = await db.jobcardOperation.findUnique({
      where: { id: input.operationId },
      select: {
        processId: true, processName: true, workCenterId: true,
        routingOperation: { select: { operationName: true, runMinutesPerUnit: true } },
        jobcard: { select: { itemId: true } },
      },
    });
    if (op?.routingOperation && Number(op.routingOperation.runMinutesPerUnit) > 0) {
      return { seconds: r2(Number(op.routingOperation.runMinutesPerUnit) * 60), source: `Routing: ${op.routingOperation.operationName}` };
    }
    itemId = op?.jobcard.itemId ?? null;
    processId = op?.processId ?? null;
    processName = op?.processName ?? null;
    wcId = op?.workCenterId ?? wcId;
  } else if (input.jobcardId) {
    itemId = (await db.jobcard.findUnique({ where: { id: input.jobcardId }, select: { itemId: true } }))?.itemId ?? null;
  }
  if (!itemId) return { seconds: 0, source: null };
  const routes = (await db.routingOperation.findMany({
    where: { itemId, isActive: true, runMinutesPerUnit: { gt: 0 } },
    select: { operationName: true, processId: true, workCenterId: true, runMinutesPerUnit: true, bomId: true, sequence: true },
  })).sort((a, b) => Number(a.bomId !== null) - Number(b.bomId !== null) || a.sequence - b.sequence);
  const byName = (name: string | null) => (name ? routes.find((r) => r.operationName.trim().toLowerCase() === name.trim().toLowerCase()) : undefined);
  const atCentre = wcId ? routes.filter((r) => r.workCenterId === wcId) : [];
  const pick = (processId ? routes.find((r) => r.processId === processId) : undefined)
    ?? byName(processName)
    ?? (atCentre.length === 1 ? atCentre[0] : undefined)
    ?? (routes.length === 1 ? routes[0] : undefined);
  return pick ? { seconds: r2(Number(pick.runMinutesPerUnit) * 60), source: `Routing: ${pick.operationName}` } : { seconds: 0, source: null };
}

/**
 * Planned and expected run minutes for a machine in one shift, after recorded stops and earlier logs.
 * A whole-work-centre log counts station-minutes: the shift's minutes × the centre's parallel stations
 * (two welders in a bay have 2 × 450 planned minutes, or their output would read as 200 % speed).
 */
async function shiftDefaults(
  db: DbClient,
  input: { day: string; shift: ShiftLite; machineId: number | null; workCenterId: number | null; stations?: number; excludeLogId?: number; now?: number },
) {
  const now = input.now ?? Date.now();
  const stations = input.machineId ? 1 : Math.max(1, Math.round(input.stations ?? 1));
  const window = shiftWindow(input.day, input.shift);
  const scope: Prisma.MachineDowntimeWhereInput = input.machineId
    ? { OR: [{ machineId: input.machineId }, ...(input.workCenterId ? [{ machineId: null, workCenterId: input.workCenterId }] : [])] }
    : { machineId: null, workCenterId: input.workCenterId };
  const stops = await db.machineDowntime.findMany({
    where: { AND: [scope, { startAt: { lt: new Date(window.end) } }, { OR: [{ endAt: null }, { endAt: { gt: new Date(window.start) } }] }] },
    orderBy: { startAt: "asc" },
    select: { id: true, startAt: true, endAt: true, isPlanned: true, category: true, reason: true },
  });
  const pp = plannedProduction(input.shift, input.day, stops.map((s) => ({ start: s.startAt.getTime(), end: s.endAt?.getTime() ?? null, isPlanned: s.isPlanned })), now);
  const earlier = await db.machineLog.aggregate({
    where: {
      date: dayToDate(input.day), shiftId: input.shift.id,
      ...(input.machineId ? { machineId: input.machineId } : { machineId: null, workCenterId: input.workCenterId }),
      ...(input.excludeLogId ? { id: { not: input.excludeLogId } } : {}),
    },
    _sum: { plannedMinutes: true, runMinutes: true },
    _count: { _all: true },
  });
  const loggedPlanned = earlier._sum.plannedMinutes ?? 0;
  const loggedRun = earlier._sum.runMinutes ?? 0;
  const plannedMinutes = Math.max(0, pp.plannedMinutes * stations - loggedPlanned);
  return {
    spanMinutes: pp.spanMinutes,
    breakMinutes: pp.breakMinutes,
    plannedDowntimeMinutes: pp.plannedDowntimeMinutes,
    unplannedDowntimeMinutes: pp.unplannedDowntimeMinutes,
    stations,
    loggedPlannedMinutes: loggedPlanned,
    earlierLogs: earlier._count._all,
    plannedMinutes,
    runMinutes: Math.max(0, Math.min(plannedMinutes, pp.runMinutes * stations - loggedRun)),
    window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString() },
    stops: stops.map((s) => ({
      id: s.id, category: s.category, categoryLabel: downtimeCategoryLabel(s.category), isPlanned: s.isPlanned, reason: s.reason,
      startAt: s.startAt.toISOString(), endAt: s.endAt?.toISOString() ?? null,
    })),
  };
}

/** Good + reject = total; a missing value is derived from the other two (total alone = all good). */
function resolveQuantities(total: number | undefined, good: number | undefined, reject: number | undefined) {
  let t = total, g = good, rj = reject;
  if (t === undefined) t = (g ?? 0) + (rj ?? 0);
  if (g === undefined && rj === undefined) { g = t; rj = 0; }
  else if (g === undefined) g = t - (rj ?? 0);
  else if (rj === undefined) rj = t - g;
  const out = { total: r3(t), good: r3(g ?? 0), reject: r3(rj ?? 0) };
  if (out.good < 0 || out.reject < 0) throw new HttpError("Good and reject quantities cannot be more than the total", 422);
  if (Math.abs(out.good + out.reject - out.total) > 0.0005) throw new HttpError("Good + reject must equal the total quantity", 422);
  return out;
}

function checkLogTimes(planned: number, run: number, total: number): void {
  if (planned < 1) throw new HttpError("Planned production time must be at least 1 minute", 422);
  if (run > planned) {
    throw new HttpError("Run time cannot be more than the planned production time; raise the planned minutes if the machine ran through the break or overtime", 422);
  }
  if (total > 0 && run <= 0) throw new HttpError("Parts were produced, so the run time cannot be zero", 422);
}

/**
 * Planned minutes already logged may not exceed the shift (per machine) or the day, and one shift
 * is logged either machine by machine or for the whole work centre, never both (that would count
 * the same time twice in OEE).
 */
async function assertLogCapacity(
  db: DbClient,
  input: { day: string; shift: ShiftLite | null; target: Target; planned: number; excludeId?: number },
): Promise<void> {
  const machineId = input.target.machine?.id ?? null;
  const wcId = input.target.workCenter?.id ?? null;
  const stations = machineId ? 1 : Math.max(1, input.target.workCenter?.parallelStations ?? 1);
  const notThis: Prisma.MachineLogWhereInput = input.excludeId ? { id: { not: input.excludeId } } : {};
  const base: Prisma.MachineLogWhereInput = {
    date: dayToDate(input.day),
    ...(machineId ? { machineId } : { machineId: null, workCenterId: wcId }),
    ...notThis,
  };
  const sum = async (where: Prisma.MachineLogWhereInput) => (await db.machineLog.aggregate({ where, _sum: { plannedMinutes: true } }))._sum.plannedMinutes ?? 0;
  const who = machineId ? "This machine" : "This work centre";
  if (wcId) {
    const sameShift: Prisma.MachineLogWhereInput = { date: dayToDate(input.day), shiftId: input.shift?.id ?? null, workCenterId: wcId, ...notThis };
    const shiftText = input.shift ? `shift ${input.shift.code}` : "this day (no shift)";
    const centre = input.target.workCenter!.code;
    if (machineId) {
      const whole = await db.machineLog.count({ where: { ...sameShift, machineId: null } });
      if (whole) {
        throw new HttpError(`Work centre ${centre} is already logged as a whole for ${shiftText} on ${longDayLabel(input.day)}; correct that log instead of adding one per machine.`, 409);
      }
    } else {
      const perMachine = await db.machineLog.count({ where: { ...sameShift, machineId: { not: null } } });
      if (perMachine) {
        throw new HttpError(`${perMachine} machine(s) of ${centre} are already logged for ${shiftText} on ${longDayLabel(input.day)}; log the remaining machines one by one instead of the whole work centre.`, 409);
      }
    }
  }
  const dayCap = DAY_MINUTES * stations;
  const capText = (minutes: number) => (stations > 1 ? `${minutes} station-minutes (${stations} stations)` : `${minutes} minutes`);
  if (input.planned > dayCap) {
    throw new HttpError(`${input.planned} planned minutes do not fit in one day: ${who.toLowerCase()} has ${capText(dayCap)} a day`, 422);
  }
  const dayLogged = await sum(base);
  if (dayLogged + input.planned > dayCap) {
    throw new HttpError(`${who} already has ${dayLogged} planned minutes logged on ${longDayLabel(input.day)}; a day has only ${capText(dayCap)}`, 409);
  }
  if (input.shift) {
    const span = shiftSpanMinutes(input.shift) * stations;
    if (input.planned > span) {
      throw new HttpError(`${input.planned} planned minutes are more than shift ${input.shift.code} lasts (${capText(span)})`, 422);
    }
    const inShift = await sum({ ...base, shiftId: input.shift.id });
    if (inShift + input.planned > span) {
      throw new HttpError(
        `${who} already has ${inShift} planned minutes logged for shift ${input.shift.code} on ${longDayLabel(input.day)} and the shift is ${span} minutes long. Split the time between the jobs or correct the earlier log.`,
        409,
      );
    }
  }
}

/** Jobcard and operation of a log; an operation alone implies its jobcard. `keptJobcardId` is not re-checked. */
async function resolveJob(
  db: DbClient,
  user: SessionUser,
  jobcardId: number | null | undefined,
  operationId: number | null | undefined,
  keptJobcardId: number | null = null,
) {
  let jcId = jobcardId ?? null;
  const opId = operationId ?? null;
  if (opId) {
    const op = await db.jobcardOperation.findUnique({ where: { id: opId }, select: { jobcardId: true } });
    if (!op) throw new HttpError("Jobcard operation not found", 422);
    if (jcId && op.jobcardId !== jcId) throw new HttpError("That operation belongs to another jobcard", 422);
    jcId = op.jobcardId;
  }
  if (jcId && jcId !== keptJobcardId) await assertJobcardUsable(db, user, jcId);
  return { jobcardId: jcId, operationId: opId };
}

async function resolveOperator(db: DbClient, user: SessionUser, operatorId: number | null | undefined): Promise<number | null> {
  if (user.role === "OPERATOR") {
    if (operatorId && operatorId !== user.id) throw new HttpError("Operators log production in their own name", 403);
    return user.id;
  }
  if (operatorId) {
    await assertInternalUser(db, operatorId, "Operator");
    return operatorId;
  }
  return null;
}

function checkLogDay(day: string, user: SessionUser): void {
  if (!isIsoDay(day)) throw new HttpError("Date must be a valid date (YYYY-MM-DD)", 400);
  const today = todayISO();
  if (day > today) throw new HttpError("Production cannot be logged for a future date", 422);
  if (user.role === "OPERATOR" && day < addDays(today, -1)) {
    throw new HttpError("Operators can log production for today and yesterday only; ask your department head to enter older shifts", 403);
  }
}

type LogCore = {
  day: string; shift: ShiftLite | null; target: Target; jobcardId: number | null; operationId: number | null; operatorId: number | null;
  planned: number; run: number; ideal: number; qty: { total: number; good: number; reject: number }; remarks: string | null;
};

/**
 * Validate and complete a production log (defaults from the shift, recorded stops and the routing).
 * On an edit, `keptShiftId` / `keptJobcardId` are the stored values: a log may keep a shift that was
 * deactivated or moved later, and a jobcard that was closed since. A kept shift is still checked
 * against the work centre when the edit moves the log to another machine or work centre
 * (`targetChanged`), so a centre-specific shift cannot follow the log to a centre it does not cover.
 * `slotUnchanged` (same day, shift, machine and planned minutes) skips the capacity check: the edit
 * cannot add time, and a shift shortened later must not block correcting an old log's counts.
 */
async function completeLog(
  db: DbClient,
  user: SessionUser,
  input: {
    day: string; shiftId: number | null; target: Target; jobcardId: number | null | undefined; operationId: number | null | undefined;
    operatorId: number | null; planned?: number; run?: number; ideal?: number; total?: number; good?: number; reject?: number;
    remarks: string | null; excludeId?: number; keptShiftId?: number | null; keptJobcardId?: number | null; targetChanged?: boolean;
    slotUnchanged?: boolean;
  },
): Promise<LogCore> {
  const shift = input.shiftId ? await loadShift(db, input.shiftId) : null;
  const shiftKept = shift !== null && shift.id === input.keptShiftId;
  if (shift && !shiftKept && !shift.isActive) throw new HttpError(`Shift ${shift.code} is inactive`, 422);
  if (shift && (!shiftKept || input.targetChanged) && !shiftAppliesTo(shift, input.target.workCenter?.id ?? null)) {
    throw new HttpError(`Shift ${shift.code} belongs to another work centre`, 422);
  }
  const { jobcardId, operationId } = await resolveJob(db, user, input.jobcardId, input.operationId, input.keptJobcardId ?? null);
  let planned = input.planned;
  let run = input.run;
  if ((planned === undefined || run === undefined) && shift) {
    const def = await shiftDefaults(db, {
      day: input.day, shift, machineId: input.target.machine?.id ?? null, workCenterId: input.target.workCenter?.id ?? null,
      stations: input.target.workCenter?.parallelStations, excludeLogId: input.excludeId,
    });
    planned = planned ?? def.plannedMinutes;
    run = run ?? Math.min(planned, def.runMinutes);
  }
  if (planned === undefined) throw new HttpError("Enter the planned production minutes, or pick a shift to work them out", 422);
  if (run === undefined) throw new HttpError("Enter the run minutes", 422);
  const ideal = input.ideal ?? (await idealCycleDefault(db, { operationId, jobcardId, workCenterId: input.target.workCenter?.id ?? null })).seconds;
  const qty = resolveQuantities(input.total, input.good, input.reject);
  checkLogTimes(planned, run, qty.total);
  if (!input.slotUnchanged) await assertLogCapacity(db, { day: input.day, shift, target: input.target, planned, excludeId: input.excludeId });
  return { day: input.day, shift, target: input.target, jobcardId, operationId, operatorId: input.operatorId, planned, run, ideal: r2(ideal), qty, remarks: input.remarks };
}

function logData(c: LogCore) {
  return {
    date: dayToDate(c.day),
    shiftId: c.shift?.id ?? null,
    machineId: c.target.machine?.id ?? null,
    workCenterId: c.target.workCenter?.id ?? null,
    jobcardId: c.jobcardId,
    operationId: c.operationId,
    operatorId: c.operatorId,
    plannedMinutes: c.planned,
    runMinutes: c.run,
    idealCycleSeconds: c.ideal,
    totalQty: c.qty.total,
    goodQty: c.qty.good,
    rejectQty: c.qty.reject,
    remarks: c.remarks,
  };
}

function factorsOf(c: LogCore) {
  return logFactors({ plannedMinutes: c.planned, runMinutes: c.run, idealCycleSeconds: c.ideal, totalQty: c.qty.total, goodQty: c.qty.good });
}

export async function createMachineLog(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const d = parseBody(logSchema, body);
    const day = d.date || todayISO();
    checkLogDay(day, user);
    const out = await prisma.$transaction(async (tx) => {
      const target = await resolveTarget(tx, d.machineId, d.workCenterId);
      assertTargetUsable(target);
      const operatorId = await resolveOperator(tx, user, d.operatorId);
      const core = await completeLog(tx, user, {
        day, shiftId: d.shiftId ?? null, target, jobcardId: d.jobcardId, operationId: d.operationId, operatorId,
        planned: d.plannedMinutes, run: d.runMinutes, ideal: d.idealCycleSeconds, total: d.totalQty, good: d.goodQty, reject: d.rejectQty,
        remarks: d.remarks || null,
      });
      const row = await tx.machineLog.create({ data: { ...logData(core), createdById: user.id } });
      await audit(user.email, "CREATE", "MachineLog", row.id, tx);
      return { id: row.id, core };
    });
    return ok({ id: out.id, plannedMinutes: out.core.planned, runMinutes: out.core.run, idealCycleSeconds: out.core.ideal, ...factorsOf(out.core) });
  });
}

export async function updateMachineLog(rawId: string | number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const d = parseBody(logSchema, body);
    const out = await prisma.$transaction(async (tx) => {
      // A log outside the caller's row scope reads as missing, before the operator row rule.
      const cur = await tx.machineLog.findFirst({ where: { AND: [{ id }, await machineLogWhereForUser(user, tx)] } });
      if (!cur) throw new HttpError("Production log not found", 404);
      assertOperatorMayChange(user, cur.createdById, cur.createdAt, "production log");
      const day = d.date !== undefined && d.date !== "" ? d.date : storedDay(cur.date);
      if (day !== storedDay(cur.date)) checkLogDay(day, user);
      const targetChanged = d.machineId !== undefined || d.workCenterId !== undefined;
      const target = targetChanged
        ? await resolveTarget(tx, d.machineId !== undefined ? d.machineId : cur.machineId,
          d.workCenterId !== undefined ? d.workCenterId : d.machineId !== undefined ? null : cur.workCenterId)
        : await resolveTarget(tx, cur.machineId, cur.workCenterId, { trustWorkCenter: true });
      if (targetChanged) assertTargetUsable(target);
      let operatorId = cur.operatorId;
      if (d.operatorId !== undefined && d.operatorId !== cur.operatorId) {
        if (user.role === "OPERATOR") throw new HttpError("Operators log production in their own name", 403);
        if (d.operatorId) await assertInternalUser(tx, d.operatorId, "Operator");
        operatorId = d.operatorId;
      }
      const shiftId = d.shiftId !== undefined ? d.shiftId : cur.shiftId;
      const moved = targetChanged
        && ((target.machine?.id ?? null) !== cur.machineId || (target.workCenter?.id ?? null) !== cur.workCenterId);
      // Quantities not sent keep their stored values; the one left out of a changed pair is derived.
      const total = d.totalQty ?? (d.goodQty !== undefined && d.rejectQty !== undefined ? undefined : Number(cur.totalQty));
      const good = d.goodQty ?? (d.rejectQty !== undefined || d.totalQty !== undefined ? undefined : Number(cur.goodQty));
      const reject = d.rejectQty ?? (d.goodQty !== undefined ? undefined : Number(cur.rejectQty));
      const operationId = d.operationId !== undefined
        ? d.operationId
        : d.jobcardId !== undefined && d.jobcardId !== cur.jobcardId ? null : cur.operationId;
      const core = await completeLog(tx, user, {
        day, shiftId: shiftId ?? null, target,
        jobcardId: d.jobcardId !== undefined ? d.jobcardId : d.operationId ? null : cur.jobcardId,
        operationId,
        operatorId,
        planned: d.plannedMinutes ?? cur.plannedMinutes,
        run: d.runMinutes ?? cur.runMinutes,
        ideal: d.idealCycleSeconds ?? Number(cur.idealCycleSeconds),
        total, good, reject,
        remarks: d.remarks !== undefined ? d.remarks || null : cur.remarks,
        excludeId: id,
        keptShiftId: cur.shiftId,
        keptJobcardId: cur.jobcardId,
        targetChanged: moved,
        slotUnchanged: !moved && day === storedDay(cur.date) && (shiftId ?? null) === cur.shiftId
          && (d.plannedMinutes === undefined || d.plannedMinutes === cur.plannedMinutes),
      });
      await tx.machineLog.update({ where: { id }, data: logData(core) });
      await audit(user.email, "UPDATE", "MachineLog", id, tx);
      return core;
    });
    return ok({ id, plannedMinutes: out.planned, runMinutes: out.run, idealCycleSeconds: out.ideal, ...factorsOf(out) });
  });
}

export async function deleteMachineLog(rawId: string | number, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    await prisma.$transaction(async (tx) => {
      const cur = await tx.machineLog.findFirst({
        where: { AND: [{ id }, await machineLogWhereForUser(user, tx)] },
        select: { createdById: true, createdAt: true },
      });
      if (!cur) throw new HttpError("Production log not found", 404);
      assertOperatorMayChange(user, cur.createdById, cur.createdAt, "production log");
      await tx.machineLog.delete({ where: { id } });
      await audit(user.email, "DELETE", "MachineLog", id, tx);
    });
    return ok({ ok: true });
  });
}

export const machineLogInclude = {
  shift: { select: { id: true, code: true, name: true } },
  machine: { select: { id: true, code: true, name: true } },
  workCenter: { select: { id: true, code: true, name: true } },
  jobcard: { select: { id: true, number: true, itemDescription: true } },
  operation: { select: { id: true, sequence: true, processName: true } },
  operator: { select: { id: true, name: true } },
} satisfies Prisma.MachineLogInclude;

type LogWithRefs = Prisma.MachineLogGetPayload<{ include: typeof machineLogInclude }>;

export function machineLogView(r: LogWithRefs) {
  const f = logFactors({ plannedMinutes: r.plannedMinutes, runMinutes: r.runMinutes, idealCycleSeconds: Number(r.idealCycleSeconds), totalQty: Number(r.totalQty), goodQty: Number(r.goodQty) });
  return {
    id: r.id,
    date: storedDay(r.date),
    shiftId: r.shiftId, shift: r.shift,
    machineId: r.machineId, machine: r.machine,
    workCenterId: r.workCenterId, workCenter: r.workCenter,
    jobcardId: r.jobcardId, jobcard: r.jobcard,
    operationId: r.operationId, operation: r.operation,
    operatorId: r.operatorId, operator: r.operator,
    plannedMinutes: r.plannedMinutes,
    runMinutes: r.runMinutes,
    idealCycleSeconds: Number(r.idealCycleSeconds),
    totalQty: Number(r.totalQty),
    goodQty: Number(r.goodQty),
    rejectQty: Number(r.rejectQty),
    remarks: r.remarks,
    createdById: r.createdById,
    createdAt: r.createdAt.toISOString(),
    ...f,
  };
}

export async function listMachineLogs(sp: URLSearchParams, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const today = todayISO();
    const to = sp.get("to") && isIsoDay(sp.get("to")) ? sp.get("to")! : today;
    const days = Math.min(366, Math.max(1, posInt(sp.get("days")) ?? 30));
    const from = sp.get("from") && isIsoDay(sp.get("from")) ? sp.get("from")! : addDays(to, -(days - 1));
    if (from > to) throw new HttpError("'from' must be on or before 'to'", 422);
    const where: Prisma.MachineLogWhereInput = { date: { gte: dayToDate(from), lte: dayToDate(to) } };
    for (const key of ["machineId", "workCenterId", "shiftId", "operatorId", "jobcardId"] as const) {
      const v = posInt(sp.get(key));
      if (v) where[key] = v;
    }
    const rows = await prisma.machineLog.findMany({
      where: { AND: [where, await machineLogWhereForUser(user)] },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      take: 2000,
      include: machineLogInclude,
    });
    return ok({ from, to, rows: rows.map(machineLogView) });
  });
}

/** One production log; a log outside the caller's row scope is a 404, like a missing one. */
export async function getMachineLog(rawId: string | number, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const row = await prisma.machineLog.findFirst({ where: { AND: [{ id }, await machineLogWhereForUser(user)] }, include: machineLogInclude });
    if (!row) throw new HttpError("Production log not found", 404);
    return ok(machineLogView(row));
  });
}

/**
 * What the production-log form should pre-fill: planned minutes (shift − break − planned stops − time
 * already logged), expected run minutes (− unplanned stops), the routing's ideal cycle time, and
 * warnings for holidays and non-working days.
 */
export async function machineLogDefaults(sp: URLSearchParams): Promise<Response> {
  return handle(async () => {
    const day = sp.get("date") || todayISO();
    if (!isIsoDay(day)) throw new HttpError("Date must be YYYY-MM-DD", 400);
    const shiftId = posInt(sp.get("shiftId"));
    const machineId = posInt(sp.get("machineId"));
    const workCenterId = posInt(sp.get("workCenterId"));
    const operationId = posInt(sp.get("operationId"));
    const jobcardId = posInt(sp.get("jobcardId"));
    const excludeId = posInt(sp.get("excludeId")) ?? undefined;
    const target = machineId || workCenterId ? await resolveTarget(prisma, machineId, workCenterId) : null;
    const shift = shiftId ? await loadShift(prisma, shiftId) : null;
    const holiday = await prisma.holiday.findUnique({ where: { date: dayToDate(day) }, select: { name: true } });
    const ideal = await idealCycleDefault(prisma, { operationId, jobcardId, workCenterId: target?.workCenter?.id ?? null });
    const warnings: string[] = [];
    if (holiday) warnings.push(`${longDayLabel(day)} is a holiday (${holiday.name}); log it only if the machine actually worked.`);
    if (shift && !isWorkingDay(shift.daysMask, day)) warnings.push(`Shift ${shift.code} is not scheduled on ${WEEKDAY_NAMES[weekdayIndex(day)]}s (${daysMaskLabel(shift.daysMask)}).`);
    if (shift && target && !shiftAppliesTo(shift, target.workCenter?.id ?? null)) warnings.push(`Shift ${shift.code} belongs to another work centre.`);
    let calc: Awaited<ReturnType<typeof shiftDefaults>> | null = null;
    if (shift && target) {
      calc = await shiftDefaults(prisma, {
        day, shift, machineId: target.machine?.id ?? null, workCenterId: target.workCenter?.id ?? null,
        stations: target.workCenter?.parallelStations, excludeLogId: excludeId,
      });
      const who = target.machine ? "this machine" : "this work centre";
      if (calc.earlierLogs > 0) warnings.push(`${calc.loggedPlannedMinutes} planned minutes are already logged for ${who} in shift ${shift.code}; the defaults cover only the rest.`);
      if (calc.stations > 1) warnings.push(`A whole-work-centre log counts ${calc.stations} stations: the planned minutes are the shift's minutes × ${calc.stations}.`);
    }
    return ok({
      date: day,
      holiday: holiday?.name ?? null,
      shift: shift ? {
        id: shift.id, code: shift.code, name: shift.name, startTime: shift.startTime, endTime: shift.endTime,
        breakMinutes: shift.breakMinutes, spanMinutes: shiftSpanMinutes(shift), netMinutes: shiftNetMinutes(shift),
        workingDay: isWorkingDay(shift.daysMask, day),
      } : null,
      target: target ? { label: target.label, workCenterId: target.workCenter?.id ?? null } : null,
      plannedMinutes: calc ? calc.plannedMinutes : shift ? shiftNetMinutes(shift) : null,
      runMinutes: calc ? calc.runMinutes : shift ? shiftNetMinutes(shift) : null,
      calc,
      idealCycleSeconds: ideal.seconds,
      idealSource: ideal.source,
      warnings,
    });
  });
}

/* ═════════════════════════ OEE report ═════════════════════════ */

export type OeeFilters = { from: string; to: string; machineId: number | null; workCenterId: number | null; shiftId: number | null };

/**
 * Report period and filters. Default: the last 30 days up to today (IST). `strict` (the API) rejects
 * bad dates; pages fall back to the defaults and clamp the range to 366 days.
 */
export function parseOeeFilters(
  input: { from?: string | null; to?: string | null; machineId?: string | null; workCenterId?: string | null; shiftId?: string | null },
  opts: { strict?: boolean; today?: string } = {},
): OeeFilters {
  const today = opts.today ?? todayISO();
  if (opts.strict) {
    if (input.from && !isIsoDay(input.from)) throw new HttpError("'from' must be a date in YYYY-MM-DD form", 400);
    if (input.to && !isIsoDay(input.to)) throw new HttpError("'to' must be a date in YYYY-MM-DD form", 400);
  }
  const to = input.to && isIsoDay(input.to) ? input.to : today;
  let from = input.from && isIsoDay(input.from) ? input.from : addDays(to, -29);
  if (from > to) {
    if (opts.strict) throw new HttpError("'from' must be on or before 'to'", 422);
    from = addDays(to, -29);
  }
  if (dayCount(from, to) > 366) {
    if (opts.strict) throw new HttpError("The OEE report covers at most 366 days; pick a shorter period", 422);
    from = addDays(to, -365);
  }
  return {
    from,
    to,
    machineId: posInt(input.machineId),
    workCenterId: posInt(input.workCenterId),
    shiftId: posInt(input.shiftId),
  };
}

const label = (r: { code: string; name: string } | null | undefined) => (r ? `${r.code} · ${r.name}` : null);

/** Load production logs, stoppages and the shift calendar for a period and build the OEE report. */
export async function loadOeeReport(filters: OeeFilters, db: DbClient = prisma, now = Date.now()): Promise<OeeReport> {
  const { from, to } = filters;
  const days = dayList(from, to);
  const machine = filters.machineId ? await db.machine.findUnique({ where: { id: filters.machineId }, select: { id: true, workCenterId: true } }) : null;
  const logWhere: Prisma.MachineLogWhereInput = {
    date: { gte: dayToDate(from), lte: dayToDate(to) },
    ...(filters.machineId ? { machineId: filters.machineId } : {}),
    ...(filters.workCenterId ? { workCenterId: filters.workCenterId } : {}),
    ...(filters.shiftId ? { shiftId: filters.shiftId } : {}),
  };
  const [logs, holidays] = await Promise.all([
    db.machineLog.findMany({
      where: logWhere,
      select: {
        id: true, date: true, shiftId: true, machineId: true, workCenterId: true, plannedMinutes: true, runMinutes: true,
        idealCycleSeconds: true, totalQty: true, goodQty: true,
        shift: { select: { code: true, name: true } }, machine: { select: { code: true, name: true } }, workCenter: { select: { code: true, name: true } },
      },
    }),
    db.holiday.findMany({ where: { date: { gte: dayToDate(from), lte: dayToDate(to) } }, select: { date: true } }),
  ]);
  const holidaySet = new Set(holidays.map((h) => storedDay(h.date)));

  // The shifts behind the logs (and the filtered one), with the hours each ran on the days of the period.
  const logDaysByShift = new Map<number, Set<string>>();
  for (const l of logs) {
    if (!l.shiftId) continue;
    const set = logDaysByShift.get(l.shiftId) ?? new Set<string>();
    set.add(storedDay(l.date));
    logDaysByShift.set(l.shiftId, set);
  }
  const shiftIds = [...new Set([...logDaysByShift.keys(), ...(filters.shiftId ? [filters.shiftId] : [])])];
  const shiftRows = await db.shift.findMany({
    where: { OR: [{ isActive: true }, ...(shiftIds.length ? [{ id: { in: shiftIds } }] : [])] },
    select: { id: true, startTime: true, endTime: true, breakMinutes: true, daysMask: true, workCenterId: true, isActive: true, createdAt: true },
  });
  const shiftWindows: Record<string, Interval[]> = {};
  const shiftWorkCenters: Record<string, number | null> = {};
  for (const s of shiftRows) {
    if (!shiftIds.includes(s.id)) continue;
    shiftWindows[`s${s.id}`] = shiftWindowsForDays(s, days, holidaySet, logDaysByShift.get(s.id));
    shiftWorkCenters[`s${s.id}`] = s.workCenterId;
  }

  // Stop time counts on the calendar days of the period, and inside the hours of its shifts (a night
  // shift that starts on the last day runs into the next morning).
  let windowStart = istMidnight(from);
  let windowEnd = istMidnight(addDays(to, 1));
  for (const list of Object.values(shiftWindows)) {
    for (const w of list) {
      windowStart = Math.min(windowStart, w.start);
      windowEnd = Math.max(windowEnd, w.end);
    }
  }
  const stopFilters: Prisma.MachineDowntimeWhereInput[] = [
    { startAt: { lt: new Date(windowEnd) } },
    { OR: [{ endAt: null }, { endAt: { gt: new Date(windowStart) } }] },
  ];
  if (filters.machineId) {
    stopFilters.push({ OR: [{ machineId: filters.machineId }, ...(machine?.workCenterId ? [{ machineId: null, workCenterId: machine.workCenterId }] : [])] });
  }
  if (filters.workCenterId) stopFilters.push({ workCenterId: filters.workCenterId });
  const stops = await db.machineDowntime.findMany({
    where: { AND: stopFilters },
    select: {
      id: true, startAt: true, endAt: true, category: true, isPlanned: true, reason: true, machineId: true, workCenterId: true,
      machine: { select: { code: true, name: true } }, workCenter: { select: { code: true, name: true } },
    },
  });

  // Coverage: machine-shifts the calendar expected up to yesterday (since each shift was set up) that have a log.
  // Only shifts that have ended by now count, on both sides: until 06:00 yesterday's 22:00-06:00 night shift
  // is still running, so it is not missing yet (and an early log for it does not count either).
  let coverage: { expectedSlots: number; loggedSlots: number } | null = null;
  const yesterday = addDays(todayISO(new Date(now)), -1);
  const coverTo = to < yesterday ? to : yesterday;
  const coverShifts = shiftRows
    .filter((s) => s.isActive && (!filters.shiftId || s.id === filters.shiftId))
    .map((s) => ({ ...s, activeFrom: s.createdAt.getTime() }));
  if (coverTo >= from && coverShifts.length) {
    const machinesInScope = await db.machine.findMany({
      where: { status: "ACTIVE", ...(filters.machineId ? { id: filters.machineId } : {}), ...(filters.workCenterId ? { workCenterId: filters.workCenterId } : {}) },
      select: { id: true, workCenterId: true },
    });
    if (machinesInScope.length) {
      const machineWc = new Map(machinesInScope.map((m) => [m.id, m.workCenterId]));
      const shiftById = new Map(coverShifts.map((s) => [s.id, s]));
      const logged = new Set<string>();
      for (const l of logs) {
        const day = storedDay(l.date);
        if (!l.machineId || !l.shiftId || day > coverTo) continue;
        const s = shiftById.get(l.shiftId);
        if (!s || !machineWc.has(l.machineId) || !slotExpected(s, day, holidaySet, now) || !shiftAppliesTo(s, machineWc.get(l.machineId))) continue;
        logged.add(`${l.machineId}|${day}|${l.shiftId}`);
      }
      coverage = {
        expectedSlots: expectedShiftSlots({ days: dayList(from, coverTo), holidays: holidaySet, machines: machinesInScope, shifts: coverShifts, endedBy: now }),
        loggedSlots: logged.size,
      };
    }
  }

  return buildOeeReport({
    from,
    to,
    now,
    logs: logs.map((l) => ({
      id: l.id, day: storedDay(l.date),
      shiftId: l.shiftId, shiftLabel: label(l.shift),
      machineId: l.machineId, machineLabel: label(l.machine),
      workCenterId: l.workCenterId, workCenterLabel: label(l.workCenter),
      plannedMinutes: l.plannedMinutes, runMinutes: l.runMinutes, idealCycleSeconds: Number(l.idealCycleSeconds),
      totalQty: Number(l.totalQty), goodQty: Number(l.goodQty),
    })),
    stops: stops.map((s) => ({
      id: s.id, start: s.startAt.getTime(), end: s.endAt?.getTime() ?? null, category: s.category, isPlanned: s.isPlanned, reason: s.reason,
      machineId: s.machineId, machineLabel: label(s.machine), workCenterId: s.workCenterId, workCenterLabel: label(s.workCenter),
    })),
    coverage,
    shiftWindows,
    shiftWorkCenters,
    shiftFilterKey: filters.shiftId ? `s${filters.shiftId}` : null,
  });
}

export async function oeeReportResponse(sp: URLSearchParams): Promise<Response> {
  return handle(async () => {
    const filters = parseOeeFilters({
      from: sp.get("from"), to: sp.get("to"), machineId: sp.get("machineId"), workCenterId: sp.get("workCenterId"), shiftId: sp.get("shiftId"),
    }, { strict: true });
    return ok({ filters, ...(await loadOeeReport(filters)) });
  });
}

/* ═════════════════════════ Machine status ═════════════════════════ */

export type MachineState = {
  state: "RUNNING" | "DOWN" | "PLANNED_STOP" | "RETIRED";
  downtimeId: number | null;
  since: string | null;
  category: string | null;
  reason: string | null;
  /** The open stop is recorded on the machine's whole work centre. */
  viaWorkCenter: boolean;
};

/** Running / down state of every machine from its open stoppages (its own, or its work centre's). */
export async function machineStates(db: DbClient = prisma): Promise<Record<number, MachineState>> {
  const [machines, open] = await Promise.all([
    db.machine.findMany({ select: { id: true, status: true, workCenterId: true } }),
    db.machineDowntime.findMany({
      where: { endAt: null },
      orderBy: { startAt: "asc" },
      select: { id: true, machineId: true, workCenterId: true, startAt: true, category: true, isPlanned: true, reason: true },
    }),
  ]);
  const out: Record<number, MachineState> = {};
  for (const m of machines) {
    if (m.status === "RETIRED") {
      out[m.id] = { state: "RETIRED", downtimeId: null, since: null, category: null, reason: null, viaWorkCenter: false };
      continue;
    }
    const own = open.filter((d) => d.machineId === m.id);
    const centre = m.workCenterId ? open.filter((d) => d.machineId === null && d.workCenterId === m.workCenterId) : [];
    // An unplanned stop outranks a planned one; the machine's own record outranks its work centre's.
    const pick = own.find((d) => !d.isPlanned) ?? centre.find((d) => !d.isPlanned) ?? own[0] ?? centre[0];
    out[m.id] = pick
      ? {
        state: pick.isPlanned ? "PLANNED_STOP" : "DOWN",
        downtimeId: pick.id,
        since: pick.startAt.toISOString(),
        category: pick.category,
        reason: pick.reason,
        viaWorkCenter: pick.machineId === null,
      }
      : { state: "RUNNING", downtimeId: null, since: null, category: null, reason: null, viaWorkCenter: false };
  }
  return out;
}

const machineWcSchema = z.object({ workCenterId: idRef });

/** Assign a machine to a work centre (or clear it). */
export async function setMachineWorkCenter(rawId: string | number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  return handle(async () => {
    const id = requireRecordId(rawId);
    const d = parseBody(machineWcSchema, body);
    if (d.workCenterId === undefined) throw new HttpError("Pick a work centre, or send null to clear it", 422);
    await prisma.$transaction(async (tx) => {
      const m = await tx.machine.findUnique({ where: { id }, select: { id: true } });
      if (!m) throw new HttpError("Machine not found", 404);
      if (d.workCenterId) {
        const wc = await tx.workCenter.findUnique({ where: { id: d.workCenterId }, select: { isActive: true, code: true } });
        if (!wc) throw new HttpError("Work centre not found", 422);
        if (!wc.isActive) throw new HttpError(`Work centre ${wc.code} is inactive`, 422);
      }
      await tx.machine.update({ where: { id }, data: { workCenterId: d.workCenterId } });
      await audit(user.email, "UPDATE", "Machine", id, tx);
    });
    return ok({ id, workCenterId: d.workCenterId });
  });
}

/* ═════════════════════════ Page data (server components) ═════════════════════════ */

const refLabel = (r: { code: string; name: string }) => `${r.code} · ${r.name}`;

/** Machines that can take new entries (not retired), with their work centre and live state. */
export async function machineOptions(db: DbClient = prisma) {
  const [rows, states] = await Promise.all([
    db.machine.findMany({
      where: { status: "ACTIVE" },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, workCenterId: true, workCenter: { select: { code: true } } },
    }),
    machineStates(db),
  ]);
  return rows.map((m) => ({
    id: m.id, code: m.code, name: m.name, workCenterId: m.workCenterId, workCenterCode: m.workCenter?.code ?? null,
    state: states[m.id]?.state ?? ("RUNNING" as const),
  }));
}

export async function workCenterOptions(db: DbClient = prisma, opts: { activeOnly?: boolean } = {}) {
  const rows = await db.workCenter.findMany({
    where: opts.activeOnly ? { isActive: true } : {},
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, isActive: true },
  });
  return rows.map((w) => ({ id: w.id, label: refLabel(w), isActive: w.isActive }));
}

/** Jobcards the user may book a stoppage or production against, newest first, with their operations. */
export async function jobcardOptions(user: SessionUser, db: DbClient = prisma, keepIds: number[] = []) {
  const recent = new Date(Date.now() - 14 * DAY_MS);
  const where = await jobcardPickerWhere(user, db);
  const rows = await db.jobcard.findMany({
    where: {
      OR: [
        { AND: [where, { OR: [{ status: { in: ["DRAFT", "IN_PROGRESS", "ON_HOLD"] } }, { status: "COMPLETED", completedAt: { gte: recent } }] }] },
        ...(keepIds.length ? [{ id: { in: keepIds } }] : []),
      ],
    },
    orderBy: { id: "desc" },
    take: 200,
    select: {
      id: true, number: true, itemDescription: true, status: true,
      operations: { orderBy: { sequence: "asc" }, select: { id: true, sequence: true, processName: true } },
    },
  });
  return rows.map((j) => ({
    id: j.id,
    label: `${j.number} · ${j.itemDescription}${j.status === "IN_PROGRESS" ? "" : ` (${j.status.replace(/_/g, " ").toLowerCase()})`}`,
    operations: j.operations.map((o) => ({ id: o.id, label: `${o.sequence} · ${o.processName}` })),
  }));
}

/** Active internal users, for "reported by" and "operator" pickers. */
export async function peopleOptions(db: DbClient = prisma, roles?: SessionUser["role"][]) {
  const rows = await db.user.findMany({
    where: { isActive: true, role: roles ? { in: roles } : { not: "VENDOR" } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, role: true },
  });
  return rows.map((u) => ({ id: u.id, label: u.name }));
}

/**
 * The shift running now (IST), with the business day it belongs to — a night shift that started
 * yesterday evening is still yesterday's shift after midnight. Null when no active shift is on.
 */
export function currentShift<T extends { id: number; startTime: string; endTime: string; daysMask: string; isActive: boolean }>(
  shifts: T[],
  now = Date.now(),
): { shift: T; day: string } | null {
  const today = todayISO(new Date(now));
  for (const day of [today, addDays(today, -1)]) {
    for (const s of shifts) {
      if (!s.isActive || !isWorkingDay(s.daysMask, day)) continue;
      const w = shiftWindow(day, s);
      if (now >= w.start && now < w.end) return { shift: s, day };
    }
  }
  return null;
}

/** Whether the user may correct or delete an entry (the row rule of assertOperatorMayChange, for the UI). */
export function canChangeEntry(user: SessionUser, ownerId: number | null, createdAt: Date, now = Date.now()): boolean {
  if (!can(user.role, "downtime", "write")) return false;
  if (user.role !== "OPERATOR") return true;
  return ownerId === user.id && now - createdAt.getTime() <= OPERATOR_EDIT_WINDOW_MS;
}
