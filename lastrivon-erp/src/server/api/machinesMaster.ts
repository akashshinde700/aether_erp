import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, errorResponse, HttpError, ok, posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { auditMasterUpdate } from "./masterAudit";
import { machineStates, type MachineState } from "./oee";
import { machineAvailability, type MachineAvailability } from "./planner";

/*
 * Round 3 · C7 machinesMaster: the machine master (machine number, type, make / model / serial no.,
 * capacity, machine-hour rate, installation date, department and work centre).
 *
 *   POST /machines        create   machines write   (masters.ts createMaster "machines" → createMachine)
 *   PUT  /machines/:id    edit     machines write   (rule in ext/machinesMaster.ts; masters.ts updateMaster → updateMachine)
 *   GET  /machines/:id    master fields + live state + planner availability   machines read
 *
 * Maintenance is not a machine status. "Start maintenance" opens a round-2 PLANNED_MAINTENANCE
 * MachineDowntime (POST /downtime {machineId, category, isPlanned: true, reason}) and "Maintenance
 * done" closes it (POST /downtime/:id/close). oee.ts machineStates() then reads PLANNED_STOP and the
 * A7 planner (machineAvailability / scheduleJobcards / manual plan) refuses the machine.
 * ACTIVE / RETIRED stays with POST /machines/:id/retire | activate (actions.ts).
 */

/** Suggested machine types (free text is allowed; the form offers these as a datalist). */
export const MACHINE_TYPES = [
  "CNC machine",
  "CNC turning centre",
  "Lathe",
  "Milling machine",
  "Drilling machine",
  "Grinding machine",
  "Welding station",
  "Painting unit",
  "Press",
  "Bending machine",
  "Shearing machine",
  "Cutting machine (laser / plasma)",
  "Saw",
  "Inspection / testing",
  "Other",
] as const;

export const MACHINE_LIMITS = { code: 30, name: 120, machineType: 60, make: 80, model: 80, serialNo: 80, capacity: 120, notes: 2000 } as const;
/** Highest machine-hour rate accepted (₹ per hour). */
export const MAX_HOUR_RATE = 1_000_000;
/** Earliest installation date accepted. */
export const EARLIEST_INSTALL_DAY = "1950-01-01";
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._/-]*$/;

const LABELS: Record<string, string> = {
  code: "Code", name: "Machine name", machineType: "Machine type", make: "Make", model: "Model", serialNo: "Serial no.",
  capacity: "Capacity", hourRate: "Machine-hour rate", installedOn: "Installed on", departmentId: "Department",
  workCenterId: "Work centre", notes: "Notes",
};

/* ───────── input ───────── */

/** undefined = not sent (keep), null = cleared, string = the trimmed value. */
const optText = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null ? null : String(v).trim() || null))
  .refine((v) => v === undefined || v === null || v.length <= max, `must be at most ${max} characters`);

/** undefined = not sent, null = cleared, number = a record id. */
const optId = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || (typeof v === "string" && v.trim() === "") ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "must be a valid record id");

const optRate = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || (typeof v === "string" && v.trim() === "") ? null : Number(v)))
  .refine((v) => v === undefined || v === null || Number.isFinite(v), "must be a number")
  .refine((v) => v === undefined || v === null || v >= 0, "cannot be negative")
  .refine((v) => v === undefined || v === null || v <= MAX_HOUR_RATE, `cannot be more than ₹${MAX_HOUR_RATE.toLocaleString("en-IN")} per hour`);

const optDay = z.union([z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v.trim() === "" ? null : dayKeyOf(v.trim())))
  .refine((v) => v === undefined || v === null || isIsoDay(v), "must be a date (YYYY-MM-DD)");

/** A suggested type typed in another case keeps the suggestion's spelling, so the list's Type filter has one entry. */
const optType = optText(MACHINE_LIMITS.machineType)
  .transform((v) => (typeof v === "string" ? MACHINE_TYPES.find((t) => t.toLowerCase() === v.toLowerCase()) ?? v : v));

