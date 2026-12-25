import type { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, ok, posInt } from "@/lib/api";
import { APPROVAL_STAGES, compareByStage, isProcessStage, stageLabel } from "@/lib/processStages";

/** Process master row as the API and pages return it (Decimal → number). */
export type ProcessRow = {
  id: number;
  code: string;
  name: string;
  description: string | null;
  departmentId: number | null;
  department: { id: number; name: string; code: string } | null;
  stage: string | null;
  stageLabel: string;
  requiresApproval: boolean;
  sequence: number;
  standardHours: number | null;
  isActive: boolean;
};

const PROCESS_INCLUDE = { department: { select: { id: true, name: true, code: true } } } as const;

type ProcessWithDepartment = Prisma.ProcessGetPayload<{ include: typeof PROCESS_INCLUDE }>;

export function toProcessRow(row: ProcessWithDepartment): ProcessRow {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    departmentId: row.departmentId,
    department: row.department,
    stage: row.stage,
    stageLabel: stageLabel(row.stage),
    requiresApproval: row.requiresApproval,
    sequence: row.sequence,
    standardHours: row.standardHours === null ? null : Number(row.standardHours),
    isActive: row.isActive,
  };
}

/** Department name → workflow stage → sequence → name (the order every picker uses). */
export function sortProcesses<T extends { department: { name: string } | null; stage: string | null; sequence: number; name: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const deptA = a.department?.name ?? "\uffff";
    const deptB = b.department?.name ?? "\uffff";
    return deptA.localeCompare(deptB) || compareByStage(a, b);
  });
}

/** Load the process master (optionally filtered) in picker order. */
export async function loadProcesses(filter: { departmentId?: number | null; activeOnly?: boolean } = {}): Promise<ProcessRow[]> {
  const where: Prisma.ProcessWhereInput = {};
  if (filter.activeOnly) where.isActive = true;
  if (filter.departmentId) where.OR = [{ departmentId: filter.departmentId }, { departmentId: null }];
  const rows = await prisma.process.findMany({ where, include: PROCESS_INCLUDE });
  return sortProcesses(rows.map(toProcessRow));
}

export async function listProcesses(req: NextRequest, user: SessionUser): Promise<Response> {
  void user;
  const sp = req.nextUrl.searchParams;
  const departmentId = posInt(sp.get("departmentId"));
  const active = sp.get("active");
  let rows = await loadProcesses({ departmentId, activeOnly: active === "1" || active === "true" });
  const stage = sp.get("stage");
  if (stage) rows = rows.filter((row) => row.stage === stage);
  const q = (sp.get("q") ?? "").trim().toLowerCase();
  if (q) rows = rows.filter((row) => `${row.code} ${row.name} ${row.description ?? ""}`.toLowerCase().includes(q));
  return ok(rows);
}

function boolOf(value: unknown): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === true || value === "true" || value === "1" || value === 1 || value === "on" || value === "yes") return true;
  if (value === false || value === "false" || value === "0" || value === 0 || value === "off" || value === "no") return false;
  throw new HttpError("Yes/no fields must be true or false", 422);
}

function textOf(value: unknown, label: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" && typeof value !== "number") throw new HttpError(`${label} must be text`, 422);
  const text = String(value).trim();
  if (text.length > max) throw new HttpError(`${label} is limited to ${max} characters`, 422);
  return text || null;
}

type ProcessInput = {
  code?: string;
  name?: string;
  description?: string | null;
  departmentId?: number | null;
  stage?: string | null;
  requiresApproval?: boolean;
  sequence?: number;
  standardHours?: number | null;
  isActive?: boolean;
};

