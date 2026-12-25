import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, bad, dateOf, HttpError, ok, posInt } from "@/lib/api";
import { todayISO } from "@/lib/format";
import { nextNumber } from "@/lib/numbering";
import { notifyRoles, notifyUsers } from "@/lib/notify";
import { can } from "@/lib/permissions";
import { isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser } from "@/lib/scoping";
import { parseBody, qcVerdictSchema } from "@/lib/validation";
import {
  MAX_PARAMETERS, MAX_SAMPLES, NCR_DISPOSITIONS, NCR_SOURCES, PARAM_KINDS, QUALITY_STAGES, SAMPLING_METHODS,
  aqlPlan, evaluateReadings, formatAqlLevel, isQualityStage, judgeReading, ncrCloseBlockers, ncrSourceForStage, parseAql,
  parseReading, rankTemplates, readingSummary, samplingPlan, specText, stageForSource,
  type Evaluation, type MatchedBy, type ParamKindKey, type ParamSpec, type QualityStageKey, type ReadingRecord,
  type SamplingMethodKey, type SamplingPlan,
} from "@/lib/qualityTemplates";
import { qualityAccessError, qualityWhereForUser, resolveQualitySource } from "./qualitySource";
import { settleLotsForQualityCheck } from "./lots";
import { isGateCheck, qcDerivedStatus, type QcDerivedStatus } from "@/lib/qcGate/meta";

/* ═════════════════════════ input helpers ═════════════════════════ */

type Tx = Prisma.TransactionClient;

/** undefined = not sent (leave as is), null = cleared, else the trimmed text. */
const text = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null ? null : String(v).trim() || null))
  .refine((v) => v === undefined || v === null || v.length <= max, `must be at most ${max} characters`);
const idIn = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "invalid id");
const numIn = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    if (v === null || (typeof v === "string" && v.trim() === "")) return null;
    return Number(typeof v === "string" ? v.trim() : v);
  })
  .refine((v) => v === undefined || v === null || (Number.isFinite(v) && Math.abs(v) < 1e9), "must be a number");
const intIn = numIn.refine((v) => v === undefined || v === null || Number.isInteger(v), "must be a whole number");
const flag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null ? undefined : v === true || v === "true" || v === 1 || v === "1" || v === "on" || v === "yes"));