const machineSchema = z.object({
  code: optText(MACHINE_LIMITS.code),
  name: optText(MACHINE_LIMITS.name),
  machineType: optType,
  make: optText(MACHINE_LIMITS.make),
  model: optText(MACHINE_LIMITS.model),
  serialNo: optText(MACHINE_LIMITS.serialNo),
  capacity: optText(MACHINE_LIMITS.capacity),
  hourRate: optRate,
  installedOn: optDay,
  departmentId: optId,
  workCenterId: optId,
  notes: optText(MACHINE_LIMITS.notes),
});

export type MachineInput = z.output<typeof machineSchema>;

function isIsoDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * The calendar day of an installation date: "YYYY-MM-DD" as sent, or a full ISO date-time (an API
 * client) read as its IST day. Anything else is returned unchanged so isIsoDay refuses it, instead of
 * cutting it to 10 characters (which took "2024-03-15xyz" and read a UTC timestamp as the UTC day).
 */
function dayKeyOf(v: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return todayISO(d);
  }
  return v;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** zod-validate a machine body; the first problem becomes a 422 that names the field. */
export function parseMachineInput(body: Record<string, unknown>): MachineInput {
  if (body.status !== undefined) {
    throw new HttpError("The machine status changes only through Retire / Activate", 422);
  }
  const res = machineSchema.safeParse(body);
  if (res.success) return res.data;
  const issue = res.error.issues[0];
  const key = String(issue?.path?.[0] ?? "");
  const label = LABELS[key] ?? "Request";
  const message = issue?.message ?? "";
  throw new HttpError(/^(must|cannot)\b/.test(message) ? `${label} ${message}` : `${label} is invalid`, 422);
}

/** Installation date: a real day, not before 1950 and not after today (IST). Stored as UTC midnight. */
function installDate(day: string, now: Date): Date {
  if (day < EARLIEST_INSTALL_DAY) throw new HttpError("Installed on cannot be before 1950", 422);
  if (day > todayISO(now)) throw new HttpError("Installed on cannot be in the future", 422);
  return new Date(`${day}T00:00:00.000Z`);
}

/* ───────── reference checks ───────── */

async function assertCodeFree(db: DbClient, code: string, exceptId?: number): Promise<void> {
  if (!CODE_PATTERN.test(code)) {
    throw new HttpError("Code may use letters, digits, spaces and . _ / - and must start with a letter or digit", 422);
  }
  const wanted = code.toUpperCase();
  const rows = await db.machine.findMany({ select: { id: true, code: true, name: true } });
  const clash = rows.find((m) => m.id !== exceptId && m.code.toUpperCase() === wanted);
  if (clash) throw new HttpError(`Machine code ${clash.code} is already used by ${clash.name}`, 409);
}

/** Next free MC-NN code for a machine created without one. */
async function nextMachineCode(db: DbClient): Promise<string> {
  const rows = await db.machine.findMany({ select: { code: true } });
  let max = 0;
  for (const r of rows) {
    // Any length: a cap (it was 6 digits) made MC-999999 propose MC-1000000 again and again (409).
    const m = /^MC-(\d+)$/i.exec(r.code);
    const n = m ? Number(m[1]) : 0;
    if (Number.isSafeInteger(n)) max = Math.max(max, n);
  }
  return `MC-${String(max + 1).padStart(2, "0")}`;
}

async function assertDepartment(db: DbClient, id: number): Promise<void> {
  const d = await db.department.findUnique({ where: { id }, select: { name: true, isActive: true } });
  if (!d) throw new HttpError("Department not found", 422);
  if (!d.isActive) throw new HttpError(`Department ${d.name} is inactive`, 422);
}

/** The work centre a machine is put into must exist and be active (same rule as POST /machines/:id/work-center). */
async function assertWorkCenter(db: DbClient, id: number): Promise<void> {
  const w = await db.workCenter.findUnique({ where: { id }, select: { code: true, isActive: true } });
  if (!w) throw new HttpError("Work centre not found", 422);
  if (!w.isActive) throw new HttpError(`Work centre ${w.code} is inactive`, 422);
}

/* ───────── audit snapshot ───────── */

const SNAP_INCLUDE = { workCenter: { select: { code: true, name: true } } } satisfies Prisma.MachineInclude;
type SnapRow = Prisma.MachineGetPayload<{ include: typeof SNAP_INCLUDE }>;