/** Validate a create/update payload. `partial` allows omitted fields (update). */
export async function parseProcessInput(body: Record<string, unknown>, partial: boolean): Promise<ProcessInput> {
  const out: ProcessInput = {};
  const code = textOf(body.code, "Code", 24);
  if (code) {
    const normalized = code.toUpperCase().replace(/\s+/g, "-");
    if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(normalized)) {
      throw new HttpError("Code may contain letters, digits, - and _ only (e.g. CNC-TURN)", 422);
    }
    out.code = normalized;
  } else if (code === null && partial) {
    // On create a blank code is generated from the name (createProcess); an update cannot blank it.
    throw new HttpError("Code is required", 422);
  }
  const name = textOf(body.name, "Process name", 80);
  if (name !== undefined) {
    if (!name) throw new HttpError("Process name is required", 422);
    out.name = name;
  } else if (!partial) {
    throw new HttpError("Process name is required", 422);
  }
  const description = textOf(body.description, "Description", 500);
  if (description !== undefined) out.description = description;

  if (body.departmentId !== undefined) {
    if (body.departmentId === null || body.departmentId === "") {
      out.departmentId = null;
    } else {
      const departmentId = posInt(body.departmentId);
      if (!departmentId) throw new HttpError("Choose a valid department", 422);
      const department = await prisma.department.findUnique({ where: { id: departmentId }, select: { isActive: true } });
      if (!department?.isActive) throw new HttpError("Choose an active department", 422);
      out.departmentId = departmentId;
    }
  }
  if (body.stage !== undefined) {
    if (body.stage === null || body.stage === "") out.stage = null;
    else if (isProcessStage(body.stage)) out.stage = body.stage;
    else throw new HttpError("Choose one of the 17 workflow stages", 422);
  }
  const requiresApproval = boolOf(body.requiresApproval);
  if (requiresApproval !== undefined) out.requiresApproval = requiresApproval;
  else if (!partial && out.stage && APPROVAL_STAGES.includes(out.stage)) out.requiresApproval = true;

  if (body.sequence !== undefined && body.sequence !== "" && body.sequence !== null) {
    const sequence = Number(body.sequence);
    if (!Number.isInteger(sequence) || sequence < 0 || sequence > 9999) throw new HttpError("Sequence must be a whole number from 0 to 9999", 422);
    out.sequence = sequence;
  }
  if (body.standardHours !== undefined) {
    if (body.standardHours === null || body.standardHours === "") {
      out.standardHours = null;
    } else {
      const hours = Number(body.standardHours);
      if (!Number.isFinite(hours) || hours < 0 || hours > 1000) throw new HttpError("Standard hours must be between 0 and 1000", 422);
      out.standardHours = Math.round(hours * 100) / 100;
    }
  }
  const isActive = boolOf(body.isActive);
  if (isActive !== undefined) out.isActive = isActive;
  return out;
}

/** A free process code derived from the name, e.g. "CNC Turning" → CNC-TURNING (then -2, -3 …). */
async function generatedProcessCode(name: string): Promise<string> {
  const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 18) || "PRC";
  for (let n = 1; n < 500; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const taken = await prisma.process.findUnique({ where: { code: candidate }, select: { id: true } });
    if (!taken) return candidate;
  }
  return `PRC-${Date.now().toString(36).toUpperCase()}`;
}

export async function createProcess(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = await parseProcessInput(body, false);
  if (input.code) {
    const clash = await prisma.process.findUnique({ where: { code: input.code }, select: { id: true } });
    if (clash) return bad(`Process code ${input.code} already exists`, 409);
  }
  const code = input.code ?? await generatedProcessCode(input.name!);
  const created = await prisma.process.create({
    data: {
      code,
      name: input.name!,
      description: input.description ?? null,
      departmentId: input.departmentId ?? null,
      stage: input.stage ?? null,
      requiresApproval: input.requiresApproval ?? false,
      sequence: input.sequence ?? 0,
      standardHours: input.standardHours ?? null,
      isActive: input.isActive ?? true,
    },
    include: PROCESS_INCLUDE,
  });
  await audit(user.email, "CREATE", "Process", created.id);
  return ok({ id: created.id, process: toProcessRow(created) }, 201);
}

export async function updateProcess(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!id) return bad("Invalid process id");
  const existing = await prisma.process.findUnique({ where: { id }, select: { id: true, code: true } });
  if (!existing) return bad("Process not found", 404);
  const input = await parseProcessInput(body, true);
  if (input.code && input.code !== existing.code) {
    const clash = await prisma.process.findUnique({ where: { code: input.code }, select: { id: true } });
    if (clash) return bad(`Process code ${input.code} already exists`, 409);
  }
  if (!Object.keys(input).length) return bad("Nothing to update");
  const updated = await prisma.process.update({ where: { id }, data: input, include: PROCESS_INCLUDE });
  await audit(user.email, "UPDATE", "Process", id);
  return ok({ id, process: toProcessRow(updated) });
}

export async function getProcess(id: number): Promise<Response> {
  if (!id) return bad("Invalid process id");
  const row = await prisma.process.findUnique({ where: { id }, include: PROCESS_INCLUDE });
  if (!row) return bad("Process not found", 404);
  return ok(toProcessRow(row));
}