const r2 = (x: number) => Math.round(x * 100) / 100;
/** Money is stored to the paisa. */
const moneyOrNull = (x: number | null | undefined): number | null => (x === undefined || x === null ? null : r2(x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const dec = (v: { toString(): string } | number | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));
const QTY_EPS = 0.0005;

const INTERNAL_ROLES = ["ADMIN", "MANAGER", "STAFF"];
const isManager = (user: SessionUser) => user.role === "ADMIN" || user.role === "MANAGER";

function fail(message: string, status = 422): never {
  throw new HttpError(message, status);
}

async function throwIfDenied(denied: Response | null): Promise<void> {
  if (!denied) return;
  const body = (await denied.json().catch(() => ({}))) as { error?: string };
  throw new HttpError(body.error ?? "You cannot access this record", denied.status);
}

/**
 * Row access to a quality check. A GRN check also stores the jobcard of the GRN's vendor work order,
 * and qualityAccessError rejects that pair as a "source type mismatch" (422 for everyone, even admins).
 * Only the typed id of the source is passed: resolveQualitySource re-derives the GRN's jobcard and
 * checks access to it, so the row rule is unchanged.
 */
export async function qcAccessError(
  user: SessionUser,
  qc: { refType: string; refNo: string; jobcardId?: number | null; grnId?: number | null; productionBatchId?: number | null },
  db: DbClient = prisma,
): Promise<Response | null> {
  const link = qc.refType === "GRN"
    ? { refType: qc.refType, refNo: qc.refNo, grnId: qc.grnId ?? null }
    : qc.refType === "PRODUCTION"
      ? { refType: qc.refType, refNo: qc.refNo, productionBatchId: qc.productionBatchId ?? null }
      : { refType: qc.refType, refNo: qc.refNo, jobcardId: qc.jobcardId ?? null };
  return qualityAccessError(user, link, db);
}

/* ═════════════════════════ templates ═════════════════════════ */

const TEMPLATE_INCLUDE = {
  parameters: { orderBy: [{ sequence: "asc" as const }, { id: "asc" as const }] },
  item: { select: { id: true, code: true, name: true, categoryId: true, isActive: true } },
  category: { select: { id: true, name: true } },
  process: { select: { id: true, code: true, name: true } },
} satisfies Prisma.QualityTemplateInclude;
type TemplateFull = Prisma.QualityTemplateGetPayload<{ include: typeof TEMPLATE_INCLUDE }>;
type ParamRow = TemplateFull["parameters"][number];

export function paramSpecOf(p: ParamRow): ParamSpec {
  return {
    id: p.id, sequence: p.sequence, name: p.name, kind: p.kind, unit: p.unit, nominal: dec(p.nominal), minValue: dec(p.minValue),
    maxValue: dec(p.maxValue), expectedText: p.expectedText, method: p.method, instrument: p.instrument,
    isCritical: p.isCritical, isRequired: p.isRequired,
  };
}

export function samplingOf(t: { samplingMethod: string; sampleSize: number | null; samplePercent: { toString(): string } | null; aqlLevel: string | null }) {
  return { samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: dec(t.samplePercent), aqlLevel: t.aqlLevel };
}

export function templateOut(t: TemplateFull) {
  return {
    id: t.id, code: t.code, name: t.name, stage: t.stage, itemId: t.itemId, item: t.item, categoryId: t.categoryId, category: t.category,
    processId: t.processId, process: t.process, ...samplingOf(t), revision: t.revision, isActive: t.isActive, instructions: t.instructions,
    createdAt: t.createdAt, updatedAt: t.updatedAt, parameters: t.parameters.map(paramSpecOf),
  };
}

const paramSchema = z.object({
  id: idIn,
  sequence: intIn,
  name: z.string().trim().min(1, "Parameter name is required").max(120, "Parameter name must be at most 120 characters"),
  kind: z.enum(PARAM_KINDS).optional(),
  unit: text(20),
  nominal: numIn,
  minValue: numIn,
  maxValue: numIn,
  expectedText: text(200),
  method: text(120),
  instrument: text(120),
  isCritical: flag,
  isRequired: flag,
});

const templateSchema = z.object({
  code: z.string().trim().min(2, "Code must be 2–30 characters").max(30, "Code must be 2–30 characters").transform((v) => v.toUpperCase())
    .refine((v) => /^[A-Z0-9][A-Z0-9._/-]*$/.test(v), "Code may use letters, digits and - _ . / only"),
  name: z.string().trim().min(1, "Template name is required").max(150),
  stage: z.enum(QUALITY_STAGES, { message: "Pick the inspection stage" }),
  itemId: idIn,
  categoryId: idIn,
  processId: idIn,
  samplingMethod: z.enum(SAMPLING_METHODS).optional(),
  sampleSize: intIn,
  samplePercent: numIn,
  aqlLevel: text(20),
  instructions: text(4000),
  isActive: flag,
  /** Revision the editor loaded; a different current revision means someone else saved in between. */
  revision: intIn,
  parameters: z.array(paramSchema).min(1, "Add at least one parameter").max(MAX_PARAMETERS, `A template can have at most ${MAX_PARAMETERS} parameters`),
});
type TemplateInput = z.infer<typeof templateSchema>;

/** Validates and normalises a template payload exactly like POST /quality-templates (the demo seed uses it too). */
export function parseTemplatePayload(body: Record<string, unknown>): NormalizedTemplate {
  return normalizeTemplate(parseBody(templateSchema, body));
}

export type NormalizedParam = {
  id: number | null; sequence: number; name: string; kind: ParamKindKey; unit: string | null; nominal: number | null;
  minValue: number | null; maxValue: number | null; expectedText: string | null; method: string | null; instrument: string | null;
  isCritical: boolean; isRequired: boolean;
};
export type NormalizedTemplate = {
  code: string; name: string; stage: QualityStageKey; itemId: number | null; categoryId: number | null; processId: number | null;
  samplingMethod: SamplingMethodKey; sampleSize: number | null; samplePercent: number | null; aqlLevel: string | null;
  instructions: string | null; isActive: boolean; parameters: NormalizedParam[];
};

/** Business rules on a template: one scope, a complete sampling rule, sane parameter limits. */
export function normalizeTemplate(d: TemplateInput): NormalizedTemplate {
  const itemId = d.itemId ?? null;
  const categoryId = d.categoryId ?? null;
  const processId = d.processId ?? null;
  if (itemId && categoryId) fail("Apply a template to one item or to one item category, not both");
  if (processId && d.stage !== "IN_PROCESS") fail("Only in-process templates can be tied to a process");
  const samplingMethod = d.samplingMethod ?? "FIXED";
  let sampleSize: number | null = null;
  let samplePercent: number | null = null;
  let aqlLevel: string | null = null;
  if (samplingMethod === "FIXED") {
    sampleSize = d.sampleSize ?? null;
    if (!sampleSize || sampleSize < 1 || sampleSize > MAX_SAMPLES) fail(`Fixed sampling needs a sample size between 1 and ${MAX_SAMPLES}`);
  } else if (samplingMethod === "PERCENT") {
    samplePercent = d.samplePercent ?? null;
    if (samplePercent === null || samplePercent <= 0 || samplePercent > 100) fail("Percent sampling needs a percentage above 0 and up to 100");
    samplePercent = Math.round(samplePercent * 100) / 100;
  } else if (samplingMethod === "AQL") {
    const aql = parseAql(d.aqlLevel);
    if (!aql) fail("AQL sampling needs an AQL of 1.0, 2.5 or 4.0 (general inspection level II)");
    aqlLevel = formatAqlLevel(aql);
  }
  const seen = new Set<string>();
  const parameters = d.parameters.map((p, i): NormalizedParam => {
    const label = `Parameter ${i + 1} (${p.name})`;
    const key = p.name.trim().replace(/\s+/g, " ").toLowerCase();
    if (seen.has(key)) fail(`Parameter "${p.name}" is listed twice — parameter names must be unique`);
    seen.add(key);
    const kind = p.kind ?? "NUMERIC";
    const isCritical = p.isCritical ?? false;
    const isRequired = p.isRequired ?? true;
    let nominal: number | null = null;
    let minValue: number | null = null;
    let maxValue: number | null = null;
    let unit: string | null = null;
    if (kind === "NUMERIC") {
      nominal = p.nominal === undefined || p.nominal === null ? null : r6(p.nominal);
      minValue = p.minValue === undefined || p.minValue === null ? null : r6(p.minValue);
      maxValue = p.maxValue === undefined || p.maxValue === null ? null : r6(p.maxValue);
      unit = p.unit ?? null;
      if (minValue !== null && maxValue !== null && minValue > maxValue) fail(`${label}: the minimum is above the maximum`);
      if (nominal !== null && ((minValue !== null && nominal < minValue) || (maxValue !== null && nominal > maxValue))) {
        fail(`${label}: the nominal value must lie between the minimum and the maximum`);
      }
      if (isCritical && minValue === null && maxValue === null) fail(`${label}: a critical measured parameter needs a minimum or a maximum limit`);
    }
    return {
      id: p.id ?? null, sequence: p.sequence ?? (i + 1) * 10, name: p.name.trim().replace(/\s+/g, " "), kind, unit, nominal, minValue, maxValue,
      expectedText: kind === "NUMERIC" ? null : p.expectedText ?? null, method: p.method ?? null, instrument: p.instrument ?? null,
      isCritical, isRequired,
    };
  });
  parameters.sort((a, b) => a.sequence - b.sequence);
  parameters.forEach((p, i) => { p.sequence = (i + 1) * 10; });
  return {
    code: d.code, name: d.name, stage: d.stage, itemId, categoryId, processId, samplingMethod, sampleSize, samplePercent, aqlLevel,
    instructions: d.instructions ?? null, isActive: d.isActive ?? true, parameters,
  };
}

async function assertTemplateRefs(t: NormalizedTemplate, db: DbClient, previous?: { itemId: number | null; processId: number | null }) {
  if (t.itemId) {
    const item = await db.item.findUnique({ where: { id: t.itemId }, select: { isActive: true, code: true } });
    if (!item) fail("The selected item does not exist");
    if (!item.isActive && previous?.itemId !== t.itemId) fail(`Item ${item.code} is inactive`);
  }
  if (t.categoryId && !(await db.itemCategory.findUnique({ where: { id: t.categoryId }, select: { id: true } }))) {
    fail("The selected item category does not exist");
  }
  if (t.processId) {
    const process = await db.process.findUnique({ where: { id: t.processId }, select: { isActive: true, code: true } });
    if (!process) fail("The selected process does not exist");
    if (!process.isActive && previous?.processId !== t.processId) fail(`Process ${process.code} is inactive`);
  }
}

/** Other active templates with exactly the same stage and scope (the newest one is auto-picked). */
async function sameScopeWarning(t: { id?: number; stage: string; itemId: number | null; categoryId: number | null; processId: number | null }, db: DbClient): Promise<string | null> {
  const twins = await db.qualityTemplate.findMany({
    where: { isActive: true, stage: t.stage as QualityStageKey, itemId: t.itemId, categoryId: t.categoryId, processId: t.processId, ...(t.id ? { id: { not: t.id } } : {}) },
    select: { code: true },
  });
  if (!twins.length) return null;
  return `${twins.map((x) => x.code).join(", ")} ${twins.length === 1 ? "has" : "have"} the same stage and scope; the most recently revised template is picked automatically`;
}

const paramData = (p: NormalizedParam) => ({
  sequence: p.sequence, name: p.name, kind: p.kind, unit: p.unit, nominal: p.nominal, minValue: p.minValue, maxValue: p.maxValue,
  expectedText: p.expectedText, method: p.method, instrument: p.instrument, isCritical: p.isCritical, isRequired: p.isRequired,
});

async function templateCodeTaken(code: string, db: DbClient, exceptId?: number): Promise<string | null> {
  const hit = await db.qualityTemplate.findUnique({ where: { code }, select: { id: true, name: true } });
  return hit && hit.id !== exceptId ? hit.name : null;
}

export async function listTemplates(params: URLSearchParams): Promise<Response> {
  const stage = params.get("stage");
  const active = params.get("active");
  const q = (params.get("q") ?? "").trim().slice(0, 80);
  const where: Prisma.QualityTemplateWhereInput = {
    ...(isQualityStage(stage) ? { stage } : {}),
    ...(active === "true" ? { isActive: true } : active === "false" ? { isActive: false } : {}),
    ...(q ? { OR: [{ code: { contains: q.toUpperCase() } }, { name: { contains: q } }] } : {}),
  };
  const rows = await prisma.qualityTemplate.findMany({
    where,
    orderBy: [{ isActive: "desc" }, { code: "asc" }],
    take: 500,
    include: { ...TEMPLATE_INCLUDE, _count: { select: { checks: true } } },
  });
  return ok(rows.map((t) => ({ ...templateOut(t), checkCount: t._count.checks })));
}

export async function getTemplate(id: number): Promise<Response> {
  const t = await prisma.qualityTemplate.findUnique({ where: { id }, include: { ...TEMPLATE_INCLUDE, _count: { select: { checks: true } } } });
  if (!t) return bad("Quality template not found", 404);
  return ok({ ...templateOut(t), checkCount: t._count.checks });
}

export async function createTemplate(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const t = normalizeTemplate(parseBody(templateSchema, body));
  await assertTemplateRefs(t, prisma);
  const created = await prisma.$transaction(async (tx) => {
    const taken = await templateCodeTaken(t.code, tx);
    if (taken) fail(`Template code ${t.code} is already used by "${taken}"`, 409);
    const row = await tx.qualityTemplate.create({
      data: {
        code: t.code, name: t.name, stage: t.stage, itemId: t.itemId, categoryId: t.categoryId, processId: t.processId,
        samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: t.samplePercent, aqlLevel: t.aqlLevel,
        instructions: t.instructions, isActive: t.isActive, revision: 1,
        parameters: { create: t.parameters.map(paramData) },
      },
    });
    await audit(user.email, `CREATE r1 · ${t.parameters.length} parameter${t.parameters.length === 1 ? "" : "s"}`, "QualityTemplate", row.id, tx);
    return row;
  });
  const warning = t.isActive ? await sameScopeWarning({ ...t, id: created.id }, prisma) : null;
  return ok({ id: created.id, code: created.code, revision: created.revision, warning });
}

function paramChanged(a: ParamRow, b: NormalizedParam): boolean {
  return a.name !== b.name || a.kind !== b.kind || (a.unit ?? null) !== b.unit || dec(a.nominal) !== b.nominal || dec(a.minValue) !== b.minValue
    || dec(a.maxValue) !== b.maxValue || (a.expectedText ?? null) !== b.expectedText || (a.method ?? null) !== b.method
    || (a.instrument ?? null) !== b.instrument || a.isCritical !== b.isCritical || a.isRequired !== b.isRequired;
}

/** Every saved edit is a new revision (r1 → r2 …); readings already taken keep their limit snapshot. */
export async function updateTemplate(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseBody(templateSchema, body);
  const t = normalizeTemplate(input);
  const current = await prisma.qualityTemplate.findUnique({ where: { id }, include: TEMPLATE_INCLUDE });
  if (!current) return bad("Quality template not found", 404);
  if (input.revision !== undefined && input.revision !== null && input.revision !== current.revision) {
    return bad(`Someone else saved this template in the meantime (now r${current.revision}). Reload it and make your change again.`, 409);
  }
  await assertTemplateRefs(t, prisma, { itemId: current.itemId, processId: current.processId });
  const currentIds = new Set(current.parameters.map((p) => p.id));
  for (const p of t.parameters) {
    if (p.id !== null && !currentIds.has(p.id)) fail(`Parameter "${p.name}" does not belong to template ${current.code}`);
  }
  const keepIds = new Set(t.parameters.map((p) => p.id).filter((x): x is number => x !== null));
  const removed = current.parameters.filter((p) => !keepIds.has(p.id));
  if (removed.length) {
    const used = await prisma.qualityMeasurement.groupBy({ by: ["parameterId"], where: { parameterId: { in: removed.map((p) => p.id) } }, _count: { _all: true } });
    if (used.length) {
      const names = removed.filter((p) => used.some((u) => u.parameterId === p.id)).map((p) => `"${p.name}"`).join(", ");
      fail(`${names} already ${used.length === 1 ? "has" : "have"} readings on past inspections and cannot be removed. Make it optional, or copy the template to start a new one without it.`, 409);
    }
    // A pending inspection frozen on an earlier revision still records readings against these parameters.
    const frozen = await frozenInspectionsUsing(id, removed.map((p) => p.id));
    if (frozen.length) {
      const names = removed.filter((p) => frozen.some((f) => f.parameterIds.includes(p.id))).map((p) => `"${p.name}"`).join(", ");
      fail(`${names} cannot be removed: pending inspection${frozen.length === 1 ? "" : "s"} ${frozen.map((f) => f.number).slice(0, 3).join(", ")} ${frozen.length === 1 ? "is" : "are"} frozen on a revision that has ${removed.length === 1 ? "it" : "them"}. Record ${frozen.length === 1 ? "it" : "them"} first, or make the parameter optional.`, 409);
    }
  }
  const byId = new Map(current.parameters.map((p) => [p.id, p]));
  // Readings are stored per kind (a number, a pass/fail flag or a text); retyping a parameter that already has
  // readings would orphan them and silently change how past inspections read and re-evaluate.
  const retyped = t.parameters.filter((p) => p.id !== null && byId.get(p.id)!.kind !== p.kind);
  if (retyped.length) {
    const used = await prisma.qualityMeasurement.groupBy({ by: ["parameterId"], where: { parameterId: { in: retyped.map((p) => p.id!) } }, _count: { _all: true } });
    if (used.length) {
      const names = retyped.filter((p) => used.some((u) => u.parameterId === p.id)).map((p) => `"${p.name}"`).join(", ");
      fail(`${names} already ${used.length === 1 ? "has" : "have"} readings on past inspections, so ${used.length === 1 ? "its" : "their"} type cannot be changed. Add a new parameter of the other type instead.`, 409);
    }
    // A pending inspection frozen on an earlier revision still records readings of the old type against
    // these parameters (and re-applying the template would judge them as the new type).
    const frozen = await frozenInspectionsUsing(id, retyped.map((p) => p.id!));
    if (frozen.length) {
      const names = retyped.filter((p) => frozen.some((f) => f.parameterIds.includes(p.id!))).map((p) => `"${p.name}"`).join(", ");
      fail(`${names} cannot change type: pending inspection${frozen.length === 1 ? "" : "s"} ${frozen.map((f) => f.number).slice(0, 3).join(", ")} ${frozen.length === 1 ? "is" : "are"} frozen on a revision that records ${retyped.length === 1 ? "it" : "them"} as before. Record ${frozen.length === 1 ? "it" : "them"} first, or add a new parameter of the other type instead.`, 409);
    }
  }
  const changedCount = t.parameters.filter((p) => p.id !== null && paramChanged(byId.get(p.id)!, p)).length;
  const addedCount = t.parameters.filter((p) => p.id === null).length;
  const keptOrder = current.parameters.filter((p) => keepIds.has(p.id)).map((p) => p.id).join(",");
  const reordered = t.parameters.filter((p) => p.id !== null).map((p) => p.id).join(",") !== keptOrder;
  const headerChanges = [
    current.code !== t.code && "code", current.name !== t.name && "name", current.stage !== t.stage && "stage",
    (current.itemId !== t.itemId || current.categoryId !== t.categoryId || current.processId !== t.processId) && "scope",
    (current.samplingMethod !== t.samplingMethod || current.sampleSize !== t.sampleSize || dec(current.samplePercent) !== t.samplePercent
      || current.aqlLevel !== t.aqlLevel) && "sampling",
    (current.instructions ?? null) !== t.instructions && "instructions",
    current.isActive !== t.isActive && (t.isActive ? "activated" : "deactivated"),
  ].filter(Boolean) as string[];
  const summary = [
    ...headerChanges,
    changedCount && `${changedCount} parameter${changedCount === 1 ? "" : "s"} changed`,
    addedCount && `${addedCount} added`,
    removed.length && `${removed.length} removed`,
    reordered && "parameters reordered",
  ].filter(Boolean).join(", ") || "saved without changes";
  const next = current.revision + 1;

  await prisma.$transaction(async (tx) => {
    if (t.code !== current.code) {
      const taken = await templateCodeTaken(t.code, tx, id);
      if (taken) fail(`Template code ${t.code} is already used by "${taken}"`, 409);
    }
    const claim = await tx.qualityTemplate.updateMany({
      where: { id, revision: current.revision },
      data: {
        code: t.code, name: t.name, stage: t.stage, itemId: t.itemId, categoryId: t.categoryId, processId: t.processId,
        samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: t.samplePercent, aqlLevel: t.aqlLevel,
        instructions: t.instructions, isActive: t.isActive, revision: next,
      },
    });
    if (claim.count !== 1) fail("Someone else saved this template in the meantime. Reload it and make your change again.", 409);
    if (removed.length) await tx.qualityParameter.deleteMany({ where: { id: { in: removed.map((p) => p.id) } } });
    for (const p of t.parameters) {
      if (p.id !== null) await tx.qualityParameter.update({ where: { id: p.id }, data: paramData(p) });
      else await tx.qualityParameter.create({ data: { ...paramData(p), templateId: id } });
    }
    await audit(user.email, `REVISE r${current.revision}→r${next}: ${summary}`.slice(0, 500), "QualityTemplate", id, tx);
  });
  const warning = t.isActive ? await sameScopeWarning({ ...t, id }, prisma) : null;
  return ok({ id, revision: next, warning });
}

const copySchema = z.object({
  code: text(30), name: text(150), stage: z.union([z.enum(QUALITY_STAGES), z.literal(""), z.null()]).optional(),
  itemId: idIn, categoryId: idIn, processId: idIn, isActive: flag,
});

/** Copy a template (parameters included) under a new code. Copies start inactive unless asked. */
export async function copyTemplate(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(copySchema, body);
  const src = await prisma.qualityTemplate.findUnique({ where: { id }, include: TEMPLATE_INCLUDE });
  if (!src) return bad("Quality template not found", 404);
  let code = d.code?.toUpperCase() ?? null;
  if (code) {
    if (code.length < 2 || !/^[A-Z0-9][A-Z0-9._/-]*$/.test(code)) fail("Code may use letters, digits and - _ . / only (2–30 characters)");
    const taken = await templateCodeTaken(code, prisma);
    if (taken) fail(`Template code ${code} is already used by "${taken}"`, 409);
  } else {
    const base = `${src.code}-COPY`.slice(0, 26);
    for (let n = 1; n < 100 && !code; n++) {
      const candidate = n === 1 ? base : `${base}${n}`;
      if (!(await templateCodeTaken(candidate, prisma))) code = candidate;
    }
    if (!code) fail("Give the copy a code");
  }
  const t = normalizeTemplate(parseBody(templateSchema, {
    code, name: d.name ?? `Copy of ${src.name}`.slice(0, 150), stage: d.stage || src.stage,
    itemId: d.itemId !== undefined ? d.itemId : src.itemId, categoryId: d.categoryId !== undefined ? d.categoryId : src.categoryId,
    processId: d.processId !== undefined ? d.processId : (d.stage && d.stage !== "IN_PROCESS" ? null : src.processId),
    ...samplingOf(src), instructions: src.instructions, isActive: d.isActive ?? false,
    parameters: src.parameters.map((p) => ({ ...paramSpecOf(p), id: null })),
  }));
  await assertTemplateRefs(t, prisma);
  const created = await prisma.$transaction(async (tx) => {
    const row = await tx.qualityTemplate.create({
      data: {
        code: t.code, name: t.name, stage: t.stage, itemId: t.itemId, categoryId: t.categoryId, processId: t.processId,
        samplingMethod: t.samplingMethod, sampleSize: t.sampleSize, samplePercent: t.samplePercent, aqlLevel: t.aqlLevel,
        instructions: t.instructions, isActive: t.isActive, revision: 1, parameters: { create: t.parameters.map(paramData) },
      },
    });
    await audit(user.email, `COPY from ${src.code} r${src.revision}`, "QualityTemplate", row.id, tx);
    return row;
  });
  const warning = t.isActive ? await sameScopeWarning({ ...t, id: created.id }, prisma) : null;
  return ok({ id: created.id, code: created.code, isActive: created.isActive, warning });
}

/** Activation is a status change, not a content revision. */
export async function setTemplateActive(id: number, active: boolean, user: SessionUser): Promise<Response> {
  const t = await prisma.qualityTemplate.findUnique({ where: { id }, select: { id: true, isActive: true, stage: true, itemId: true, categoryId: true, processId: true } });
  if (!t) return bad("Quality template not found", 404);
  if (t.isActive !== active) {
    await prisma.$transaction(async (tx) => {
      await tx.qualityTemplate.update({ where: { id }, data: { isActive: active } });
      await audit(user.email, active ? "ACTIVATE" : "DEACTIVATE", "QualityTemplate", id, tx);
    });
  }
  const warning = active ? await sameScopeWarning(t, prisma) : null;
  return ok({ id, isActive: active, warning });
}

export async function deleteTemplate(id: number, user: SessionUser): Promise<Response> {
  const t = await prisma.qualityTemplate.findUnique({ where: { id }, select: { code: true, _count: { select: { checks: true } } } });
  if (!t) return bad("Quality template not found", 404);
  if (t._count.checks > 0) {
    return bad(`${t.code} is used by ${t._count.checks} inspection${t._count.checks === 1 ? "" : "s"} and cannot be deleted — deactivate it instead`, 409);
  }
  await prisma.$transaction(async (tx) => {
    await tx.qualityTemplate.delete({ where: { id } });
    await audit(user.email, `DELETE ${t.code}`, "QualityTemplate", id, tx);
  });
  return ok({ id, deleted: true });
}

/* ───────── matching ───────── */

export type TemplateChoice = {
  id: number; code: string; name: string; stage: string; revision: number; isActive: boolean;
  itemId: number | null; categoryId: number | null; processId: number | null; updatedAt: string;
  samplingMethod: string; sampleSize: number | null; samplePercent: number | null; aqlLevel: string | null;
  parameterCount: number; scopeLabel: string;
};

/** Active templates in a client-friendly shape (the grid / start form rank them with rankTemplates). */
export async function activeTemplateChoices(db: DbClient = prisma): Promise<TemplateChoice[]> {
  const rows = await db.qualityTemplate.findMany({
    where: { isActive: true },
    orderBy: [{ stage: "asc" }, { code: "asc" }],
    include: { item: { select: { code: true } }, category: { select: { name: true } }, process: { select: { code: true } }, _count: { select: { parameters: true } } },
  });
  return rows.map((t) => ({
    id: t.id, code: t.code, name: t.name, stage: t.stage, revision: t.revision, isActive: t.isActive, itemId: t.itemId, categoryId: t.categoryId,
    processId: t.processId, updatedAt: t.updatedAt.toISOString(), ...samplingOf(t), parameterCount: t._count.parameters,
    scopeLabel: [t.item ? `Item ${t.item.code}` : null, t.category ? `Category ${t.category.name}` : null, t.process ? `Process ${t.process.code}` : null]
      .filter(Boolean).join(" · ") || "General",
  }));
}

export async function matchTemplates(input: { itemId?: number | null; stage?: string | null; processId?: number | null }, db: DbClient = prisma) {
  const item = input.itemId ? await db.item.findUnique({ where: { id: input.itemId }, select: { id: true, code: true, name: true, categoryId: true } }) : null;
  if (input.itemId && !item) fail("Item not found", 404);
  const stage = isQualityStage(input.stage) ? input.stage : null;
  const choices = (await activeTemplateChoices(db)).filter((t) => !stage || t.stage === stage);
  const ranked = rankTemplates(choices, { stage, itemId: item?.id ?? null, categoryId: item?.categoryId ?? null, processId: input.processId ?? null });
  return {
    stage, item,
    match: ranked[0] ? { ...ranked[0].template, matchedBy: ranked[0].matchedBy } : null,
    candidates: ranked.slice(0, 20).map((r) => ({ ...r.template, matchedBy: r.matchedBy })),
  };
}

export async function matchTemplatesApi(params: URLSearchParams): Promise<Response> {
  const itemId = params.get("itemId") ? posInt(params.get("itemId")) : null;
  if (params.get("itemId") && !itemId) return bad("Invalid item id");
  const processId = params.get("processId") ? posInt(params.get("processId")) : null;
  const stage = params.get("stage");
  if (stage && !isQualityStage(stage)) return bad("Stage must be INCOMING, IN_PROCESS, FINAL or PRE_DISPATCH");
  return ok(await matchTemplates({ itemId, stage, processId }));
}

/** GET /quality-templates/aql?lotQty=&aql= or ?templateId=&lotQty= — the sampling plan for a lot. */
export async function aqlPlanApi(params: URLSearchParams): Promise<Response> {
  const lotQty = Number(params.get("lotQty"));
  const templateId = posInt(params.get("templateId"));
  if (templateId) {
    const t = await prisma.qualityTemplate.findUnique({ where: { id: templateId } });
    if (!t) return bad("Quality template not found", 404);
    const res = samplingPlan(samplingOf(t), Number.isFinite(lotQty) ? lotQty : null);
    return res.ok ? ok(res.plan) : bad(res.error, 422);
  }
  if (!Number.isFinite(lotQty) || lotQty <= 0) return bad("Give a lot quantity above zero");
  const aql = parseAql(params.get("aql"));
  if (!aql) return bad("AQL must be 1.0, 2.5 or 4.0");
  return ok(aqlPlan(lotQty, aql));
}

/* ═════════════════════════ inspections on quality checks ═════════════════════════ */

type SourceItem = { id: number; code: string; name: string; categoryId: number | null; uom: string | null; qty: number };
export type QcSourceInfo = {
  refType: string; refNo: string; found: boolean;
  grnId: number | null; jobcardId: number | null; productionBatchId: number | null;
  jobcardNumber: string | null; jobcardStatus: string | null;
  partyId: number | null; partyName: string | null; partyType: string | null;
  items: SourceItem[];
  /** GRN lines (round 3: an inspection of a multi-line GRN names the line it covers). Empty for other sources. */
  lines: SourceLine[];
  dispatchId: number | null;
};
export type SourceLine = { id: number; itemId: number; code: string; name: string; qty: number; uom: string | null };

const ITEM_SELECT = { id: true, code: true, name: true, categoryId: true, uom: { select: { code: true } } } as const;

/** What a QC is raised against: the party, the jobcard and the item(s) with their lot quantities. */
export async function loadSourceInfo(
  link: { refType: string; refNo: string; jobcardId?: number | null; grnId?: number | null; productionBatchId?: number | null; dispatchId?: number | null },
  db: DbClient = prisma,
): Promise<QcSourceInfo> {
  const base: QcSourceInfo = {
    refType: link.refType, refNo: link.refNo, found: false, grnId: link.grnId ?? null, jobcardId: link.jobcardId ?? null,
    productionBatchId: link.productionBatchId ?? null, jobcardNumber: null, jobcardStatus: null, partyId: null, partyName: null, partyType: null, items: [],
    lines: [], dispatchId: link.dispatchId ?? null,
  };
  const addItem = (list: SourceItem[], it: { id: number; code: string; name: string; categoryId: number | null; uom: { code: string } | null }, qty: number) => {
    const hit = list.find((x) => x.id === it.id);
    if (hit) hit.qty = r3(hit.qty + qty);
    else list.push({ id: it.id, code: it.code, name: it.name, categoryId: it.categoryId, uom: it.uom?.code ?? null, qty: r3(qty) });
  };
  if (link.refType === "GRN") {
    const grn = await db.gRN.findFirst({
      where: link.grnId ? { id: link.grnId } : { number: link.refNo },
      include: {
        party: { select: { id: true, name: true, type: true } },
        lines: { orderBy: { id: "asc" }, include: { item: { select: ITEM_SELECT } } },
        vendorWorkOrder: { select: { jobcard: { select: { id: true, number: true, status: true } } } },
      },
    });
    if (!grn) return base;
    const items: SourceItem[] = [];
    for (const l of grn.lines) addItem(items, l.item, Number(l.qty));
    const lines = grn.lines.map((l) => ({ id: l.id, itemId: l.item.id, code: l.item.code, name: l.item.name, qty: r3(Number(l.qty)), uom: l.item.uom?.code ?? null }));
    const jc = grn.vendorWorkOrder?.jobcard ?? null;
    return {
      ...base, found: true, grnId: grn.id, partyId: grn.party.id, partyName: grn.party.name, partyType: grn.party.type, items, lines,
      jobcardId: jc?.id ?? null, jobcardNumber: jc?.number ?? null, jobcardStatus: jc?.status ?? null,
    };
  }
  if (link.refType === "DISPATCH") {
    // Round 3 pre-dispatch checks: the challan's items and its customer.
    const dc = await db.dispatchChallan.findFirst({
      where: link.dispatchId ? { id: link.dispatchId } : { number: link.refNo },
      include: { party: { select: { id: true, name: true, type: true } }, lines: { orderBy: { id: "asc" }, include: { item: { select: ITEM_SELECT } } } },
    });
    if (!dc) return base;
    const items: SourceItem[] = [];
    for (const l of dc.lines) addItem(items, l.item, Number(l.qty));
    return { ...base, found: true, dispatchId: dc.id, partyId: dc.party.id, partyName: dc.party.name, partyType: dc.party.type, items };
  }
  if (link.refType === "PRODUCTION") {
    const pb = await db.productionBatch.findFirst({
      where: link.productionBatchId ? { id: link.productionBatchId } : { number: link.refNo },
      include: { item: { select: ITEM_SELECT }, jobcard: { select: { id: true, number: true, status: true, party: { select: { id: true, name: true, type: true } } } } },
    });
    if (!pb) return base;
    const items: SourceItem[] = [];
    addItem(items, pb.item, Number(pb.qtyProduced) > 0 ? Number(pb.qtyProduced) : Number(pb.qtyPlanned));
    return {
      ...base, found: true, productionBatchId: pb.id, items, jobcardId: pb.jobcard?.id ?? null, jobcardNumber: pb.jobcard?.number ?? null,
      jobcardStatus: pb.jobcard?.status ?? null, partyId: pb.jobcard?.party?.id ?? null, partyName: pb.jobcard?.party?.name ?? null,
      partyType: pb.jobcard?.party?.type ?? null,
    };
  }
  const jc = await db.jobcard.findFirst({
    where: link.jobcardId ? { id: link.jobcardId } : { number: link.refNo },
    include: { item: { select: ITEM_SELECT }, party: { select: { id: true, name: true, type: true } } },
  });
  if (!jc) return base;
  const items: SourceItem[] = [];
  if (jc.item) addItem(items, jc.item, Number(jc.qtyProduced) > 0 ? Number(jc.qtyProduced) : Number(jc.qtyOrdered));
  return {
    ...base, found: true, jobcardId: jc.id, jobcardNumber: jc.number, jobcardStatus: jc.status, items,
    partyId: jc.party?.id ?? null, partyName: jc.party?.name ?? null, partyType: jc.party?.type ?? null,
  };
}

/** The item a QC inspects: the explicit pick, the template's item, the only item, or the only one in the template's category. */
function pickSourceItem(source: QcSourceInfo, template: { itemId: number | null; categoryId: number | null } | null, explicitItemId?: number | null): SourceItem | null {
  if (explicitItemId) return source.items.find((i) => i.id === explicitItemId) ?? null;
  if (template?.itemId) {
    const hit = source.items.find((i) => i.id === template.itemId);
    if (hit) return hit;
  }
  if (source.items.length === 1) return source.items[0];
  if (template?.categoryId) {
    const hits = source.items.filter((i) => i.categoryId === template.categoryId);
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/**
 * The GRN line an inspection covers (round 3; QualityCheck.grnLineId). An explicit line must belong to
 * the GRN and fixes the item. Otherwise the line is derived when the GRN has one line, or the item has
 * exactly one line on it; a multi-line GRN inspected with a template that is not for one item must
 * name the line. Other sources have no lines.
 */
function resolveGrnLine(info: QcSourceInfo, lineId: number | null | undefined, itemId: number | null, template: { itemId: number | null } | null): SourceLine | null {
  if (info.refType !== "GRN" || !info.lines.length) {
    if (lineId) fail("A GRN line can only be given for an inspection of a GRN");
    return null;
  }
  if (lineId) {
    const line = info.lines.find((l) => l.id === lineId);
    if (!line) fail(`GRN line #${lineId} is not a line of ${info.refNo}`);
    if (itemId && itemId !== line.itemId) fail(`Line #${lineId} of ${info.refNo} is for ${line.code}, not the selected item`);
    return line;
  }
  if (info.lines.length === 1) return info.lines[0];
  const mine = itemId ? info.lines.filter((l) => l.itemId === itemId) : [];
  if (mine.length === 1) return mine[0];
  if (!template?.itemId) fail(`${info.refNo} has ${info.lines.length} lines — pick the GRN line this inspection covers`);
  return null;
}

/** A template may be used for an item only when its item / category scope agrees. */
async function assertTemplateFitsItem(
  template: { code: string; itemId: number | null; categoryId: number | null; item?: { code: string } | null; category?: { name: string } | null },
  item: { id: number; code: string; categoryId: number | null } | null,
) {
  if (!item) return;
  if (template.itemId && template.itemId !== item.id) fail(`Template ${template.code} is for item ${template.item?.code ?? `#${template.itemId}`}, not ${item.code}`);
  if (template.categoryId && template.categoryId !== item.categoryId) {
    fail(`Template ${template.code} is for the category ${template.category?.name ?? `#${template.categoryId}`}, and ${item.code} is not in it`);
  }
}

function planOrFail(template: { samplingMethod: string; sampleSize: number | null; samplePercent: { toString(): string } | null; aqlLevel: string | null }, lotQty: number | null): SamplingPlan {
  const res = samplingPlan(samplingOf(template), lotQty);
  if (!res.ok) fail(res.error);
  return res.plan;
}

/** The inspector's sample size: the plan's, or (fixed / percent plans only) an explicit 1…lot. */
function chooseSampleSize(plan: SamplingPlan, requested: number | null | undefined): number {
  if (requested === undefined || requested === null || requested === plan.sampleSize) return plan.sampleSize;
  if (!plan.adjustable) fail(`The sample size is set by the template's ${plan.method === "AQL" ? "AQL plan" : "100% rule"} (${plan.sampleSize})`);
  const cap = Math.min(MAX_SAMPLES, plan.lotSize ?? MAX_SAMPLES);
  if (!Number.isInteger(requested) || requested < 1 || requested > cap) fail(`Sample size must be a whole number from 1 to ${cap}`);
  return requested;
}

/* ───────── template revision freeze (round 3) ───────── */

/**
 * The template as an inspection is judged against: frozen into QualityCheck.templateSnapshot (with
 * templateRevision) when the first reading is saved, or at the decision when there is none, so later
 * template revisions do not change a running or recorded inspection. Re-applying the template
 * re-freezes it on the current revision (or clears the freeze when no readings remain).
 */
export type TemplateSnapshot = {
  v: 1; templateId: number; code: string; name: string; stage: string; revision: number;
  samplingMethod: string; sampleSize: number | null; samplePercent: number | null; aqlLevel: string | null;
  parameters: ParamSpec[];
};

export function snapshotOf(t: TemplateFull): TemplateSnapshot {
  return { v: 1, templateId: t.id, code: t.code, name: t.name, stage: t.stage, revision: t.revision, ...samplingOf(t), parameters: t.parameters.map(paramSpecOf) };
}

/** The stored snapshot, or null when there is none / it belongs to another template / it does not parse. */
export function parseSnapshot(raw: string | null | undefined, templateId: number | null | undefined): TemplateSnapshot | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as TemplateSnapshot;
    if (!s || s.v !== 1 || !Array.isArray(s.parameters) || typeof s.revision !== "number") return null;
    if (templateId && s.templateId !== templateId) return null;
    return s;
  } catch {
    return null;
  }
}

/** Frozen columns for a template (stored on the QC row). */
export function freezeData(t: TemplateFull): { templateRevision: number; templateSnapshot: string } {
  return { templateRevision: t.revision, templateSnapshot: JSON.stringify(snapshotOf(t)) };
}

type Judged = { frozen: boolean; revision: number; code: string; params: ParamSpec[]; sampling: ReturnType<typeof samplingOf> };

/** Parameters and sampling an inspection is judged with: the frozen snapshot, else the live template. */
export function judgedTemplate(qc: { templateSnapshot?: string | null; templateId: number | null; template: TemplateFull | null }): Judged | null {
  const snap = parseSnapshot(qc.templateSnapshot, qc.templateId);
  if (snap) {
    return {
      frozen: true, revision: snap.revision, code: snap.code, params: snap.parameters,
      sampling: { samplingMethod: snap.samplingMethod, sampleSize: snap.sampleSize, samplePercent: snap.samplePercent, aqlLevel: snap.aqlLevel },
    };
  }
  if (!qc.template) return null;
  return { frozen: false, revision: qc.template.revision, code: qc.template.code, params: qc.template.parameters.map(paramSpecOf), sampling: samplingOf(qc.template) };
}

/** Pending inspections of a template whose frozen snapshot uses any of the given parameters. */
async function frozenInspectionsUsing(templateId: number, parameterIds: number[], db: DbClient = prisma): Promise<{ number: string; parameterIds: number[] }[]> {
  const rows = await db.qualityCheck.findMany({
    where: { templateId, result: "PENDING", templateSnapshot: { not: null } },
    select: { number: true, templateSnapshot: true },
    take: 200,
  });
  const out: { number: string; parameterIds: number[] }[] = [];
  for (const r of rows) {
    const used = (parseSnapshot(r.templateSnapshot, templateId)?.parameters ?? []).map((p) => p.id).filter((pid) => parameterIds.includes(pid));
    if (used.length) out.push({ number: r.number, parameterIds: used });
  }
  return out;
}

/*
 * The QC row has no item / auto-result / revision columns, so the audit trail is the record of them:
 *   CREATE · template CODE rN · n=S[ · item CODE (#id)]      TEMPLATE CODE rN · n=S[ · item CODE (#id)][ · K readings reset]
 *   RESULT PASS|FAIL (auto)                                  RESULT_OVERRIDE AUTO→FINAL: reason
 * The item marker matters when the source cannot tell: a multi-item GRN with a general template, or a
 * source without items.
 */
function itemMarker(item: { id: number; code: string } | null): string {
  return item ? ` · item ${item.code} (#${item.id})` : "";
}

export type QcDecision = {
  autoResult: Evaluation["autoResult"]; result: "PASS" | "FAIL"; overridden: boolean; reason: string | null; at: string; by: string | null;
  /** Id of the audit row that recorded it (audit ids only grow, so it orders the decision against template revisions). */
  auditId: number | null;
};
export type QcTrail = { itemId: number | null; plannedRevision: number | null; decision: QcDecision | null };

/** Reads the item, the planned template revision and the recorded decision back from a QC's audit rows. */
export function parseQcTrail(rows: { id?: number; action: string; createdAt: Date; userEmail?: string | null }[]): QcTrail {
  const out: QcTrail = { itemId: null, plannedRevision: null, decision: null };
  const ordered = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id ?? 0) - (b.id ?? 0));
  for (const r of ordered) {
    const plan = /^(?:CREATE · template|TEMPLATE) \S+ r(\d+) · n=\d+/.exec(r.action);
    if (plan) {
      out.plannedRevision = Number(plan[1]);
      const item = / · item [^·]*\(#(\d+)\)/.exec(r.action);
      out.itemId = item ? Number(item[1]) : null;
      continue;
    }
    const auto = /^RESULT (PASS|FAIL) \(auto\)$/.exec(r.action);
    if (auto) {
      const result = auto[1] as "PASS" | "FAIL";
      out.decision = {
        autoResult: result, result, overridden: false, reason: null, at: r.createdAt.toISOString(), by: r.userEmail ?? null, auditId: r.id ?? null,
      };
      continue;
    }
    const override = /^RESULT_OVERRIDE (PASS|FAIL|INCOMPLETE)→(PASS|FAIL): ([\s\S]*)$/.exec(r.action);
    if (override) {
      out.decision = {
        autoResult: override[1] as Evaluation["autoResult"], result: override[2] as "PASS" | "FAIL", overridden: true,
        reason: override[3].trim() || null, at: r.createdAt.toISOString(), by: r.userEmail ?? null, auditId: r.id ?? null,
      };
    }
  }
  return out;
}

/** Changes whenever a QC's readings are rewritten (measurement ids only grow), so a stale grid is refused. */
export function readingsVersionOf(rows: { id: number }[]): string {
  return `${rows.length}.${rows.reduce((max, r) => Math.max(max, r.id), 0)}`;
}

async function currentReadingsVersion(tx: DbClient, checkId: number): Promise<string> {
  const agg = await tx.qualityMeasurement.aggregate({ where: { checkId }, _count: { _all: true }, _max: { id: true } });
  return `${agg._count._all}.${agg._max.id ?? 0}`;
}

async function assertReadingsVersion(tx: DbClient, qc: { id: number; number: string }, base: string | null | undefined) {
  if (!base) return;
  if ((await currentReadingsVersion(tx, qc.id)) !== base) {
    fail(`Someone else saved readings on ${qc.number} while you were entering yours. Reload the page to see them, then enter your changes again.`, 409);
  }
}

const startSchema = z.object({
  date: z.union([z.string(), z.null()]).optional(),
  refType: text(20), refNo: text(60),
  jobcardId: idIn, grnId: idIn, productionBatchId: idIn, grnLineId: idIn,
  itemId: idIn, processId: idIn,
  stage: z.union([z.enum(QUALITY_STAGES), z.literal(""), z.null()]).optional(),
  templateId: idIn,
  inspectedQty: numIn, sampleSize: intIn,
  inspector: text(100), remarks: text(2000),
});

/**
 * POST /quality/inspections — template-aware QC create. Same source validation and numbering as
 * POST /quality; additionally picks (or checks) the template and sizes the sample from the lot.
 */
export async function startInspection(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(startSchema, body);
  const date = dateOf(d.date);
  const result = await prisma.$transaction(async (tx) => {
    const source = await resolveQualitySource(tx, user, {
      refType: d.refType ?? undefined, refNo: d.refNo ?? undefined, jobcardId: d.jobcardId, grnId: d.grnId, productionBatchId: d.productionBatchId,
    }, "write");
    const info = await loadSourceInfo(source, tx);
    let template: TemplateFull | null = null;
    if (d.templateId) {
      template = await tx.qualityTemplate.findUnique({ where: { id: d.templateId }, include: TEMPLATE_INCLUDE });
      if (!template) fail("Quality template not found", 404);
      if (!template.isActive) fail(`Template ${template.code} is inactive — activate it or pick another one`);
    }
    // An explicit GRN line fixes the item (round 3).
    const namedLine = d.grnLineId ? resolveGrnLine(info, d.grnLineId, d.itemId ?? null, template) : null;
    const wantItemId = d.itemId ?? namedLine?.itemId ?? null;
    if (wantItemId && info.items.length && !info.items.some((i) => i.id === wantItemId)) fail(`The selected item is not on ${source.refNo}`);
    if (!wantItemId && !template && info.items.length > 1) fail(`${source.refNo} has ${info.items.length} items — pick the item to inspect`);
    let picked: { id: number; code: string; name: string; categoryId: number | null } | null = pickSourceItem(info, template, wantItemId);
    if (!picked && wantItemId) picked = await tx.item.findUnique({ where: { id: wantItemId }, select: { id: true, code: true, name: true, categoryId: true } });
    if (wantItemId && !picked) fail("The selected item does not exist");
    if (!picked && template?.item && !info.items.length) picked = template.item;
    if (!picked && info.items.length > 1) fail(`${source.refNo} has ${info.items.length} items — pick the item to inspect`);
    const item = picked;
    const stage: QualityStageKey = d.stage || stageForSource(source.refType, info.jobcardStatus);

    if (template) {
      await assertTemplateFitsItem(template, item);
    } else {
      const matched = await matchTemplates({ itemId: item?.id ?? null, stage, processId: d.processId ?? null }, tx);
      if (!matched.match) {
        fail(`No active quality template applies to ${item ? item.code : source.refNo} at the ${stage.replace("_", "-").toLowerCase()} stage — pick a template, create one, or record a free-form check`);
      }
      template = await tx.qualityTemplate.findUniqueOrThrow({ where: { id: matched.match.id }, include: TEMPLATE_INCLUDE });
    }

    // The GRN line covered: named, or derived from the item (required on a multi-line GRN unless the template is for one item).
    const line = namedLine ?? resolveGrnLine(info, null, item?.id ?? null, template);
    const sourceQty = line ? line.qty : item ? info.items.find((i) => i.id === item.id)?.qty ?? null : null;
    const lotQty = d.inspectedQty ?? sourceQty;
    if (lotQty === null || lotQty === undefined || !(lotQty > 0)) fail("Enter the lot quantity presented for inspection");
    if (source.refType === "GRN" && sourceQty !== null && lotQty > sourceQty + QTY_EPS) {
      fail(`Lot quantity ${r3(lotQty)} is more than the ${sourceQty} received on ${source.refNo}${line && info.lines.length > 1 ? ` (line #${line.id})` : ""}`);
    }
    const plan = planOrFail(template, lotQty);
    const sampleSize = chooseSampleSize(plan, d.sampleSize);
    const number = await nextNumber("QC", tx);
    const created = await tx.qualityCheck.create({
      data: {
        number, date, refType: source.refType, refNo: source.refNo, jobcardId: source.jobcardId, grnId: source.grnId,
        productionBatchId: source.productionBatchId, result: "PENDING", inspector: d.inspector ?? user.name, inspectorId: user.id,
        remarks: d.remarks ?? null, templateId: template.id, sampleSize, inspectedQty: r3(lotQty), grnLineId: line?.id ?? null,
      },
    });
    await audit(user.email, `CREATE · template ${template.code} r${template.revision} · n=${sampleSize}${itemMarker(item)}`, "QualityCheck", created.id, tx, {
      userId: user.id, details: { template: template.code, revision: template.revision, sampleSize, lotQty: r3(lotQty), item: item?.code ?? null, grnLineId: line?.id ?? null },
    });
    return {
      id: created.id, number, templateId: template.id, templateCode: template.code, sampleSize, acceptanceNumber: plan.acceptanceNumber,
      itemId: item?.id ?? null, grnLineId: line?.id ?? null, plan: plan.summary,
    };
  });
  return ok(result);
}

const QC_INCLUDE = {
  template: { include: TEMPLATE_INCLUDE },
  measurements: { orderBy: [{ parameterId: "asc" as const }, { sampleNo: "asc" as const }] },
  lines: { select: { id: true } },
  inspectorUser: { select: { id: true, name: true } },
  grnLine: { select: { id: true, itemId: true } },
} satisfies Prisma.QualityCheckInclude;
type QcFull = Prisma.QualityCheckGetPayload<{ include: typeof QC_INCLUDE }>;

async function loadQc(id: number, user: SessionUser, db: DbClient): Promise<QcFull> {
  const qc = await db.qualityCheck.findUnique({ where: { id }, include: QC_INCLUDE });
  if (!qc) fail("Quality check not found", 404);
  await throwIfDenied(await qcAccessError(user, qc, db));
  return qc;
}

function assertPending(qc: { result: string; number: string }) {
  if (qc.result !== "PENDING") fail(`${qc.number} is already recorded as ${qc.result}; readings are locked`, 409);
}

const applySchema = z.object({ templateId: idIn, inspectedQty: numIn, sampleSize: intIn, itemId: idIn, grnLineId: idIn, reset: flag });

/**
 * POST /quality/:id/template — inspect a pending QC with a template: one created on the free-form
 * form, or (round 3) a QC-gate check raised automatically by a GRN, an operation, a production batch
 * or a dispatch. A gate check keeps its stage, its GRN line and the quantity it was raised for.
 */
export async function applyTemplate(qcId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(applySchema, body);
  if (!d.templateId) fail("Pick a template");
  const out = await prisma.$transaction(async (tx) => {
    const qc = await loadQc(qcId, user, tx);
    assertPending(qc);
    if (qc.lines.length) fail(`${qc.number} already has free-form parameters — start a new template inspection instead`, 409);
    const template = await tx.qualityTemplate.findUnique({ where: { id: d.templateId! }, include: TEMPLATE_INCLUDE });
    if (!template) fail("Quality template not found", 404);
    if (!template.isActive && template.id !== qc.templateId) fail(`Template ${template.code} is inactive — activate it or pick another one`);
    const gate = isGateCheck(qc);
    if (gate && qc.stage && template.stage !== qc.stage) {
      fail(`Template ${template.code} is for the ${template.stage.replace("_", "-").toLowerCase()} stage; ${qc.number} is a ${qc.stage.replace("_", "-").toLowerCase()} check`);
    }
    if (gate && qc.grnLineId && d.grnLineId && d.grnLineId !== qc.grnLineId) fail(`${qc.number} was raised for GRN line #${qc.grnLineId}; start a new inspection for another line`);
    const gateQty = gate ? dec(qc.inspectedQty) : null;
    if (gateQty !== null && d.inspectedQty !== undefined && d.inspectedQty !== null && Math.abs(d.inspectedQty - gateQty) > QTY_EPS) {
      fail(`${qc.number} was raised for ${r3(gateQty)}; the lot quantity of a gate check cannot change`);
    }
    const info = await loadSourceInfo(qc, tx);
    // The GRN line: the gate check's own; else the one asked for, or the saved one unless the re-plan picks another item.
    let lineId: number | null = gate && qc.grnLineId ? qc.grnLineId : d.grnLineId ?? null;
    if (!lineId && qc.grnLineId && (!d.itemId || d.itemId === qc.grnLine?.itemId)) lineId = qc.grnLineId;
    const namedLine = lineId ? resolveGrnLine(info, lineId, gate && qc.grnLineId ? null : d.itemId ?? null, template) : null;
    if (namedLine && d.itemId && d.itemId !== namedLine.itemId) fail(`${qc.number} covers GRN line #${namedLine.id} (${namedLine.code}); the item cannot change`);
    const wantItemId = namedLine?.itemId ?? d.itemId ?? null;
    if (wantItemId && info.items.length && !info.items.some((i) => i.id === wantItemId)) fail(`The selected item is not on ${qc.refNo}`);
    // Same item rules as startInspection: an explicit pick, else one the template or the source decides.
    let item: { id: number; code: string; name: string; categoryId: number | null } | null = pickSourceItem(info, template, wantItemId);
    if (!item && wantItemId) item = await tx.item.findUnique({ where: { id: wantItemId }, select: { id: true, code: true, name: true, categoryId: true } });
    if (wantItemId && !item) fail("The selected item does not exist");
    if (!item && template.item && !info.items.length) item = template.item;
    if (!item && info.items.length > 1) fail(`${qc.refNo} has ${info.items.length} items — pick the item to inspect`);
    await assertTemplateFitsItem(template, item);
    const inspected = item;
    const line = namedLine ?? resolveGrnLine(info, null, inspected?.id ?? null, template);
    const sourceQty = line ? line.qty : inspected ? info.items.find((i) => i.id === inspected.id)?.qty ?? null : null;
    const lotQty = gateQty ?? d.inspectedQty ?? dec(qc.inspectedQty) ?? sourceQty;
    if (lotQty === null || lotQty === undefined || !(lotQty > 0)) fail("Enter the lot quantity presented for inspection");
    if (qc.refType === "GRN" && sourceQty !== null && lotQty > sourceQty + QTY_EPS) fail(`Lot quantity ${r3(lotQty)} is more than the ${sourceQty} received on ${qc.refNo}`);
    const plan = planOrFail(template, lotQty);
    const sampleSize = chooseSampleSize(plan, d.sampleSize);
    // Readings taken on another item (a re-plan of a multi-item GRN) do not belong to the new one.
    const previousItemId = qc.templateId && qc.measurements.length
      ? qc.grnLine?.itemId ?? parseQcTrail(await tx.auditLog.findMany({ where: { entity: "QualityCheck", entityId: qc.id }, select: { id: true, action: true, createdAt: true } })).itemId
      : null;
    const keepAll = qc.templateId === template.id && !(previousItemId !== null && inspected !== null && previousItemId !== inspected.id);
    const lost = qc.measurements.filter((m) => !keepAll || m.sampleNo > sampleSize).length;
    if (lost && !d.reset) {
      fail(`${lost} reading${lost === 1 ? "" : "s"} already recorded would be discarded — confirm to reset them`, 409);
    }
    if (lost) {
      await tx.qualityMeasurement.deleteMany({
        where: { checkId: qc.id, ...(keepAll ? { sampleNo: { gt: sampleSize } } : {}) },
      });
    }
    // Readings that remain are judged on the revision applied now; with none left the next reading freezes it.
    const kept = qc.measurements.length - lost;
    const freeze = kept > 0 ? freezeData(template) : { templateRevision: null, templateSnapshot: null };
    await tx.qualityCheck.update({
      where: { id: qc.id },
      data: { templateId: template.id, inspectedQty: r3(lotQty), sampleSize, grnLineId: line?.id ?? (gate ? qc.grnLineId : null), ...freeze },
    });
    await audit(user.email, `TEMPLATE ${template.code} r${template.revision} · n=${sampleSize}${itemMarker(item)}${lost ? ` · ${lost} readings reset` : ""}`, "QualityCheck", qc.id, tx, {
      userId: user.id,
      details: { template: template.code, revision: template.revision, sampleSize, lotQty: r3(lotQty), item: item?.code ?? null, grnLineId: line?.id ?? null, readingsReset: lost, gate },
    });
    return {
      id: qc.id, templateId: template.id, sampleSize, acceptanceNumber: plan.acceptanceNumber, plan: plan.summary, readingsReset: lost,
      grnLineId: line?.id ?? null, frozenRevision: kept > 0 ? template.revision : null,
    };
  });
  return ok(out);
}

/* ───────── readings ───────── */

const readingSchema = z.object({
  parameterId: z.union([z.number(), z.string()]),
  sampleNo: z.union([z.number(), z.string()]),
  value: z.union([z.number(), z.string(), z.null()]).optional(),
  passFail: z.union([z.boolean(), z.string(), z.null()]).optional(),
  text: z.union([z.string(), z.number(), z.null()]).optional(),
  remarks: z.union([z.string(), z.null()]).optional(),
});
// A full grid is samples × parameters; the cap must admit the largest grid a template can produce.
const readingsSchema = z.array(readingSchema).max(MAX_SAMPLES * MAX_PARAMETERS, "Too many readings in one request");
export type RawReading = z.infer<typeof readingSchema>;

function passFailOf(v: RawReading["passFail"]): boolean | null | "bad" {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "boolean") return v;
  const s = v.trim().toUpperCase();
  if (["OK", "PASS", "TRUE", "YES", "1"].includes(s)) return true;
  if (["NG", "FAIL", "FALSE", "NO", "0"].includes(s)) return false;
  return "bad";
}

export type PreparedReading = {
  parameterId: number; sampleNo: number; numericValue: number | null; passFail: boolean | null; textValue: string | null;
  minValue: number | null; maxValue: number | null; result: "OK" | "NG"; remarks: string | null;
};

/** Validate raw cells against the template; blank cells are dropped, every kept cell is judged OK / NG. */
export function prepareReadings(params: ParamSpec[], raw: RawReading[], sampleSize: number): PreparedReading[] {
  const byId = new Map(params.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const out: PreparedReading[] = [];
  for (const r of raw) {
    const parameterId = posInt(r.parameterId);
    const p = parameterId ? byId.get(parameterId) : undefined;
    if (!p) fail("A reading refers to a parameter that is not on this inspection's template");
    const sampleNo = Number(r.sampleNo);
    if (!Number.isInteger(sampleNo) || sampleNo < 1 || sampleNo > sampleSize) fail(`"${p.name}": sample number must be from 1 to ${sampleSize}`);
    const key = `${p.id}:${sampleNo}`;
    if (seen.has(key)) fail(`"${p.name}" sample ${sampleNo} is entered twice`);
    seen.add(key);
    const remarks = typeof r.remarks === "string" ? r.remarks.trim().slice(0, 200) || null : null;
    let numericValue: number | null = null;
    let passFail: boolean | null = null;
    let textValue: string | null = null;
    if (p.kind === "NUMERIC") {
      const v = parseReading(typeof r.value === "number" || typeof r.value === "string" ? r.value : null);
      if (v !== null && !Number.isFinite(v)) fail(`"${p.name}" sample ${sampleNo}: enter a number`);
      if (v !== null && Math.abs(v) >= 1e9) fail(`"${p.name}" sample ${sampleNo}: the value is out of range`);
      numericValue = v === null ? null : r6(v);
    } else {
      const pf = passFailOf(r.passFail);
      if (pf === "bad") fail(`"${p.name}" sample ${sampleNo}: mark it OK or NG`);
      passFail = pf;
      const t = r.text === undefined || r.text === null ? "" : String(r.text).trim();
      if (t.length > 200) fail(`"${p.name}" sample ${sampleNo}: keep the observation under 200 characters`);
      textValue = t || null;
    }
    const result = judgeReading(p, { value: numericValue, passFail, text: textValue });
    if (!result) continue;
    out.push({
      parameterId: p.id, sampleNo, numericValue, passFail, textValue, remarks, result,
      minValue: p.kind === "NUMERIC" ? p.minValue ?? null : null, maxValue: p.kind === "NUMERIC" ? p.maxValue ?? null : null,
    });
  }
  return out;
}

async function replaceReadings(tx: Tx, checkId: number, rows: PreparedReading[]) {
  await tx.qualityMeasurement.deleteMany({ where: { checkId } });
  if (rows.length) await tx.qualityMeasurement.createMany({ data: rows.map((r) => ({ ...r, checkId })) });
}

/** Acceptance number (and a consistency check of the stored sample size against the template's plan). */
function planForQc(qc: QcFull): SamplingPlan {
  // Frozen inspections keep the sampling rule of the revision they were frozen on.
  const judged = judgedTemplate(qc);
  if (!judged) fail(`${qc.number} has no template`);
  const lot = dec(qc.inspectedQty);
  const res = samplingPlan(judged.sampling, lot);
  if (!res.ok) fail(res.error);
  if (!res.plan.adjustable && qc.sampleSize !== res.plan.sampleSize) {
    fail(`Template ${judged.code} ${judged.frozen ? `r${judged.revision}` : "now"} prescribes a sample of ${res.plan.sampleSize} (this inspection has ${qc.sampleSize}) — re-apply the template to resize the sample`, 409);
  }
  return res.plan;
}

function evaluationOf(qc: QcFull, plan: SamplingPlan, readings: ReadingRecord[]): Evaluation {
  const params = judgedTemplate(qc)?.params ?? [];
  return evaluateReadings(params, readings, qc.sampleSize ?? plan.sampleSize, plan.acceptanceNumber);
}

/** The readings version the grid was loaded with (InspectionView.readingsVersion); omitted = no check. */
const baseVersionIn = z.union([z.string().max(40), z.null()]).optional();
const measurementsSchema = z.object({ measurements: readingsSchema, baseVersion: baseVersionIn });

/** POST /quality/:id/measurements — save the whole grid (replaces the previous readings) while pending. */
export async function saveMeasurements(qcId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(measurementsSchema, body);
  const out = await prisma.$transaction(async (tx) => {
    const qc = await loadQc(qcId, user, tx);
    assertPending(qc);
    if (!qc.template || !qc.sampleSize) fail(`${qc.number} has no template — apply one before recording readings`);
    const plan = planForQc(qc);
    const judged = judgedTemplate(qc)!;
    const rows = prepareReadings(judged.params, d.measurements, qc.sampleSize);
    // The first reading freezes the template revision the inspection is judged against.
    const freeze = !judged.frozen && rows.length ? freezeData(qc.template) : null;
    // Claim the row (a write takes SQLite's lock) so a result recorded meanwhile is not followed by stray readings.
    const claim = await tx.qualityCheck.updateMany({
      where: { id: qc.id, result: "PENDING", templateId: qc.templateId, ...(freeze ? { templateSnapshot: null } : {}) },
      data: { sampleSize: qc.sampleSize, ...(freeze ?? {}) },
    });
    if (claim.count !== 1) fail(`${qc.number} was recorded or re-planned while you were entering readings — reload it`, 409);
    // The grid sends every cell, so saving over someone else's newer readings would silently erase them.
    await assertReadingsVersion(tx, qc, d.baseVersion);
    await replaceReadings(tx, qc.id, rows);
    await audit(user.email, `MEASURE ${rows.length} reading${rows.length === 1 ? "" : "s"}`, "QualityCheck", qc.id, tx);
    return { id: qc.id, saved: rows.length, evaluation: evaluationOf(qc, plan, rows), readingsVersion: await currentReadingsVersion(tx, qc.id) };
  });
  return ok(out);
}

/** The remark a result override leaves on the QC (the audit row carries the same reason). */
export function overrideNote(auto: Evaluation["autoResult"], final: "PASS" | "FAIL", at: Date, by: string, reason: string): string {
  // The business (IST) calendar day: toISOString() is UTC and dated evening overrides a day early.
  return `Result overridden ${auto === "INCOMPLETE" ? "(readings incomplete)" : `from ${auto}`} to ${final} by ${todayISO(at)} ${by}: ${reason}`;
}

/** One summary QualityCheckLine per parameter, so lists, the certificate and other QC consumers stay readable. */
export function summaryLines(params: ParamSpec[], readings: PreparedReading[]): { parameter: string; expected: string; actual: string; result: "PASS" | "FAIL" }[] {
  return params.map((p) => {
    const mine = readings.filter((r) => r.parameterId === p.id);
    return {
      parameter: (p.unit ? `${p.name} (${p.unit})` : p.name).slice(0, 190), expected: specText(p).slice(0, 190),
      actual: readingSummary(p, mine).slice(0, 190), result: mine.some((r) => r.result === "NG") ? "FAIL" : "PASS",
    };
  });
}

const evaluateSchema = z.object({
  measurements: readingsSchema.optional(),
  result: z.union([z.enum(["PASS", "FAIL"]), z.literal(""), z.null()]).optional(),
  overrideReason: text(500),
  acceptedQty: numIn,
  rejectedQty: numIn,
  remarks: text(2000),
  preview: flag,
  baseVersion: baseVersionIn,
});

/**
 * POST /quality/:id/evaluate — the automatic result from the readings (critical NG → FAIL;
 * non-critical NG above the acceptance number → FAIL; else PASS), optionally overridden by the
 * inspector with a reason (audited), plus the accepted / rejected quantities. Finalises the QC.
 */
export async function evaluateInspection(qcId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(evaluateSchema, body);
  const out = await prisma.$transaction(async (tx) => {
    const qc = await loadQc(qcId, user, tx);
    assertPending(qc);
    if (!qc.template || !qc.sampleSize) fail(`${qc.number} has no template — apply one, or record the result on the free-form check`);
    const plan = planForQc(qc);
    const judged = judgedTemplate(qc)!;
    const params = judged.params;
    let readings: PreparedReading[];
    if (d.measurements) {
      readings = prepareReadings(params, d.measurements, qc.sampleSize);
    } else {
      readings = qc.measurements.map((m) => ({
        parameterId: m.parameterId, sampleNo: m.sampleNo, numericValue: dec(m.numericValue), passFail: m.passFail, textValue: m.textValue,
        minValue: dec(m.minValue), maxValue: dec(m.maxValue), result: m.result, remarks: m.remarks,
      }));
    }
    const evaluation = evaluationOf(qc, plan, readings);
    const auto = evaluation.autoResult;
    const lot = dec(qc.inspectedQty);
    const suggested = auto === "PASS" ? { acceptedQty: lot ?? 0, rejectedQty: 0 } : { acceptedQty: 0, rejectedQty: lot ?? 0 };
    if (d.preview) return { id: qc.id, preview: true, evaluation, suggested };

    const final = d.result || (auto === "INCOMPLETE" ? null : auto);
    if (!final) {
      fail(`${evaluation.missingCount} required reading${evaluation.missingCount === 1 ? " is" : "s are"} missing (first: ${evaluation.missing[0]?.name} on sample ${evaluation.missing[0]?.sampleNo}). Record them, or give a FAIL result with a reason.`);
    }
    if (final === "PASS" && !evaluation.complete) {
      fail(`A lot can only pass with every required reading recorded — ${evaluation.missingCount} missing (first: ${evaluation.missing[0]?.name} on sample ${evaluation.missing[0]?.sampleNo})`);
    }
    const overridden = final !== auto;
    const reason = d.overrideReason?.trim() ?? "";
    if (overridden && reason.length < 5) {
      fail(`The readings give ${auto === "INCOMPLETE" ? "no result yet" : auto}. Give a reason (at least 5 characters) to record ${final} instead.`);
    }
    let accepted = d.acceptedQty ?? null;
    let rejected = d.rejectedQty ?? null;
    if (accepted === null && rejected === null) {
      accepted = final === "PASS" ? lot ?? 0 : 0;
      rejected = final === "PASS" ? 0 : lot ?? 0;
    } else if (accepted === null) {
      accepted = lot !== null ? r3(lot - (rejected ?? 0)) : 0;
    } else if (rejected === null) {
      rejected = lot !== null ? r3(lot - accepted) : 0;
    }
    if (accepted === null || rejected === null) fail("Enter the accepted and rejected quantities");
    if (accepted < 0 || rejected < 0) fail("Accepted and rejected quantities cannot be negative");
    if (lot !== null && Math.abs(accepted + rejected - lot) > QTY_EPS) {
      fail(`Accepted (${r3(accepted)}) + rejected (${r3(rejected)}) must equal the lot quantity ${r3(lot)}`);
    }
    if (final === "FAIL" && !(rejected > 0)) fail("A failed lot must have a rejected quantity");
    if (final === "PASS" && lot !== null && lot > 0 && !(accepted > 0)) fail("A passed lot must have an accepted quantity");

    const note = overridden ? overrideNote(auto, final, new Date(), user.name, reason) : null;
    const remarks = [d.remarks !== undefined ? d.remarks : qc.remarks, note].filter(Boolean).join("\n") || null;
    await assertReadingsVersion(tx, qc, d.baseVersion);
    if (d.measurements) await replaceReadings(tx, qc.id, readings);
    const claim = await tx.qualityCheck.updateMany({
      where: { id: qc.id, result: "PENDING" },
      data: {
        result: final, acceptedQty: r3(accepted), rejectedQty: r3(rejected), remarks,
        inspectorId: qc.inspectorId ?? user.id, inspector: qc.inspector ?? user.name,
        // decided without a saved reading first: the revision it was judged on is frozen now
        ...(judged.frozen ? {} : freezeData(qc.template)),
      },
    });
    if (claim.count !== 1) fail(`${qc.number} was recorded by someone else in the meantime`, 409);
    // Per-parameter summary lines keep the QC readable for list counts, the certificate and other consumers.
    await tx.qualityCheckLine.deleteMany({ where: { qcId: qc.id } });
    const lines = summaryLines(params, readings).map((l) => ({ ...l, qcId: qc.id }));
    if (lines.length) await tx.qualityCheckLine.createMany({ data: lines });
    await audit(
      user.email,
      overridden ? `RESULT_OVERRIDE ${auto}→${final}: ${reason}`.slice(0, 500) : `RESULT ${final} (auto)`,
      "QualityCheck", qc.id, tx,
    );
    // Quarantined lots follow the decision (PASS releases; a FAIL that accepted nothing rejects; a partial result leaves them).
    const lotsSettled = await settleLotsForQualityCheck(tx, qc.id, user);
    if (lotsSettled.released.length || lotsSettled.rejected.length) {
      await audit(user.email, "LOTS_SETTLED", "QualityCheck", qc.id, tx, { userId: user.id, details: { result: final, released: lotsSettled.released, rejected: lotsSettled.rejected } });
    }
    if (final === "FAIL") {
      await notifyRoles(["ADMIN", "MANAGER"], {
        type: "INFO", title: `${qc.number} failed inspection`, body: `${qc.refType} ${qc.refNo} · ${evaluation.reasons[0] ?? ""}`.slice(0, 300), link: `/quality/${qc.id}`,
      }, tx);
    }
    return {
      id: qc.id, result: final, autoResult: auto, overridden, acceptedQty: r3(accepted), rejectedQty: r3(rejected), evaluation,
      ncrSuggested: final === "FAIL" || rejected > 0,
      templateRevision: judged.revision, lotsReleased: lotsSettled.released, lotsRejected: lotsSettled.rejected,
    };
  });
  return ok(out);
}

/**
 * POST /quality/:id/result for a template-driven QC: the verdict must agree with the readings, or
 * carry an override reason. Returns null for free-form QCs so the built-in handler keeps them.
 */
export async function templateResultOrNull(qcId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response | null> {
  const qc = await prisma.qualityCheck.findUnique({ where: { id: qcId }, select: { templateId: true } });
  if (!qc?.templateId) return null;
  const verdict = qcVerdictSchema.safeParse(body.result);
  if (!verdict.success) return bad("Explicit result ('PASS' or 'FAIL') is required", 400);
  return evaluateInspection(qcId, {
    result: verdict.data, overrideReason: body.overrideReason ?? body.reason, acceptedQty: body.acceptedQty, rejectedQty: body.rejectedQty,
  }, user);
}

/* ───────── read model for pages / GET /quality/:id/inspection ───────── */

export type TemplateHeader = {
  id: number; code: string; name: string; stage: QualityStageKey; revision: number; isActive: boolean; instructions: string | null;
  itemId: number | null; categoryId: number | null; processId: number | null;
  item: { id: number; code: string; name: string } | null; category: { id: number; name: string } | null; process: { id: number; code: string; name: string } | null;
  samplingMethod: string; sampleSize: number | null; samplePercent: number | null; aqlLevel: string | null; updatedAt: string;
};

function templateHeaderOf(t: TemplateFull): TemplateHeader {
  return {
    id: t.id, code: t.code, name: t.name, stage: t.stage, revision: t.revision, isActive: t.isActive, instructions: t.instructions,
    itemId: t.itemId, categoryId: t.categoryId, processId: t.processId,
    item: t.item ? { id: t.item.id, code: t.item.code, name: t.item.name } : null, category: t.category, process: t.process,
    ...samplingOf(t), updatedAt: t.updatedAt.toISOString(),
  };
}

export type InspectionView = {
  qc: {
    id: number; number: string; date: string; refType: string; refNo: string; result: string; inspector: string | null;
    inspectorName: string | null; remarks: string | null; templateId: number | null; sampleSize: number | null; inspectedQty: number | null;
    acceptedQty: number | null; rejectedQty: number | null; legacyLineCount: number;
  };
  source: QcSourceInfo;
  item: { id: number; code: string; name: string; categoryId: number | null; uom: string | null } | null;
  stage: QualityStageKey;
  template: TemplateHeader | null;
  /** Template revision the result was recorded under (decided QCs; null when the trail cannot tell). */
  decidedRevision: number | null;
  /**
   * Parameters as the readings were judged: for a decided QC the numeric limits come from the readings'
   * snapshot, so later template revisions do not rewrite the record. Pending QCs show the current template.
   */
  parameters: ParamSpec[];
  measurements: { parameterId: number; sampleNo: number; numericValue: number | null; passFail: boolean | null; textValue: string | null; result: "OK" | "NG"; remarks: string | null; minValue: number | null; maxValue: number | null }[];
  /** Pass back as baseVersion when saving the grid; a different version means someone else saved in between. */
  readingsVersion: string;
  plan: SamplingPlan | null;
  planError: string | null;
  evaluation: Evaluation | null;
  /** The decision as recorded (automatic result at that moment, override and reason), from the audit trail. */
  decision: QcDecision | null;
  ncrs: { id: number; number: string; status: string; disposition: string | null; date: string; qty: number }[];
  /** Revision the inspection is frozen on (first reading / decision); null while nothing froze it yet. */
  frozenRevision: number | null;
  /** Round-3 QC gate facts (stage, derived status, GRN line, decision, disposition). */
  gate: InspectionGate;
};

export type InspectionGate = {
  isGate: boolean; autoCreated: boolean; stage: string | null; derived: QcDerivedStatus;
  grnLine: { id: number; itemId: number; code: string; qty: number } | null;
  operationId: number | null; dispatchId: number | null;
  inspectionStartedAt: string | null; decidedAt: string | null; decidedBy: string | null;
  rejectDisposition: string | null; reworkQty: number | null; scrapQty: number | null; dispositionPostedAt: string | null;
};

/** Numeric limits from the readings' snapshot when they differ from the template's current ones. */
export function paramsAsJudged(params: ParamSpec[], readings: { parameterId: number; minValue: number | null; maxValue: number | null }[]): ParamSpec[] {
  return params.map((p) => {
    if (p.kind !== "NUMERIC") return p;
    const mine = readings.filter((m) => m.parameterId === p.id);
    if (!mine.length) return p;
    const { minValue, maxValue } = mine[0];
    if (mine.some((m) => m.minValue !== minValue || m.maxValue !== maxValue)) return p;
    if (minValue === (p.minValue ?? null) && maxValue === (p.maxValue ?? null)) return p;
    const nominal = p.nominal ?? null;
    const nominalFits = nominal !== null && (minValue === null || nominal >= minValue) && (maxValue === null || nominal <= maxValue);
    return { ...p, minValue, maxValue, nominal: nominalFits ? nominal : null };
  });
}

/**
 * Revision of a template in force when a decision was recorded: the last "REVISE rA→rB" logged before
 * the decision's audit row (ids order rows exactly; timestamps can tie), never below the planned one.
 */
async function revisionAt(templateId: number, decision: QcDecision, planned: number | null, db: DbClient): Promise<number | null> {
  const before: Prisma.AuditLogWhereInput = decision.auditId !== null ? { id: { lt: decision.auditId } } : { createdAt: { lte: new Date(decision.at) } };
  const revisions = await db.auditLog.findMany({
    where: { AND: [{ entity: "QualityTemplate", entityId: templateId, action: { startsWith: "REVISE r" } }, before] },
    select: { action: true },
  });
  let last: number | null = null;
  for (const r of revisions) {
    const m = /^REVISE r\d+→r(\d+)/.exec(r.action);
    if (m) last = Math.max(last ?? 0, Number(m[1]));
  }
  if (last === null) return planned;
  return Math.max(last, planned ?? 0);
}

export async function inspectionView(qcId: number, user: SessionUser, db: DbClient = prisma): Promise<InspectionView> {
  const qc = await loadQc(qcId, user, db);
  const source = await loadSourceInfo(qc, db);
  const template = qc.template;
  const trail = template
    ? parseQcTrail(await db.auditLog.findMany({ where: { entity: "QualityCheck", entityId: qc.id }, select: { id: true, action: true, createdAt: true, userEmail: true } }))
    : { itemId: null, plannedRevision: null, decision: null };
  // The GRN line names the item (round 3); older checks carry it in the audit trail.
  const explicitItemId = qc.grnLine?.itemId ?? trail.itemId;
  const sourceItem = pickSourceItem(source, template, explicitItemId);
  const recordedItem = !sourceItem && explicitItemId
    ? await db.item.findUnique({ where: { id: explicitItemId }, select: { id: true, code: true, name: true, categoryId: true, uom: { select: { code: true } } } })
    : null;
  const item = sourceItem
    ? { id: sourceItem.id, code: sourceItem.code, name: sourceItem.name, categoryId: sourceItem.categoryId, uom: sourceItem.uom }
    : recordedItem ? { id: recordedItem.id, code: recordedItem.code, name: recordedItem.name, categoryId: recordedItem.categoryId, uom: recordedItem.uom?.code ?? null }
      : template?.item ? { id: template.item.id, code: template.item.code, name: template.item.name, categoryId: template.item.categoryId, uom: null } : null;
  const decided = qc.result !== "PENDING";
  const decision = decided && trail.decision?.result === qc.result ? trail.decision : null;
  const judged = judgedTemplate(qc);
  let plan: SamplingPlan | null = null;
  let planError: string | null = null;
  if (judged) {
    const res = samplingPlan(judged.sampling, dec(qc.inspectedQty));
    if (res.ok) plan = res.plan;
    else planError = res.error;
    if (plan && !plan.adjustable && qc.result === "PENDING" && qc.sampleSize !== plan.sampleSize) {
      planError = `Template ${judged.code} ${judged.frozen ? `r${judged.revision}` : "now"} prescribes a sample of ${plan.sampleSize} (this inspection has ${qc.sampleSize}) — re-apply the template to resize it`;
    }
  }
  const measurements = qc.measurements.map((m) => ({
    parameterId: m.parameterId, sampleNo: m.sampleNo, numericValue: dec(m.numericValue), passFail: m.passFail, textValue: m.textValue,
    result: m.result, remarks: m.remarks, minValue: dec(m.minValue), maxValue: dec(m.maxValue),
  }));
  const current = judged ? judged.params : [];
  // A frozen snapshot is exactly what was judged; older decided checks rebuild the limits from the readings.
  const parameters = decided && !judged?.frozen ? paramsAsJudged(current, measurements) : current;
  const evaluation = judged && qc.sampleSize
    ? evaluateReadings(parameters, measurements, qc.sampleSize, plan?.acceptanceNumber ?? 0)
    : null;
  // frozenRevision: what the readings were judged on; decidedRevision: what was in force when the result was recorded.
  const frozenRevision = judged?.frozen ? judged.revision : null;
  const decidedRevision = template && decision ? await revisionAt(template.id, decision, trail.plannedRevision, db) : null;
  const ncrs = await db.qualityNcr.findMany({ where: { checkId: qc.id }, orderBy: { id: "asc" }, select: { id: true, number: true, status: true, disposition: true, date: true, qty: true } });
  const decidedBy = qc.decidedById ? await db.user.findUnique({ where: { id: qc.decidedById }, select: { name: true } }) : null;
  const line = qc.grnLineId ? source.lines.find((l) => l.id === qc.grnLineId) ?? null : null;
  const gate: InspectionGate = {
    isGate: isGateCheck(qc), autoCreated: qc.autoCreated, stage: qc.stage, derived: qcDerivedStatus(qc),
    grnLine: line ? { id: line.id, itemId: line.itemId, code: line.code, qty: line.qty } : null,
    operationId: qc.operationId, dispatchId: qc.dispatchId,
    inspectionStartedAt: qc.inspectionStartedAt?.toISOString() ?? null, decidedAt: qc.decidedAt?.toISOString() ?? null, decidedBy: decidedBy?.name ?? null,
    rejectDisposition: qc.rejectDisposition, reworkQty: dec(qc.reworkQty), scrapQty: dec(qc.scrapQty), dispositionPostedAt: qc.dispositionPostedAt?.toISOString() ?? null,
  };
  return {
    qc: {
      id: qc.id, number: qc.number, date: qc.date.toISOString(), refType: qc.refType, refNo: qc.refNo, result: qc.result, inspector: qc.inspector,
      inspectorName: qc.inspectorUser?.name ?? null, remarks: qc.remarks, templateId: qc.templateId, sampleSize: qc.sampleSize,
      inspectedQty: dec(qc.inspectedQty), acceptedQty: dec(qc.acceptedQty), rejectedQty: dec(qc.rejectedQty), legacyLineCount: qc.lines.length,
    },
    source, item,
    stage: (isQualityStage(qc.stage) ? qc.stage : null) ?? template?.stage ?? stageForSource(qc.refType, source.jobcardStatus),
    template: template ? templateHeaderOf(template) : null,
    decidedRevision,
    parameters,
    measurements, readingsVersion: readingsVersionOf(qc.measurements), plan, planError, evaluation, decision,
    ncrs: ncrs.map((n) => ({ id: n.id, number: n.number, status: n.status, disposition: n.disposition, date: n.date.toISOString(), qty: Number(n.qty) })),
    frozenRevision, gate,
  };
}

export async function getInspection(qcId: number, user: SessionUser): Promise<Response> {
  return ok(await inspectionView(qcId, user));
}

/** Prefill for "Create NCR" from a QC: links, item, party, quantity and a description of the NG readings. */
export function ncrPrefillFromView(v: InspectionView) {
  const ng = v.evaluation?.criticalNg ?? [];
  const byParam = new Map(v.parameters.map((p) => [p.id, p]));
  const ngLines: string[] = [];
  for (const m of v.measurements.filter((x) => x.result === "NG").slice(0, 8)) {
    const p = byParam.get(m.parameterId);
    if (!p) continue;
    const val = p.kind === "NUMERIC" ? `${m.numericValue}${p.unit ? ` ${p.unit}` : ""} vs ${specText(p)}` : m.textValue ?? "NG";
    ngLines.push(`${p.isCritical ? "Critical " : ""}${p.name} — sample ${m.sampleNo}: ${val}`);
  }
  const head = `${v.qc.number} ${v.qc.result === "PENDING" ? "(pending)" : v.qc.result} · ${v.qc.refType} ${v.qc.refNo}${v.item ? ` · ${v.item.code} ${v.item.name}` : ""}`;
  const firstDefect = ng[0] ? byParam.get(ng[0].parameterId) : undefined;
  return {
    checkId: v.qc.id,
    itemId: v.item?.id ?? null,
    partyId: v.source.partyId,
    jobcardId: v.source.jobcardId,
    source: ncrSourceForStage(v.stage),
    qty: v.qc.rejectedQty ?? 0,
    defectType: firstDefect?.kind === "NUMERIC" ? "Dimensional" : "",
    description: [head, ...ngLines].join("\n").slice(0, 2000),
  };
}

/* ═════════════════════════ NCRs ═════════════════════════ */

export async function ncrWhereForUser(user: SessionUser, db: DbClient = prisma): Promise<Prisma.QualityNcrWhereInput> {
  if (INTERNAL_ROLES.includes(user.role)) return {};
  if (!can(user.role, "quality", "read")) return { id: -1 };
  const qcScope = await qualityWhereForUser(user, db);
  const jcScope = await jobcardWhereForUser(user, db);
  return { OR: [{ ownerId: user.id }, { createdById: user.id }, { qualityCheck: { is: qcScope } }, { jobcard: { is: jcScope } }] };
}

const NCR_INCLUDE = {
  item: { select: { id: true, code: true, name: true } },
  party: { select: { id: true, code: true, name: true, type: true } },
  lot: { select: { id: true, lotNo: true } },
  jobcard: { select: { id: true, number: true } },
  qualityCheck: { select: { id: true, number: true, result: true, refType: true, refNo: true } },
  owner: { select: { id: true, name: true } },
} satisfies Prisma.QualityNcrInclude;

const ncrSchema = z.object({
  date: z.union([z.string(), z.null()]).optional(),
  source: z.union([z.enum(NCR_SOURCES), z.literal(""), z.null()]).optional(),
  checkId: idIn, itemId: idIn, partyId: idIn, lotId: idIn, jobcardId: idIn, ownerId: idIn,
  description: text(2000),
  defectType: text(100),
  qty: numIn,
  disposition: z.union([z.enum(NCR_DISPOSITIONS), z.literal(""), z.null()]).optional(),
  rootCause: text(4000),
  correctiveAction: text(4000),
  preventiveAction: text(4000),
  costImpact: numIn,
});
type NcrInput = z.infer<typeof ncrSchema>;

async function assertNcrRefs(d: Partial<NcrInput>, user: SessionUser, db: DbClient, merged: { itemId: number | null; partyId: number | null; disposition: string | null }) {
  if (d.itemId && !(await db.item.findUnique({ where: { id: d.itemId }, select: { id: true } }))) fail("The selected item does not exist");
  if (d.partyId && !(await db.party.findUnique({ where: { id: d.partyId }, select: { id: true } }))) fail("The selected party does not exist");
  if (d.lotId) {
    const lot = await db.inventoryLot.findUnique({ where: { id: d.lotId }, select: { itemId: true, lotNo: true } });
    if (!lot) fail("The selected lot does not exist");
    if (merged.itemId && lot.itemId !== merged.itemId) fail(`Lot ${lot.lotNo} belongs to a different item`);
  }
  if (d.jobcardId) {
    const jc = await db.jobcard.findUnique({ where: { id: d.jobcardId }, select: { id: true, assignedOperatorId: true, projectEngineerId: true } });
    if (!jc) fail("The selected jobcard does not exist");
    if (isJobcardScopedRole(user.role)) await throwIfDenied(await jobcardAccessError(user, jc, db));
  }
  if (d.ownerId) {
    const owner = await db.user.findFirst({ where: { id: d.ownerId, isActive: true, role: { not: "VENDOR" } }, select: { id: true } });
    if (!owner) fail("The NCR owner must be an active internal user");
  }
  if (d.qty !== undefined && d.qty !== null && d.qty < 0) fail("Quantity cannot be negative");
  if (d.costImpact !== undefined && d.costImpact !== null && d.costImpact < 0) fail("Cost impact cannot be negative");
  if (merged.disposition === "RETURN_TO_VENDOR") {
    const party = merged.partyId ? await db.party.findUnique({ where: { id: merged.partyId }, select: { type: true, name: true } }) : null;
    if (!party) fail("Return to vendor needs the supplier on the NCR");
    if (party.type === "CUSTOMER") fail(`${party.name} is a customer — return to vendor needs a supplier`);
  }
}

async function loadNcrForUser(id: number, user: SessionUser, db: DbClient = prisma) {
  const where = await ncrWhereForUser(user, db);
  const ncr = await db.qualityNcr.findFirst({ where: { AND: [{ id }, where] }, include: NCR_INCLUDE });
  if (!ncr) fail("NCR not found", 404);
  return ncr;
}

export async function listNcrs(user: SessionUser, params: URLSearchParams): Promise<Response> {
  const scope = await ncrWhereForUser(user);
  const status = params.get("status");
  const checkId = posInt(params.get("checkId"));
  const rows = await prisma.qualityNcr.findMany({
    where: {
      AND: [
        scope,
        status && (["OPEN", "IN_PROGRESS", "CLOSED"] as string[]).includes(status) ? { status: status as "OPEN" | "IN_PROGRESS" | "CLOSED" } : {},
        checkId ? { checkId } : {},
      ],
    },
    orderBy: { id: "desc" },
    take: 1000,
    include: NCR_INCLUDE,
  });
  return ok(rows);
}

export async function getNcr(id: number, user: SessionUser): Promise<Response> {
  return ok(await loadNcrForUser(id, user));
}

export async function createNcr(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(ncrSchema, body);
  if (!d.description) fail("Describe the non-conformance");
  const out = await prisma.$transaction(async (tx) => {
    let fromQc: InspectionView | null = null;
    if (d.checkId) fromQc = await inspectionView(d.checkId, user, tx);
    const prefill = fromQc ? ncrPrefillFromView(fromQc) : null;
    const itemId = d.itemId !== undefined ? d.itemId : prefill?.itemId ?? null;
    const partyId = d.partyId !== undefined ? d.partyId : prefill?.partyId ?? null;
    const jobcardId = d.jobcardId !== undefined ? d.jobcardId : prefill?.jobcardId ?? null;
    const disposition = d.disposition || null;
    await assertNcrRefs({ ...d, itemId, partyId, jobcardId }, user, tx, { itemId, partyId, disposition });
    const number = await nextNumber("NCR", tx);
    const row = await tx.qualityNcr.create({
      data: {
        number, date: dateOf(d.date), source: d.source || prefill?.source || null, checkId: d.checkId ?? null, itemId, partyId,
        lotId: d.lotId ?? null, jobcardId, description: d.description!, defectType: d.defectType ?? null,
        qty: r3(d.qty ?? prefill?.qty ?? 0), disposition, rootCause: d.rootCause ?? null, correctiveAction: d.correctiveAction ?? null,
        preventiveAction: d.preventiveAction ?? null, costImpact: moneyOrNull(d.costImpact), ownerId: d.ownerId ?? user.id,
        status: "OPEN", createdById: user.id,
      },
    });
    await audit(user.email, `CREATE${fromQc ? ` from ${fromQc.qc.number}` : ""}`, "QualityNcr", row.id, tx);
    if (row.ownerId && row.ownerId !== user.id) {
      await notifyUsers([row.ownerId], { type: "ASSIGNMENT", title: `NCR ${number} assigned to you`, body: d.description!.slice(0, 200), link: `/quality-templates/ncr/${row.id}` }, tx);
    }
    return row;
  });
  return ok({ id: out.id, number: out.number });
}

export async function updateNcr(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (body.status !== undefined) fail("Use Start investigation, Close or Reopen to change an NCR's status");
  const d = parseBody(ncrSchema, body);
  const current = await loadNcrForUser(id, user);
  if (current.status === "CLOSED") fail(`${current.number} is closed — reopen it to make changes`, 409);
  if (d.checkId !== undefined && d.checkId !== current.checkId) fail("The inspection an NCR was raised from cannot be changed");
  if (d.description !== undefined && !d.description) fail("Describe the non-conformance");
  const merged = {
    itemId: d.itemId !== undefined ? d.itemId : current.itemId,
    partyId: d.partyId !== undefined ? d.partyId : current.partyId,
    disposition: d.disposition !== undefined ? d.disposition || null : current.disposition,
  };
  await assertNcrRefs(d, user, prisma, merged);
  const data: Prisma.QualityNcrUncheckedUpdateManyInput = {
    date: d.date !== undefined ? dateOf(d.date) : undefined,
    source: d.source !== undefined ? d.source || null : undefined,
    itemId: d.itemId, partyId: d.partyId, lotId: d.lotId, jobcardId: d.jobcardId, ownerId: d.ownerId ?? undefined,
    description: d.description ?? undefined, defectType: d.defectType, qty: d.qty === undefined ? undefined : r3(d.qty ?? 0),
    disposition: d.disposition !== undefined ? d.disposition || null : undefined,
    rootCause: d.rootCause, correctiveAction: d.correctiveAction, preventiveAction: d.preventiveAction,
    costImpact: d.costImpact === undefined ? undefined : moneyOrNull(d.costImpact),
  };
  await prisma.$transaction(async (tx) => {
    const claim = await tx.qualityNcr.updateMany({ where: { id, status: { not: "CLOSED" } }, data });
    if (claim.count !== 1) fail(`${current.number} was closed in the meantime`, 409);
    await audit(user.email, "UPDATE", "QualityNcr", id, tx);
    if (d.ownerId && d.ownerId !== current.ownerId && d.ownerId !== user.id) {
      await notifyUsers([d.ownerId], { type: "ASSIGNMENT", title: `NCR ${current.number} assigned to you`, body: current.description.slice(0, 200), link: `/quality-templates/ncr/${id}` }, tx);
    }
  });
  return ok({ id });
}

const ncrActionSchema = ncrSchema.extend({ reason: text(500) });

/** NCR status machine: OPEN → IN_PROGRESS → CLOSED; CLOSED → IN_PROGRESS on reopen (managers). */
export async function ncrAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const current = await loadNcrForUser(id, user);
  if (action === "start") {
    if (current.status !== "OPEN") fail(`${current.number} is ${current.status.replace("_", " ").toLowerCase()} — only an open NCR can move to investigation`, 409);
    await prisma.$transaction(async (tx) => {
      const claim = await tx.qualityNcr.updateMany({ where: { id, status: "OPEN" }, data: { status: "IN_PROGRESS", ownerId: current.ownerId ?? user.id } });
      if (claim.count !== 1) fail(`${current.number} changed in the meantime`, 409);
      await audit(user.email, "START", "QualityNcr", id, tx);
    });
    return ok({ id, status: "IN_PROGRESS" });
  }
  if (action === "close") {
    if (current.status === "CLOSED") fail(`${current.number} is already closed`, 409);
    if (!isManager(user) && current.ownerId !== user.id) fail("Only the NCR owner, a manager or an admin can close it", 403);
    const d = parseBody(ncrActionSchema, body);
    const merged = {
      itemId: current.itemId, partyId: current.partyId,
      disposition: d.disposition !== undefined ? d.disposition || null : current.disposition,
      rootCause: d.rootCause !== undefined ? d.rootCause : current.rootCause,
      correctiveAction: d.correctiveAction !== undefined ? d.correctiveAction : current.correctiveAction,
    };
    const blockers = ncrCloseBlockers(merged);
    if (blockers.length) fail(`Record ${blockers.join(", ").replace(/, ([^,]*)$/, " and $1")} before closing ${current.number}`);
    await assertNcrRefs({ costImpact: d.costImpact }, user, prisma, merged);
    await prisma.$transaction(async (tx) => {
      const claim = await tx.qualityNcr.updateMany({
        where: { id, status: { in: ["OPEN", "IN_PROGRESS"] } },
        data: {
          status: "CLOSED", closedAt: new Date(), closedById: user.id, disposition: merged.disposition,
          rootCause: merged.rootCause, correctiveAction: merged.correctiveAction,
          ...(d.preventiveAction !== undefined ? { preventiveAction: d.preventiveAction } : {}),
          ...(d.costImpact !== undefined ? { costImpact: moneyOrNull(d.costImpact) } : {}),
        },
      });
      if (claim.count !== 1) fail(`${current.number} changed in the meantime`, 409);
      await audit(user.email, `CLOSE · ${merged.disposition}`, "QualityNcr", id, tx);
      const creator = await tx.qualityNcr.findUnique({ where: { id }, select: { createdById: true } });
      if (creator?.createdById && creator.createdById !== user.id) {
        await notifyUsers([creator.createdById], { type: "INFO", title: `NCR ${current.number} closed`, body: `Disposition: ${merged.disposition}`, link: `/quality-templates/ncr/${id}` }, tx);
      }
    });
    return ok({ id, status: "CLOSED" });
  }
  if (action === "reopen") {
    if (!isManager(user)) fail("Only a manager or an admin can reopen an NCR", 403);
    if (current.status !== "CLOSED") fail(`${current.number} is not closed`, 409);
    const d = parseBody(ncrActionSchema, body);
    const reason = d.reason?.trim() ?? "";
    if (reason.length < 5) fail("Give a reason (at least 5 characters) for reopening the NCR");
    await prisma.$transaction(async (tx) => {
      const claim = await tx.qualityNcr.updateMany({ where: { id, status: "CLOSED" }, data: { status: "IN_PROGRESS", closedAt: null, closedById: null } });
      if (claim.count !== 1) fail(`${current.number} changed in the meantime`, 409);
      await audit(user.email, `REOPEN: ${reason}`.slice(0, 500), "QualityNcr", id, tx);
      if (current.ownerId && current.ownerId !== user.id) {
        await notifyUsers([current.ownerId], { type: "ASSIGNMENT", title: `NCR ${current.number} reopened`, body: reason, link: `/quality-templates/ncr/${id}` }, tx);
      }
    });
    return ok({ id, status: "IN_PROGRESS" });
  }
  return bad(`Unknown NCR action: ${action}`, 404);
}

export async function deleteNcr(id: number, user: SessionUser): Promise<Response> {
  if (!isManager(user)) fail("Only a manager or an admin can delete an NCR", 403);
  const current = await loadNcrForUser(id, user);
  if (current.status !== "OPEN") fail(`${current.number} is ${current.status.replace("_", " ").toLowerCase()} — only an open NCR raised in error can be deleted`, 409);
  await prisma.$transaction(async (tx) => {
    const gone = await tx.qualityNcr.deleteMany({ where: { id, status: "OPEN" } });
    if (gone.count !== 1) fail(`${current.number} changed in the meantime`, 409);
    await audit(user.email, `DELETE ${current.number}`, "QualityNcr", id, tx);
  });
  return ok({ id, deleted: true });
}

/** Re-exported for pages that show the matched-by reason. */
export type { MatchedBy };

/* ═════════════════════════ page loaders (server components) ═════════════════════════ */

export type SourceOption = {
  refType: "GRN" | "JOBCARD" | "PRODUCTION"; id: number; number: string; date: string; status: string;
  partyName: string | null; jobcardStatus: string | null; items: SourceItem[];
  /** GRN lines (round 3: a multi-line GRN inspection names its line); empty for other sources. */
  lines?: SourceLine[];
};

/** Recent GRNs, jobcards and production batches the user may inspect, with their items and lot quantities. */
export async function inspectionSourceOptions(user: SessionUser, db: DbClient = prisma): Promise<SourceOption[]> {
  const internal = INTERNAL_ROLES.includes(user.role);
  const jcScope = await jobcardWhereForUser(user, db);
  const [grns, jobcards, batches] = await Promise.all([
    db.gRN.findMany({
      where: internal ? {} : { vendorWorkOrder: { is: { jobcard: { is: jcScope } } } },
      orderBy: { id: "desc" }, take: 200,
      include: {
        party: { select: { name: true } }, lines: { orderBy: { id: "asc" }, include: { item: { select: ITEM_SELECT } } },
        vendorWorkOrder: { select: { jobcard: { select: { status: true } } } },
      },
    }),
    db.jobcard.findMany({
      where: { AND: [jcScope, { status: { not: "CANCELLED" } }] }, orderBy: { id: "desc" }, take: 300,
      include: { party: { select: { name: true } }, item: { select: ITEM_SELECT } },
    }),
    db.productionBatch.findMany({
      where: isJobcardScopedRole(user.role) ? { jobcard: { is: jcScope } } : {}, orderBy: { id: "desc" }, take: 200,
      include: { item: { select: ITEM_SELECT }, jobcard: { select: { status: true, party: { select: { name: true } } } } },
    }),
  ]);
  const itemOf = (it: { id: number; code: string; name: string; categoryId: number | null; uom: { code: string } | null }, qty: number): SourceItem => ({
    id: it.id, code: it.code, name: it.name, categoryId: it.categoryId, uom: it.uom?.code ?? null, qty: r3(qty),
  });
  const out: SourceOption[] = [];
  for (const g of grns) {
    const items: SourceItem[] = [];
    for (const l of g.lines) {
      const hit = items.find((x) => x.id === l.item.id);
      if (hit) hit.qty = r3(hit.qty + Number(l.qty));
      else items.push(itemOf(l.item, Number(l.qty)));
    }
    out.push({
      refType: "GRN", id: g.id, number: g.number, date: g.date.toISOString(), status: g.status, partyName: g.party.name,
      jobcardStatus: g.vendorWorkOrder?.jobcard?.status ?? null, items,
      lines: g.lines.map((l) => ({ id: l.id, itemId: l.item.id, code: l.item.code, name: l.item.name, qty: r3(Number(l.qty)), uom: l.item.uom?.code ?? null })),
    });
  }
  for (const j of jobcards) {
    out.push({
      refType: "JOBCARD", id: j.id, number: j.number, date: j.date.toISOString(), status: j.status, partyName: j.party?.name ?? null,
      jobcardStatus: j.status, items: j.item ? [itemOf(j.item, Number(j.qtyProduced) > 0 ? Number(j.qtyProduced) : Number(j.qtyOrdered))] : [],
    });
  }
  for (const b of batches) {
    out.push({
      refType: "PRODUCTION", id: b.id, number: b.number, date: b.date.toISOString(), status: b.status, partyName: b.jobcard?.party?.name ?? null,
      jobcardStatus: b.jobcard?.status ?? null, items: [itemOf(b.item, Number(b.qtyProduced) > 0 ? Number(b.qtyProduced) : Number(b.qtyPlanned))],
    });
  }
  return out;
}

export type NcrFormOptions = {
  items: { value: number; label: string; sub: string }[];
  parties: { value: number; label: string; sub: string; type: string }[];
  jobcards: { value: number; label: string; sub: string }[];
  users: { value: number; label: string; sub: string }[];
};

/** Choices for the NCR form; jobcards are limited to the user's scope. */
export async function ncrFormOptions(user: SessionUser, db: DbClient = prisma): Promise<NcrFormOptions> {
  const jcScope = await jobcardWhereForUser(user, db);
  const [items, parties, jobcards, users] = await Promise.all([
    db.item.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true } }),
    db.party.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, code: true, name: true, type: true } }),
    db.jobcard.findMany({ where: jcScope, orderBy: { id: "desc" }, take: 300, select: { id: true, number: true, itemDescription: true } }),
    db.user.findMany({ where: { isActive: true, role: { not: "VENDOR" } }, orderBy: { name: "asc" }, select: { id: true, name: true, role: true } }),
  ]);
  return {
    items: items.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, sub: i.code })),
    parties: parties.map((p) => ({ value: p.id, label: p.name, sub: `${p.code} · ${p.type.toLowerCase()}`, type: p.type })),
    jobcards: jobcards.map((j) => ({ value: j.id, label: j.number, sub: j.itemDescription })),
    users: users.map((u) => ({ value: u.id, label: u.name, sub: u.role.replace(/_/g, " ").toLowerCase() })),
  };
}