/** Fields recorded in the machine's audit diff. The work centre is kept as its "code · name" label. */
export const MACHINE_AUDIT_KEYS = [
  "code", "name", "machineType", "make", "model", "serialNo", "capacity", "hourRate", "installedOn", "departmentId", "workCentre", "notes",
] as const;

function snapshot(m: SnapRow) {
  return {
    code: m.code,
    name: m.name,
    machineType: m.machineType,
    make: m.make,
    model: m.model,
    serialNo: m.serialNo,
    capacity: m.capacity,
    hourRate: m.hourRate === null ? null : Number(m.hourRate),
    installedOn: m.installedOn ? m.installedOn.toISOString() : null,
    departmentId: m.departmentId,
    workCentre: m.workCenter ? `${m.workCenter.code} · ${m.workCenter.name}` : null,
    notes: m.notes,
  };
}

const TEXT_KEYS = ["machineType", "make", "model", "serialNo", "capacity", "notes"] as const;

/** Text fields a PUT may send back unchanged (a client that posts the whole form). */
const STORED_TEXT_KEYS = ["code", "name", ...TEXT_KEYS] as const;
type StoredText = Record<(typeof STORED_TEXT_KEYS)[number], string | null>;

/**
 * The body without the text fields that equal the stored value (trimmed; blank = not set). Like the
 * code pattern and the department / work-centre checks, the limits apply to what changes, so a value
 * saved before round 3 (a longer name or notes, a code outside today's pattern) never blocks an edit.
 */
function withoutUnchangedText(body: Record<string, unknown>, stored: StoredText): Record<string, unknown> {
  const out = { ...body };
  for (const key of STORED_TEXT_KEYS) {
    const v = out[key];
    if ((typeof v === "string" || typeof v === "number") && String(v).trim() === (stored[key] ?? "").trim()) delete out[key];
  }
  return out;
}

/* ───────── create / update ───────── */

/** POST /machines. Code is optional (next MC-NN); status starts ACTIVE. */
export async function createMachine(body: Record<string, unknown>, user: SessionUser, now: Date = new Date()): Promise<Response> {
  try {
    const d = parseMachineInput(body);
    if (!d.name) throw new HttpError("Machine name is required", 422);
    const installedOn = d.installedOn ? installDate(d.installedOn, now) : null;
    const row = await prisma.$transaction(async (tx) => {
      const code = d.code ?? (await nextMachineCode(tx));
      await assertCodeFree(tx, code);
      if (d.departmentId) await assertDepartment(tx, d.departmentId);
      if (d.workCenterId) await assertWorkCenter(tx, d.workCenterId);
      const created = await tx.machine.create({
        data: {
          code,
          name: d.name!,
          status: "ACTIVE",
          machineType: d.machineType ?? null,
          make: d.make ?? null,
          model: d.model ?? null,
          serialNo: d.serialNo ?? null,
          capacity: d.capacity ?? null,
          hourRate: d.hourRate === undefined || d.hourRate === null ? null : r2(d.hourRate),
          installedOn,
          departmentId: d.departmentId ?? null,
          workCenterId: d.workCenterId ?? null,
          notes: d.notes ?? null,
        },
        include: SNAP_INCLUDE,
      });
      const fields = Object.fromEntries(Object.entries(snapshot(created)).filter(([, v]) => v !== null));
      await audit(user.email, "CREATE", "Machine", created.id, tx, { userId: user.id, details: fields });
      return created;
    });
    return ok({ id: row.id, code: row.code });
  } catch (err) {
    return errorResponse(err);
  }
}

/**
 * PUT /machines/:id. Only the fields sent change; "" or null clears an optional field. The work
 * centre and department are checked only when they change, so a machine that sits in a centre that
 * was deactivated later can still be edited; text sent back unchanged is not re-validated either
 * (withoutUnchangedText). Audited with a field diff (UPDATE Machine).
 */
export async function updateMachine(rawId: string | number, body: Record<string, unknown>, user: SessionUser, now: Date = new Date()): Promise<Response> {
  try {
    const id = posInt(rawId);
    if (!id) throw new HttpError("Invalid machine id", 400);
    const stored = await prisma.machine.findUnique({
      where: { id },
      select: { code: true, name: true, machineType: true, make: true, model: true, serialNo: true, capacity: true, notes: true },
    });
    if (!stored) throw new HttpError("Machine not found", 404);
    const d = parseMachineInput(withoutUnchangedText(body, stored));
    const { code, name } = d;
    if (name === null) throw new HttpError("Machine name cannot be empty", 422);
    if (code === null) throw new HttpError("Code cannot be empty", 422);
    const installedOn = d.installedOn === undefined ? undefined : d.installedOn === null ? null : installDate(d.installedOn, now);
    const result = await prisma.$transaction(async (tx) => {
      const before = await tx.machine.findUnique({ where: { id }, include: SNAP_INCLUDE });
      if (!before) throw new HttpError("Machine not found", 404);
      const data: Prisma.MachineUncheckedUpdateInput = {};
      if (code !== undefined && code !== before.code) {
        await assertCodeFree(tx, code, id);
        data.code = code;
      }
      if (name !== undefined && name !== before.name) data.name = name;
      for (const key of TEXT_KEYS) {
        const v = d[key];
        if (v !== undefined && v !== before[key]) data[key] = v;
      }
      if (d.hourRate !== undefined) {
        const next = d.hourRate === null ? null : r2(d.hourRate);
        if (next !== (before.hourRate === null ? null : Number(before.hourRate))) data.hourRate = next;
      }
      if (installedOn !== undefined && (installedOn?.getTime() ?? null) !== (before.installedOn?.getTime() ?? null)) data.installedOn = installedOn;
      if (d.departmentId !== undefined && d.departmentId !== before.departmentId) {
        if (d.departmentId) await assertDepartment(tx, d.departmentId);
        data.departmentId = d.departmentId;
      }
      if (d.workCenterId !== undefined && d.workCenterId !== before.workCenterId) {
        if (d.workCenterId) await assertWorkCenter(tx, d.workCenterId);
        data.workCenterId = d.workCenterId;
      }
      const after = Object.keys(data).length ? await tx.machine.update({ where: { id }, data, include: SNAP_INCLUDE }) : before;
      const diff = await auditMasterUpdate(tx, user, "Machine", id, snapshot(before), snapshot(after), MACHINE_AUDIT_KEYS);
      return { id, code: after.code, changed: Object.keys(diff) };
    });
    return ok(result);
  } catch (err) {
    return errorResponse(err);
  }
}

/* ───────── state (round-2 OEE) and detail ───────── */

/** The round-2 machine state, with planned maintenance told apart from other planned stops. */
export type MachineStateKey = "RUNNING" | "DOWN" | "MAINTENANCE" | "PLANNED_STOP" | "RETIRED";

export const MACHINE_STATE_LABEL: Record<MachineStateKey, string> = {
  RUNNING: "Running",
  DOWN: "Down",
  MAINTENANCE: "Under maintenance",
  PLANNED_STOP: "Other planned stop",
  RETIRED: "Retired",
};

export function machineStateKey(st: Pick<MachineState, "state" | "category">): MachineStateKey {
  if (st.state === "PLANNED_STOP" && st.category === "PLANNED_MAINTENANCE") return "MAINTENANCE";
  return st.state;
}

/** The machine's own open PLANNED_MAINTENANCE stoppage (the one "Maintenance done" closes), if any. */
export async function openMaintenanceOf(machineId: number, db: DbClient = prisma) {
  return db.machineDowntime.findFirst({
    where: { machineId, endAt: null, category: "PLANNED_MAINTENANCE" },
    orderBy: { startAt: "asc" },
    select: { id: true, startAt: true, reason: true, reportedBy: { select: { name: true } } },
  });
}

export type MachineDetail = {
  id: number;
  code: string;
  name: string;
  status: string;
  machineType: string | null;
  make: string | null;
  model: string | null;
  serialNo: string | null;
  capacity: string | null;
  hourRate: number | null;
  installedOn: string | null;
  notes: string | null;
  department: { id: number; name: string } | null;
  workCenter: { id: number; code: string; name: string; isActive: boolean; costPerHour: number } | null;
  /** The rate job costing applies (see effectiveHourRate). */
  costRate: EffectiveHourRate;
  state: MachineState & { key: MachineStateKey; label: string };
  maintenance: { downtimeId: number; since: string; reason: string | null; reportedBy: string | null } | null;
  availability: MachineAvailability;
};