export type QualityOverviewStats = {
  pending: number; templatePending: number; passed30: number; failed30: number; decided30: number;
  openNcrs: number; investigatingNcrs: number; activeTemplates: number;
};

/** KPI strip for the quality pages, within the user's row scope. */
export async function qualityOverviewStats(user: SessionUser, db: DbClient = prisma): Promise<QualityOverviewStats> {
  const qcScope = await qualityWhereForUser(user, db);
  const ncrScope = await ncrWhereForUser(user, db);
  const since = new Date(Date.now() - 30 * 86_400_000);
  const [pending, templatePending, passed30, failed30, openNcrs, investigatingNcrs, activeTemplates] = await Promise.all([
    db.qualityCheck.count({ where: { AND: [qcScope, { result: "PENDING" }] } }),
    db.qualityCheck.count({ where: { AND: [qcScope, { result: "PENDING", templateId: { not: null } }] } }),
    db.qualityCheck.count({ where: { AND: [qcScope, { result: "PASS", date: { gte: since } }] } }),
    db.qualityCheck.count({ where: { AND: [qcScope, { result: "FAIL", date: { gte: since } }] } }),
    db.qualityNcr.count({ where: { AND: [ncrScope, { status: "OPEN" }] } }),
    db.qualityNcr.count({ where: { AND: [ncrScope, { status: "IN_PROGRESS" }] } }),
    db.qualityTemplate.count({ where: { isActive: true } }),
  ]);
  return { pending, templatePending, passed30, failed30, decided30: passed30 + failed30, openNcrs, investigatingNcrs, activeTemplates };
}