export type EffectiveHourRate = { perHour: number | null; source: "MACHINE" | "WORK_CENTRE" | null };

/**
 * The hourly rate job costing uses for machine time (plan C2): the machine-hour rate when set (0 included),
 * else the work centre's cost per hour when it is above 0, else none.
 */
export function effectiveHourRate(hourRate: number | null, workCenterCostPerHour: number | null): EffectiveHourRate {
  if (hourRate !== null && Number.isFinite(hourRate)) return { perHour: hourRate, source: "MACHINE" };
  if (workCenterCostPerHour !== null && workCenterCostPerHour > 0) return { perHour: workCenterCostPerHour, source: "WORK_CENTRE" };
  return { perHour: null, source: null };
}

/** Master fields, live state (oee.ts) and the planner's availability (planner.ts) of one machine; null when missing. */
export async function machineDetail(id: number, db: DbClient = prisma, now: number = Date.now()): Promise<MachineDetail | null> {
  const m = await db.machine.findUnique({
    where: { id },
    include: {
      department: { select: { id: true, name: true } },
      workCenter: { select: { id: true, code: true, name: true, isActive: true, costPerHour: true } },
    },
  });
  if (!m) return null;
  const [states, availability, maintenance] = await Promise.all([machineStates(db), machineAvailability(id, db, now), openMaintenanceOf(id, db)]);
  const st: MachineState = states[id] ?? { state: m.status === "RETIRED" ? "RETIRED" : "RUNNING", downtimeId: null, since: null, category: null, reason: null, viaWorkCenter: false };
  const key = machineStateKey(st);
  const hourRate = m.hourRate === null ? null : Number(m.hourRate);
  const workCenter = m.workCenter ? { ...m.workCenter, costPerHour: Number(m.workCenter.costPerHour) } : null;
  return {
    id: m.id,
    code: m.code,
    name: m.name,
    status: m.status,
    machineType: m.machineType,
    make: m.make,
    model: m.model,
    serialNo: m.serialNo,
    capacity: m.capacity,
    hourRate,
    installedOn: m.installedOn ? m.installedOn.toISOString().slice(0, 10) : null,
    notes: m.notes,
    department: m.department,
    workCenter,
    costRate: effectiveHourRate(hourRate, workCenter?.costPerHour ?? null),
    state: { ...st, key, label: MACHINE_STATE_LABEL[key] },
    maintenance: maintenance
      ? { downtimeId: maintenance.id, since: maintenance.startAt.toISOString(), reason: maintenance.reason, reportedBy: maintenance.reportedBy?.name ?? null }
      : null,
    availability,
  };
}

/** GET /machines/:id (machines read; machines have no row scope, like the list). */
export async function getMachine(rawId: string | number): Promise<Response> {
  try {
    const id = posInt(rawId);
    if (!id) throw new HttpError("Invalid machine id", 400);
    const detail = await machineDetail(id);
    if (!detail) throw new HttpError("Machine not found", 404);
    return ok(detail);
  } catch (err) {
    return errorResponse(err);
  }
}

/* ───────── form options (server pages) ───────── */

export type MachineFormOption = { id: number; label: string; isActive: boolean };

/** Departments and work centres for the machine form: the active ones, plus the machine's current ones. */
export async function machineFormOptions(current: { departmentId: number | null; workCenterId: number | null } | null = null, db: DbClient = prisma) {
  const [departments, workCenters] = await Promise.all([
    db.department.findMany({
      where: { OR: [{ isActive: true }, ...(current?.departmentId ? [{ id: current.departmentId }] : [])] },
      orderBy: { name: "asc" },
      select: { id: true, name: true, isActive: true },
    }),
    db.workCenter.findMany({
      where: { OR: [{ isActive: true }, ...(current?.workCenterId ? [{ id: current.workCenterId }] : [])] },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, isActive: true },
    }),
  ]);
  return {
    departments: departments.map((d): MachineFormOption => ({ id: d.id, label: d.name, isActive: d.isActive })),
    workCenters: workCenters.map((w): MachineFormOption => ({ id: w.id, label: `${w.code} · ${w.name}`, isActive: w.isActive })),
  };
}
