import { z } from "zod";
import type { BomType, Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, isRecord, ok, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { computeBomCosts, explodeBom, findBomCycle, itemAvailability, lineToStockFactor, planBom } from "@/lib/bom";
import { getControls } from "@/lib/controls";
import { assertGrant, grantHolders, hasGrant } from "@/lib/grants";
import { assertProjectExecutable, projectStage } from "@/lib/projectGate";
import { onBomApproved } from "@/lib/materialRequirements";
import { nextNumber } from "@/lib/numbering";
import { notifyUsers } from "@/lib/notify";
import { diffFields } from "@/lib/auditTrail";
import { OPEN_PROJECT_STATUSES } from "@/lib/pm";
import { MAX_SCRAP_PCT, bomStatusLabel, isBomUnapproved, revisionCode } from "@/components/bom/lifecycle";
import type { BomActionPerms, BomFormItem, BomFormOptions, BomFormProject } from "@/components/bom/types";

export type { BomFormItem, BomFormOptions } from "@/components/bom/types";

/* ───────────────────────── input parsing ───────────────────────── */

const BOM_TYPES = ["MANUFACTURE", "KIT"] as const;
const BOM_KIND_VALUES = ["STANDARD", "PROJECT"] as const;
const CODE_RE = /^[A-Z0-9][A-Z0-9/_.-]{0,39}$/;
const MAX_LINES = 300;
const REASON_MIN = 3;
const REASON_MAX = 500;

const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const toNum = (v: unknown) => (blank(v) ? undefined : typeof v === "number" ? v : Number(String(v).replace(/,/g, "").trim()));
const toBool = (v: unknown) => (blank(v) ? undefined : v === true || v === "true" || v === "1" || v === 1 || v === "on" ? true : v === false || v === "false" || v === "0" || v === 0 ? false : v);
const optText = (max: number) =>
  z.preprocess((v) => (blank(v) ? undefined : String(v).trim()), z.string().max(max, `must be at most ${max} characters`).optional());
const optId = z.preprocess(toNum, z.number({ error: "is not a valid selection" }).int("is not a valid selection").positive("is not a valid selection").optional());
// undefined = not sent (keep); null / "" = none (a standard BOM); a number = that project.
const nullableId = z.preprocess(
  (v) => (v === undefined ? undefined : blank(v) || v === "none" ? null : toNum(v)),
  z.number({ error: "is not a valid selection" }).int("is not a valid selection").positive("is not a valid selection").nullable().optional(),
);

const lineSchema = z.object({
  id: optId,
  itemId: z.preprocess(toNum, z.number({ error: "pick a component item" }).int("pick a component item").positive("pick a component item")),
  qty: z.preprocess(toNum, z.number({ error: "enter the quantity per finished unit" }).gt(0, "must be greater than 0").max(1e9, "is too large")),
  size: optText(100),
  uomId: optId,
  make: optText(100),
  vendorId: optId,
  rate: z.preprocess(toNum, z.number({ error: "must be a number" }).min(0, "cannot be negative").max(1e12, "is too large").optional()),
  scrapPct: z.preprocess(toNum, z.number({ error: "must be a number" }).min(0, "must be between 0 and 100").max(100, "must be between 0 and 100").optional()),
  remarks: optText(500),
});

const bomSchema = z.object({
  code: optText(40),
  name: optText(200),
  finishedItemId: z.preprocess(toNum, z.number({ error: "select the finished item" }).int("select the finished item").positive("select the finished item").optional()),
  bomType: z.preprocess((v) => (blank(v) ? undefined : String(v).trim().toUpperCase()), z.enum(BOM_TYPES, { error: "must be Manufacture or Kit" }).optional()),
  isActive: z.preprocess(toBool, z.boolean({ error: "must be yes or no" }).optional()),
  notes: optText(2000),
  replaceActive: z.preprocess(toBool, z.boolean().optional()),
  projectId: nullableId,
  kind: z.preprocess((v) => (blank(v) ? undefined : String(v).trim().toUpperCase()), z.enum(BOM_KIND_VALUES, { error: "must be Standard or Project" }).optional()),
  lines: z.array(lineSchema).max(MAX_LINES, `a BOM can have at most ${MAX_LINES} lines`).optional(),
});

type BomInput = z.infer<typeof bomSchema>;
type LineInput = z.infer<typeof lineSchema>;

const FIELD_LABEL: Record<string, string> = {
  code: "BOM code", name: "Name", finishedItemId: "Finished item", bomType: "BOM type", isActive: "Active", notes: "Notes",
  projectId: "Project", kind: "BOM kind",
  itemId: "Component", qty: "Qty per unit", size: "Size", uomId: "UOM", make: "Make", vendorId: "Vendor",
  rate: "Rate", scrapPct: "Scrap %", remarks: "Remarks", id: "Line",
};

/** Drop fully blank editor rows (the form always keeps a trailing empty row). */
function meaningfulLines(raw: unknown): unknown[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new HttpError("lines must be a list", 400);
  return raw.filter((l) => !isRecord(l) || Object.entries(l).some(([k, v]) => k !== "id" && k !== "key" && !blank(v)));
}

/** zod parse with messages a user can act on: "Line 3 · Qty per unit: must be greater than 0". */
function parseBomInput(body: Record<string, unknown>): BomInput {
  const res = bomSchema.safeParse({ ...body, lines: meaningfulLines(body.lines) });
  if (res.success) {
    // Process-loss cap (round 3): the schema keeps its 0-100 message; the business limit is 50 %.
    res.data.lines?.forEach((l, i) => {
      if ((l.scrapPct ?? 0) > MAX_SCRAP_PCT) throw new HttpError(`Line ${i + 1} · Scrap %: must be at most ${MAX_SCRAP_PCT}`, 422);
    });
    return res.data;
  }
  const issue = res.error.issues[0];
  const path = issue?.path ?? [];
  let where = "";
  if (path[0] === "lines" && typeof path[1] === "number") {
    where = `Line ${path[1] + 1}${path[2] ? ` · ${FIELD_LABEL[String(path[2])] ?? String(path[2])}` : ""}: `;
  } else if (path.length) {
    where = `${FIELD_LABEL[String(path[0])] ?? String(path[0])}: `;
  }
  throw new HttpError(`${where}${issue?.message ?? "invalid value"}`, 422);
}

function reasonOf(body: Record<string, unknown>, what: string): string {
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < REASON_MIN) throw new HttpError(`Give a reason for ${what} (at least ${REASON_MIN} characters)`, 422);
  if (reason.length > REASON_MAX) throw new HttpError(`The reason must be at most ${REASON_MAX} characters`, 422);
  return reason;
}

/* ───────────────────────── validation ───────────────────────── */

type ActiveConflict = { error: string; code: "ACTIVE_BOM_EXISTS"; activeBom: { id: number; code: string } };

class BomConflict extends HttpError {
  readonly payload: ActiveConflict;
  constructor(payload: ActiveConflict) {
    super(payload.error, 409);
    this.payload = payload;
  }
}

type CurrentBom = Prisma.BomGetPayload<{ include: { items: true; finishedItem: { select: { id: true; code: true; name: true } }; _count: { select: { batches: true } } } }>;

type ResolvedLine = {
  id?: number;
  itemId: number;
  qty: number;
  sequence: number;
  size: string | null;
  uomId: number | null;
  make: string | null;
  vendorId: number | null;
  rate: number | null;
  scrapPct: number;
  remarks: string | null;
};

const r3 = (x: number) => Math.round((x + Number.EPSILON) * 1000) / 1000;
const r4 = (x: number) => Math.round((x + Number.EPSILON) * 10000) / 10000;
const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
const sizeKey = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toUpperCase();

async function resolveLines(
  lines: LineInput[],
  finishedItemId: number,
  current: CurrentBom | null,
  tx: DbClient,
): Promise<ResolvedLine[]> {
  if (!lines.length) throw new HttpError("Add at least one component line", 422);
  const itemIds = [...new Set(lines.map((l) => l.itemId))];
  const vendorIds = [...new Set(lines.map((l) => l.vendorId).filter((v): v is number => !!v))];
  const uomIds = [...new Set(lines.map((l) => l.uomId).filter((v): v is number => !!v))];
  const [items, vendors, uoms] = await Promise.all([
    tx.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, name: true, isActive: true, uomId: true, altUom: true, altFactor: true, uom: { select: { code: true } } } }),
    vendorIds.length ? tx.party.findMany({ where: { id: { in: vendorIds } }, select: { id: true, name: true, type: true, isActive: true } }) : Promise.resolve([]),
    uomIds.length ? tx.uom.findMany({ where: { id: { in: uomIds } }, select: { id: true, code: true } }) : Promise.resolve([]),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const vendorById = new Map(vendors.map((v) => [v.id, v]));
  const uomById = new Map(uoms.map((u) => [u.id, u]));
  const existing = new Map((current?.items ?? []).map((l) => [l.id, l]));
  const seen = new Map<string, number>();

  return lines.map((l, index) => {
    const n = index + 1;
    const item = itemById.get(l.itemId);
    if (!item) throw new HttpError(`Line ${n}: component item not found`, 422);
    if (l.id !== undefined && !existing.has(l.id)) throw new HttpError(`Line ${n}: this row does not belong to the BOM being edited — reload the page`, 422);
    const before = l.id !== undefined ? existing.get(l.id) : undefined;
    if (item.id === finishedItemId) {
      throw new HttpError(`Line ${n}: ${item.code} is the finished item itself — a BOM cannot contain its own output`, 422);
    }
    if (!item.isActive && before?.itemId !== item.id) {
      throw new HttpError(`Line ${n}: item ${item.code} is inactive — activate it in the item master or pick another item`, 422);
    }
    const size = l.size ?? null;
    const key = `${item.id}|${sizeKey(size)}`;
    const dup = seen.get(key);
    if (dup) {
      throw new HttpError(
        `Line ${n} repeats line ${dup} (${item.code}${size ? `, size ${size}` : ""}) — merge them into one row or give each row a different size`,
        422,
      );
    }
    seen.set(key, n);

    let uomId = l.uomId ?? item.uomId ?? null;
    if (l.uomId && item.uomId && l.uomId !== item.uomId) {
      const uom = uomById.get(l.uomId);
      if (!uom) throw new HttpError(`Line ${n}: UOM not found`, 422);
      if (lineToStockFactor({ uomId: l.uomId, uom }, item) === 1) {
        const alt = item.altUom ? ` or its alternate unit ${item.altUom}` : "";
        throw new HttpError(`Line ${n}: ${item.code} is stocked in ${item.uom?.code ?? "its stock unit"}${alt}; ${uom.code} has no conversion — set the alternate unit and factor in the item master first`, 422);
      }
    } else if (l.uomId && !uomById.get(l.uomId)) {
      throw new HttpError(`Line ${n}: UOM not found`, 422);
    }
    if (!uomId) uomId = null;

    let vendorId: number | null = l.vendorId ?? null;
    if (vendorId) {
      const v = vendorById.get(vendorId);
      if (!v) throw new HttpError(`Line ${n}: vendor not found`, 422);
      if (v.type !== "SUPPLIER" && v.type !== "BOTH") throw new HttpError(`Line ${n}: ${v.name} is a customer — pick a supplier as the vendor`, 422);
      if (!v.isActive && before?.vendorId !== v.id) throw new HttpError(`Line ${n}: vendor ${v.name} is inactive`, 422);
    } else {
      vendorId = null;
    }

    return {
      ...(l.id !== undefined ? { id: l.id } : {}),
      itemId: item.id,
      qty: r3(l.qty),
      sequence: n,
      size,
      uomId,
      make: l.make ?? null,
      vendorId,
      rate: l.rate === undefined ? null : r4(l.rate),
      scrapPct: r2(l.scrapPct ?? 0),
      remarks: l.remarks ?? null,
    };
  });
}

async function uniqueCode(base: string, tx: DbClient, excludeId?: number): Promise<string> {
  const clean = base.toUpperCase().replace(/[^A-Z0-9/_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "BOM";
  for (let i = 1; i < 200; i++) {
    const candidate = i === 1 ? clean : `${clean}-${i}`;
    const hit = await tx.bom.findUnique({ where: { code: candidate }, select: { id: true } });
    if (!hit || hit.id === excludeId) return candidate;
  }
  throw new HttpError("Could not generate a free BOM code — enter one", 409);
}

/** Next free number of the BOM series (BOM-YY-NNNNN), skipping codes someone typed by hand. */
async function seriesCode(tx: DbClient): Promise<string> {
  for (let i = 0; i < 25; i++) {
    const code = await nextNumber("BOM", tx);
    const hit = await tx.bom.findUnique({ where: { code }, select: { id: true } });
    if (!hit) return code;
  }
  throw new HttpError("Could not generate a free BOM number — enter a code", 409);
}

async function checkCode(code: string, tx: DbClient, excludeId?: number): Promise<string> {
  const upper = code.trim().toUpperCase();
  if (!CODE_RE.test(upper)) throw new HttpError("BOM code may use letters, digits and / _ . - (max 40, starting with a letter or digit)", 422);
  const hit = await tx.bom.findUnique({ where: { code: upper }, select: { id: true, finishedItem: { select: { code: true } } } });
  if (hit && hit.id !== excludeId) throw new HttpError(`BOM code ${upper} is already used (BOM for ${hit.finishedItem.code})`, 409);
  return upper;
}

/**
 * Enforce one ACTIVE BOM per partition: (finished item, project). A project BOM never deactivates
 * the standard BOM of the item, nor another project's BOM (explosion needs an unambiguous sub-BOM).
 */
async function claimActive(
  finishedItemId: number,
  projectId: number | null,
  bomCode: string,
  itemCode: string,
  replace: boolean,
  tx: DbClient,
  user: SessionUser,
  excludeId?: number,
): Promise<void> {
  const others = await tx.bom.findMany({
    where: { finishedItemId, projectId, isActive: true, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { id: true, code: true },
  });
  if (!others.length) return;
  if (!replace) {
    const scope = projectId ? " for this project" : "";
    throw new BomConflict({
      error: `${itemCode} already has an active BOM${scope} (${others[0].code}). Save this one as inactive, or make it the active BOM — ${others.map((o) => o.code).join(", ")} will then be deactivated.`,
      code: "ACTIVE_BOM_EXISTS",
      activeBom: { id: others[0].id, code: others[0].code },
    });
  }
  for (const o of others) {
    await tx.bom.update({ where: { id: o.id }, data: { isActive: false } });
    await audit(user.email, `DEACTIVATE (replaced by ${bomCode})`, "Bom", o.id, tx, { userId: user.id, details: { replacedBy: bomCode, projectId } });
  }
}

async function assertNoCycle(finishedItemId: number, componentIds: number[], tx: DbClient, excludeId?: number): Promise<void> {
  const cycle = await findBomCycle(finishedItemId, componentIds, tx, excludeId);
  if (cycle) throw new HttpError(`Circular BOM: ${cycle.join(" → ")} — a component cannot (directly or through its own BOM) contain the finished item`, 422);
}

function conflictResponse(err: unknown): Response | null {
  return err instanceof BomConflict ? ok(err.payload, 409) : null;
}

/** A finished item a BOM may produce: exists, active, not a SERVICE. */
async function loadFinishedItem(itemId: number, tx: DbClient): Promise<{ id: number; code: string; name: string }> {
  const fg = await tx.item.findUnique({ where: { id: itemId }, select: { id: true, code: true, name: true, isActive: true, type: true } });
  if (!fg) throw new HttpError("Finished item not found", 422);
  if (!fg.isActive) throw new HttpError(`Finished item ${fg.code} is inactive`, 422);
  if (fg.type === "SERVICE") {
    throw new HttpError(`Finished item ${fg.code} is a service — a BOM must produce a stocked item (finished, semi-finished or raw material)`, 422);
  }
  return { id: fg.id, code: fg.code, name: fg.name };
}

/**
 * A project a BOM is drafted for: it must exist and still be open (cancelled, closed or completed
 * projects refuse). Project approval is checked when the BOM itself is approved.
 */
async function assertProjectOpen(projectId: number, tx: DbClient, what = "add a BOM to it"): Promise<{ id: number; code: string }> {
  const p = await tx.project.findUnique({
    where: { id: projectId },
    select: { id: true, code: true, status: true, submittedAt: true, approvedAt: true, rejectedAt: true, closedAt: true },
  });
  if (!p) throw new HttpError("Project not found", 422);
  const stage = projectStage(p);
  if (stage === "CANCELLED" || stage === "CLOSED" || stage === "COMPLETED") {
    throw new HttpError(`Project ${p.code} is ${stage.toLowerCase()} — can't ${what}`, 409);
  }
  return { id: p.id, code: p.code };
}

/**
 * Project check for a BOM: drafts only need an open project; a BOM that is approved by this very
 * save (requireBomApproval off) goes through the full project gate, approval included.
 */
async function checkBomProject(projectId: number | null, approvedNow: boolean, tx: DbClient): Promise<void> {
  if (!projectId) return;
  await assertProjectOpen(projectId, tx);
  if (approvedNow) await assertProjectExecutable(projectId, tx, "add a BOM to it");
}

/** STANDARD BOMs have no project; PROJECT BOMs need one. An explicit kind must agree. */
function checkKind(kind: BomInput["kind"], projectId: number | null): void {
  if (kind === "PROJECT" && !projectId) throw new HttpError("Project: pick the project this project BOM is for", 422);
  if (kind === "STANDARD" && projectId) throw new HttpError("A standard BOM can't belong to a project — clear the project, or choose a project BOM", 422);
}

/** Has the BOM been used by downstream documents (its project / finished item can no longer move)? */
async function bomUsage(id: number, tx: DbClient): Promise<number> {
  const [batches, slips, jobcards, mrs] = await Promise.all([
    tx.productionBatch.count({ where: { bomId: id } }),
    tx.issueSlip.count({ where: { bomId: id } }),
    tx.jobcard.count({ where: { bomId: id } }),
    tx.materialRequirement.count({ where: { bomId: id } }),
  ]);
  return batches + slips + jobcards + mrs;
}

/* ───────────────────────── change summary for the audit trail ───────────────────────── */

function fmt(n: unknown): string {
  const v = Number(n ?? 0);
  return Number.isFinite(v) ? String(Math.round(v * 10000) / 10000) : "-";
}

async function changeSummary(current: CurrentBom, header: { code: string; name: string; bomType: BomType; isActive: boolean; finishedItemId: number }, lines: ResolvedLine[] | null, tx: DbClient): Promise<string> {
  const parts: string[] = [];
  if (header.code !== current.code) parts.push(`code ${current.code}→${header.code}`);
  if (header.name !== current.name) parts.push("name");
  if (header.bomType !== current.bomType) parts.push(`type ${current.bomType}→${header.bomType}`);
  if (header.isActive !== current.isActive) parts.push(header.isActive ? "activated" : "deactivated");
  if (header.finishedItemId !== current.finishedItemId) parts.push("finished item changed");
  if (lines) {
    const ids = [...new Set([...lines.map((l) => l.itemId), ...current.items.map((l) => l.itemId)])];
    const codes = new Map((await tx.item.findMany({ where: { id: { in: ids } }, select: { id: true, code: true } })).map((i) => [i.id, i.code]));
    const byId = new Map(current.items.map((l) => [l.id, l]));
    const kept = new Set<number>();
    for (const l of lines) {
      const code = codes.get(l.itemId) ?? `#${l.itemId}`;
      const old = l.id !== undefined ? byId.get(l.id) : undefined;
      if (!old) { parts.push(`+${code} ×${fmt(l.qty)}`); continue; }
      kept.add(old.id);
      const diffs: string[] = [];
      if (old.itemId !== l.itemId) diffs.push(`item ${codes.get(old.itemId) ?? old.itemId}→${code}`);
      if (Number(old.qty) !== l.qty) diffs.push(`qty ${fmt(old.qty)}→${fmt(l.qty)}`);
      if (Number(old.scrapPct) !== l.scrapPct) diffs.push(`scrap ${fmt(old.scrapPct)}→${fmt(l.scrapPct)}%`);
      if ((old.rate === null ? null : Number(old.rate)) !== l.rate) diffs.push(`rate ${old.rate === null ? "-" : fmt(old.rate)}→${l.rate === null ? "-" : fmt(l.rate)}`);
      if ((old.size ?? null) !== l.size || (old.make ?? null) !== l.make || (old.vendorId ?? null) !== l.vendorId || (old.uomId ?? null) !== l.uomId || (old.remarks ?? null) !== l.remarks) diffs.push("details");
      if (diffs.length) parts.push(`${code} ${diffs.join(", ")}`);
    }
    for (const old of current.items) if (!kept.has(old.id)) parts.push(`−${codes.get(old.itemId) ?? `#${old.itemId}`}`);
  }
  const text = parts.length ? parts.join("; ") : "no field changes";
  return text.length > 220 ? `${text.slice(0, 219)}…` : text;
}

const HEADER_KEYS = ["code", "name", "bomType", "isActive", "finishedItemId", "notes", "projectId", "kind", "status", "revision"] as const;

/* ───────────────────────── create / update ───────────────────────── */

const currentInclude = {
  items: true,
  finishedItem: { select: { id: true, code: true, name: true } },
  _count: { select: { batches: true } },
} satisfies Prisma.BomInclude;

/**
 * POST /boms. With Company.requireBomApproval on the BOM starts as an inactive DRAFT (approval makes
 * it active) and a blank code takes the next BOM-YY-NNNNN number; otherwise it is APPROVED at once
 * with the legacy BOM-<item code> default, exactly as before round 3.
 */
export async function createBom(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseBomInput(body);
  if (!input.finishedItemId) throw new HttpError("Finished item: select the finished item", 422);
  if (!input.lines?.length) throw new HttpError("Add at least one component line", 422);
  try {
    const created = await prisma.$transaction(async (tx) => {
      const { requireBomApproval: gated } = await getControls(tx);
      const fg = await loadFinishedItem(input.finishedItemId!, tx);
      const projectId = input.projectId ?? null;
      checkKind(input.kind, projectId);
      await checkBomProject(projectId, !gated, tx);
      const lines = await resolveLines(input.lines!, fg.id, null, tx);
      const code = input.code ? await checkCode(input.code, tx) : gated ? await seriesCode(tx) : await uniqueCode(`BOM-${fg.code}`, tx);
      const status = gated ? "DRAFT" : "APPROVED";
      // A draft is never the live BOM: approval activates it.
      const isActive = gated ? false : input.isActive ?? true;
      if (isActive) {
        await assertNoCycle(fg.id, lines.map((l) => l.itemId), tx);
        await claimActive(fg.id, projectId, code, fg.code, input.replaceActive === true, tx, user);
      }
      const bom = await tx.bom.create({
        data: {
          code,
          name: input.name ?? fg.name,
          finishedItemId: fg.id,
          bomType: input.bomType ?? "MANUFACTURE",
          isActive,
          notes: input.notes ?? null,
          revision: 1,
          status,
          kind: projectId ? "PROJECT" : "STANDARD",
          projectId,
          items: { create: lines.map(({ id: _id, ...l }) => { void _id; return l; }) },
        },
      });
      // Fails closed on ambiguous / circular structures before the BOM is used for production.
      await explodeBom(bom.id, 1, tx);
      await audit(user.email, `CREATE r1 · ${lines.length} lines`, "Bom", bom.id, tx, {
        userId: user.id,
        details: { status, kind: bom.kind, projectId, isActive, lines: lines.length },
      });
      return bom;
    });
    return ok({
      id: created.id, code: created.code, revision: created.revision, isActive: created.isActive,
      ...(created.status !== "APPROVED" ? { status: created.status } : {}),
    });
  } catch (err) {
    const res = conflictResponse(err);
    if (res) return res;
    throw err;
  }
}

/**
 * PUT /boms/:id. An UNDER_REVIEW BOM is frozen; with requireBomApproval on, APPROVED and SUPERSEDED
 * BOMs are read-only (409 — use Revise). Drafts keep their revision number while they are edited
 * (a REJECTED one goes back to DRAFT); in-place edits of an approved BOM bump it as before.
 */
export async function updateBom(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parseBomInput(body);
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.bom.findUnique({ where: { id }, include: currentInclude });
      if (!current) throw new HttpError("BOM not found", 404);
      const { requireBomApproval: gated } = await getControls(tx);
      if (current.status === "UNDER_REVIEW") {
        throw new HttpError(`BOM ${current.code} is under review — it can't be changed until it is approved or sent back`, 409);
      }
      if (gated && (current.status === "APPROVED" || current.status === "SUPERSEDED")) {
        throw new HttpError("Approved BOMs are read-only; use Revise", 409);
      }
      if (current.status === "SUPERSEDED") {
        // History whatever the controls say (no legacy BOM is SUPERSEDED): it keeps the lines and the
        // standard cost it was approved with, and the revision numbers of its chain stay unique.
        const next = await tx.bom.findUnique({ where: { supersedesId: current.id }, select: { code: true } });
        throw new HttpError(`BOM ${current.code} is superseded${next ? ` by ${next.code}` : ""} — it is kept for the record; change the current revision instead`, 409);
      }
      const draft = current.status === "DRAFT" || current.status === "REJECTED";
      if (!draft) {
        // Approvals off: an in-place edit would race the open revision (two BOMs with the same r-number).
        const open = await tx.bom.findUnique({ where: { supersedesId: current.id }, select: { code: true, status: true } });
        if (open && isBomUnapproved(open.status)) {
          throw new HttpError(`BOM ${current.code} has an open revision ${open.code} (${bomStatusLabel(open.status).toLowerCase()}) — make the change there`, 409);
        }
      }
      const finishedItemId = input.finishedItemId ?? current.finishedItemId;
      let fg = current.finishedItem;
      if (finishedItemId !== current.finishedItemId) {
        if (current.supersedesId) throw new HttpError(`A revision keeps the finished item of the BOM it revises — copy the BOM to make one for another item`, 422);
        if (current._count.batches > 0) {
          throw new HttpError(`BOM ${current.code} already has ${current._count.batches} production batch(es); copy it to make a BOM for another item instead of changing the finished item`, 409);
        }
        fg = await loadFinishedItem(finishedItemId, tx);
      }
      let projectId = current.projectId;
      if (input.projectId !== undefined && input.projectId !== current.projectId) {
        if (current.supersedesId) throw new HttpError("A revision keeps the project of the BOM it revises", 422);
        if ((await bomUsage(current.id, tx)) > 0) {
          throw new HttpError(`BOM ${current.code} is already used by production, issue slips, work orders or material requirements — copy it to use it for another project`, 409);
        }
        projectId = input.projectId;
        await checkBomProject(projectId, !draft, tx);
      }
      checkKind(input.kind, projectId);
      const kind = projectId ? "PROJECT" : input.projectId === undefined ? current.kind : "STANDARD";
      const lines = input.lines ? await resolveLines(input.lines, finishedItemId, current, tx) : null;
      if (input.lines && !lines?.length) throw new HttpError("Add at least one component line", 422);
      const code = input.code ? await checkCode(input.code, tx, current.id) : current.code;
      const isActive = input.isActive ?? current.isActive;
      if (isActive && !current.isActive && isBomUnapproved(current.status)) {
        throw new HttpError(`BOM ${current.code} is ${bomStatusLabel(current.status).toLowerCase()} — approve it before making it the active BOM`, 409);
      }
      // Same rule as the activate action: a project BOM goes live only while its project is open.
      if (isActive && !current.isActive && projectId) await assertProjectOpen(projectId, tx, "activate a BOM for it");
      const header = { code, name: input.name ?? current.name, bomType: (input.bomType ?? current.bomType) as BomType, isActive, finishedItemId };
      const componentIds = lines ? lines.map((l) => l.itemId) : current.items.map((l) => l.itemId);
      if (componentIds.includes(finishedItemId)) throw new HttpError(`${fg.code} is the finished item itself — a BOM cannot contain its own output`, 422);
      if (isActive) {
        await assertNoCycle(finishedItemId, componentIds, tx, current.id);
        await claimActive(finishedItemId, projectId, code, fg.code, input.replaceActive === true, tx, user, current.id);
      }
      const summary = await changeSummary(current, header, lines, tx);
      // A draft revision keeps its number until it is approved; an approved BOM edited in place
      // (requireBomApproval off) bumps it on every save, as before.
      const revision = draft ? current.revision : current.revision + 1;
      const status = current.status === "REJECTED" ? "DRAFT" : current.status;

      if (lines) {
        const keep = new Set(lines.filter((l) => l.id !== undefined).map((l) => l.id!));
        const removed = current.items.filter((l) => !keep.has(l.id)).map((l) => l.id);
        // Production materials keep their bomPath text; their bomItemId link is cleared (SetNull).
        if (removed.length) await tx.bomItem.deleteMany({ where: { id: { in: removed }, bomId: current.id } });
        for (const { id: lineId, ...data } of lines) {
          if (lineId !== undefined) await tx.bomItem.update({ where: { id: lineId }, data });
          else await tx.bomItem.create({ data: { ...data, bomId: current.id } });
        }
      }
      const notes = input.notes !== undefined ? input.notes : body.notes === "" || body.notes === null ? null : current.notes;
      const bom = await tx.bom.update({
        where: { id: current.id },
        data: {
          code: header.code,
          name: header.name,
          bomType: header.bomType,
          isActive: header.isActive,
          finishedItemId: header.finishedItemId,
          notes,
          revision,
          status,
          projectId,
          kind,
        },
      });
      await explodeBom(bom.id, 1, tx);
      // An approved BOM edited in place (possible only with requireBomApproval off) must not keep a
      // standard cost frozen for lines it no longer has: lib/valuation values the item with it.
      // Legacy BOMs have nothing frozen and stay that way.
      let refrozen: { from: number; to: number } | null = null;
      if (!draft && current.standardCostPerUnit !== null) {
        const from = Number(current.standardCostPerUnit);
        const to = (await computeBomCosts(tx)).get(bom.id)?.perUnit ?? 0;
        if (to !== from) {
          await tx.bom.update({ where: { id: bom.id }, data: { standardCostPerUnit: to } });
          refrozen = { from, to };
        }
      }
      const action = draft ? `EDIT r${revision} (${bomStatusLabel(current.status).toLowerCase()}): ${summary}` : `REVISE r${current.revision}→r${revision}: ${summary}`;
      await audit(user.email, action, "Bom", bom.id, tx, {
        userId: user.id,
        details: {
          changes: diffFields(current, { ...header, notes, revision, status, projectId, kind }, HEADER_KEYS),
          ...(lines ? { lines: lines.length } : {}),
          ...(refrozen ? { standardCostPerUnit: refrozen } : {}),
        },
      });
      return bom;
    });
    return ok({ id: updated.id, code: updated.code, revision: updated.revision, isActive: updated.isActive, status: updated.status });
  } catch (err) {
    const res = conflictResponse(err);
    if (res) return res;
    throw err;
  }
}

/* ───────────────────────── lifecycle actions ───────────────────────── */

const lifecycleInclude = {
  items: { orderBy: [{ sequence: "asc" }, { id: "asc" }] },
  finishedItem: { select: { id: true, code: true, name: true } },
  supersedes: { select: { id: true, code: true, revision: true, status: true, isActive: true } },
  supersededBy: { select: { id: true, code: true, revision: true, status: true } },
} satisfies Prisma.BomInclude;

async function loadForLifecycle(id: number, tx: DbClient) {
  const bom = await tx.bom.findUnique({ where: { id }, include: lifecycleInclude });
  if (!bom) throw new HttpError("BOM not found", 404);
  return bom;
}

const statusWord = (status: string) => bomStatusLabel(status).toLowerCase();

/**
 * The rules a BOM must meet before it is reviewed / approved, whatever path its lines came by
 * (Revise and Copy duplicate lines of legacy BOMs as they are): the finished item is active and not
 * a service, and no line has more than MAX_SCRAP_PCT scrap.
 */
async function assertReviewable(bom: { finishedItemId: number; items: { scrapPct: unknown }[] }, tx: DbClient): Promise<void> {
  await loadFinishedItem(bom.finishedItemId, tx);
  bom.items.forEach((l, i) => {
    if (Number(l.scrapPct ?? 0) > MAX_SCRAP_PCT) {
      throw new HttpError(`Line ${i + 1} · Scrap %: must be at most ${MAX_SCRAP_PCT} — edit the BOM first`, 422);
    }
  });
}

/** DRAFT / REJECTED → UNDER_REVIEW; notifies the BOM approvers. */
async function submitBom(id: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const bom = await loadForLifecycle(id, tx);
    if (bom.status !== "DRAFT" && bom.status !== "REJECTED") {
      throw new HttpError(`Only a draft or rejected BOM can be submitted for approval — BOM ${bom.code} is ${statusWord(bom.status)}`, 409);
    }
    if (!bom.items.length) throw new HttpError("Add at least one component line before submitting", 422);
    // Lines copied by Revise / Copy from a legacy BOM never went through today's input rules.
    await assertReviewable(bom, tx);
    if (bom.projectId) await assertProjectOpen(bom.projectId, tx, "submit a BOM for it");
    // A BOM that cannot be exploded (cycles, ambiguous sub-BOMs) is not worth reviewing.
    await explodeBom(bom.id, 1, tx);
    const now = new Date();
    const claim = await tx.bom.updateMany({
      where: { id: bom.id, status: { in: ["DRAFT", "REJECTED"] } },
      data: { status: "UNDER_REVIEW", submittedAt: now, submittedById: user.id, rejectReason: null },
    });
    if (claim.count !== 1) throw new HttpError("The BOM changed while you were working on it — refresh and try again", 409);
    await audit(user.email, `SUBMIT r${bom.revision} for approval`, "Bom", bom.id, tx, {
      userId: user.id,
      details: { from: bom.status, to: "UNDER_REVIEW", revision: bom.revision, supersedes: bom.supersedes?.code ?? null },
    });
    const approvers = (await grantHolders("APPROVE_BOM", tx)).filter((uid) => uid !== user.id);
    await notifyUsers(approvers, {
      type: "APPROVAL",
      title: `BOM ${bom.code} awaits approval`,
      body: `${bom.finishedItem.code} · ${bom.name} (r${bom.revision}) submitted by ${user.name || user.email}`,
      link: `/boms/${bom.id}`,
    }, tx);
    return { id: bom.id, status: "UNDER_REVIEW" as const, submittedAt: now };
  });
  return ok(result);
}

/**
 * UNDER_REVIEW → APPROVED (APPROVE_BOM, not the submitter unless ADMIN; a project BOM needs an
 * executable project). Freezes standardCostPerUnit, sets effectiveFrom, supersedes the revised BOM
 * (inactive, effectiveTo), makes this one active in its partition and calls onBomApproved.
 * Body: { replaceActive?: boolean, isActive?: boolean } — isActive defaults to "the revised BOM was
 * active" for a revision and to true otherwise; a clash with another active BOM is 409
 * ACTIVE_BOM_EXISTS unless replaceActive.
 */
async function approveBom(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const replace = toBool(body.replaceActive) === true;
  const wanted = toBool(body.isActive);
  if (wanted !== undefined && typeof wanted !== "boolean") throw new HttpError("Active: must be yes or no", 422);
  const result = await prisma.$transaction(async (tx) => {
    await assertGrant(user, "APPROVE_BOM", tx);
    const bom = await loadForLifecycle(id, tx);
    if (bom.status !== "UNDER_REVIEW") {
      const hint = bom.status === "DRAFT" || bom.status === "REJECTED" ? " — submit it first" : "";
      throw new HttpError(`Only a BOM under review can be approved — BOM ${bom.code} is ${statusWord(bom.status)}${hint}`, 409);
    }
    if (bom.submittedById === user.id && user.role !== "ADMIN") {
      throw new HttpError("You submitted this BOM — another approver must approve it", 403);
    }
    // The finished item may have been deactivated while the BOM waited for review.
    await assertReviewable(bom, tx);
    if (bom.projectId) await assertProjectExecutable(bom.projectId, tx, "approve a BOM for it");
    await explodeBom(bom.id, 1, tx);
    const now = new Date();
    const prev = bom.supersedes;
    const makeActive = typeof wanted === "boolean" ? wanted : prev ? prev.isActive : true;
    if (prev) {
      const sup = await tx.bom.updateMany({
        where: { id: prev.id, status: "APPROVED" },
        data: { status: "SUPERSEDED", isActive: false, effectiveTo: now },
      });
      if (sup.count !== 1) {
        throw new HttpError(`BOM ${prev.code}, which this revision replaces, is ${statusWord(prev.status)} — it can't be superseded`, 409);
      }
      await audit(user.email, `SUPERSEDED by ${bom.code} r${bom.revision}`, "Bom", prev.id, tx, {
        userId: user.id,
        details: { from: "APPROVED", to: "SUPERSEDED", supersededBy: bom.code, wasActive: prev.isActive },
      });
    }
    if (makeActive) {
      await assertNoCycle(bom.finishedItemId, bom.items.map((l) => l.itemId), tx, bom.id);
      await claimActive(bom.finishedItemId, bom.projectId, bom.code, bom.finishedItem.code, replace, tx, user, bom.id);
    }
    // Frozen after the predecessor stepped aside, so sub-BOM costs are today's.
    const cost = (await computeBomCosts(tx)).get(bom.id);
    const standardCostPerUnit = cost?.perUnit ?? 0;
    const claim = await tx.bom.updateMany({
      where: { id: bom.id, status: "UNDER_REVIEW" },
      data: {
        status: "APPROVED", approvedAt: now, approvedById: user.id, effectiveFrom: now, effectiveTo: null,
        standardCostPerUnit, isActive: makeActive, rejectReason: null,
      },
    });
    if (claim.count !== 1) throw new HttpError("The BOM changed while you were working on it — refresh and try again", 409);
    const mr = await onBomApproved(tx, { id: bom.id, finishedItemId: bom.finishedItemId, kind: bom.kind, projectId: bom.projectId }, user);
    await audit(user.email, `APPROVE r${bom.revision}`, "Bom", bom.id, tx, {
      userId: user.id,
      details: {
        from: "UNDER_REVIEW", to: "APPROVED", standardCostPerUnit, missingRates: cost?.missingRates ?? 0,
        active: makeActive, superseded: prev?.code ?? null, materialRequirement: mr?.number ?? null,
      },
    });
    if (bom.submittedById && bom.submittedById !== user.id) {
      await notifyUsers([bom.submittedById], {
        type: "APPROVAL",
        title: `BOM ${bom.code} approved`,
        body: `${bom.finishedItem.code} r${bom.revision} approved by ${user.name || user.email}${prev ? ` — replaces ${prev.code}` : ""}`,
        link: `/boms/${bom.id}`,
      }, tx);
    }
    return {
      id: bom.id, status: "APPROVED" as const, isActive: makeActive, standardCostPerUnit,
      superseded: prev ? { id: prev.id, code: prev.code } : null,
      materialRequirement: mr,
    };
  });
  return ok(result);
}

/**
 * UNDER_REVIEW → REJECTED with a reason: an APPROVE_BOM holder sends it back, or the submitter
 * withdraws it (recorded as WITHDRAW).
 */
async function rejectBom(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const reason = reasonOf(body, "sending the BOM back");
  const result = await prisma.$transaction(async (tx) => {
    const bom = await loadForLifecycle(id, tx);
    if (bom.status !== "UNDER_REVIEW") {
      throw new HttpError(`Only a BOM under review can be sent back — BOM ${bom.code} is ${statusWord(bom.status)}`, 409);
    }
    const own = bom.submittedById === user.id && can(user.role, "boms", "write");
    if (!own) await assertGrant(user, "APPROVE_BOM", tx);
    const claim = await tx.bom.updateMany({
      where: { id: bom.id, status: "UNDER_REVIEW" },
      data: { status: "REJECTED", rejectReason: reason },
    });
    if (claim.count !== 1) throw new HttpError("The BOM changed while you were working on it — refresh and try again", 409);
    await audit(user.email, own ? `WITHDRAW r${bom.revision}: ${reason}` : `REJECT r${bom.revision}: ${reason}`, "Bom", bom.id, tx, {
      userId: user.id,
      details: { from: "UNDER_REVIEW", to: "REJECTED", reason, withdrawn: own },
    });
    if (!own && bom.submittedById) {
      await notifyUsers([bom.submittedById], {
        type: "APPROVAL",
        title: `BOM ${bom.code} sent back`,
        body: `${user.name || user.email}: ${reason}`,
        link: `/boms/${bom.id}`,
      }, tx);
    }
    return { id: bom.id, status: "REJECTED" as const, rejectReason: reason, withdrawn: own };
  });
  return ok(result);
}

/**
 * APPROVED → a new DRAFT copy: revision + 1, supersedesId = this BOM, code `${base}/R${n}`, same
 * finished item, project and lines, inactive. Approving the draft supersedes this BOM.
 */
async function reviseBom(id: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const src = await loadForLifecycle(id, tx);
    if (src.status !== "APPROVED") {
      throw new HttpError(`Only an approved BOM can be revised — BOM ${src.code} is ${statusWord(src.status)}`, 409);
    }
    if (src.supersededBy) {
      throw new HttpError(`BOM ${src.code} already has revision ${src.supersededBy.code} (${statusWord(src.supersededBy.status)}) — continue that one`, 409);
    }
    if (src.projectId) await assertProjectOpen(src.projectId, tx, "revise a BOM for it");
    if (!src.items.length) throw new HttpError(`BOM ${src.code} has no component lines to revise`, 422);
    const revision = src.revision + 1;
    const code = await uniqueCode(revisionCode(src.code, revision), tx);
    const draft = await tx.bom.create({
      data: {
        code,
        name: src.name,
        finishedItemId: src.finishedItemId,
        bomType: src.bomType,
        isActive: false,
        notes: src.notes,
        revision,
        status: "DRAFT",
        kind: src.kind,
        projectId: src.projectId,
        supersedesId: src.id,
        items: {
          create: src.items.map((l, i) => ({
            itemId: l.itemId, qty: l.qty, sequence: i + 1, size: l.size, uomId: l.uomId, make: l.make,
            vendorId: l.vendorId, rate: l.rate, scrapPct: l.scrapPct, remarks: l.remarks,
          })),
        },
      },
    });
    await audit(user.email, `NEW REVISION r${revision} (draft) from ${src.code} r${src.revision}`, "Bom", draft.id, tx, {
      userId: user.id,
      details: { status: "DRAFT", supersedes: src.code, revision },
    });
    await audit(user.email, `REVISION STARTED → ${code} (draft r${revision})`, "Bom", src.id, tx, {
      userId: user.id,
      details: { revisionId: draft.id, revisionCode: code },
    });
    return { id: draft.id, code, revision, status: "DRAFT" as const, supersedesId: src.id };
  });
  return ok(result);
}

/* ───────────────────────── actions ───────────────────────── */

export const BOM_ACTIONS = ["activate", "deactivate", "copy", "submit", "approve", "reject", "revise"] as const;
export type BomActionName = (typeof BOM_ACTIONS)[number];

export async function bomAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const replace = toBool(body.replaceActive) === true;
  try {
    if (action === "submit") return await submitBom(id, user);
    if (action === "approve") return await approveBom(id, body, user);
    if (action === "reject") return await rejectBom(id, body, user);
    if (action === "revise") return await reviseBom(id, user);
    if (action === "activate") {
      const result = await prisma.$transaction(async (tx) => {
        const bom = await tx.bom.findUnique({ where: { id }, include: currentInclude });
        if (!bom) throw new HttpError("BOM not found", 404);
        if (bom.isActive) return { id: bom.id, isActive: true, changed: false };
        if (isBomUnapproved(bom.status)) {
          throw new HttpError(`BOM ${bom.code} is ${statusWord(bom.status)} — approve it before making it the active BOM`, 409);
        }
        // SUPERSEDED is refused with the controls off too (no legacy BOM is superseded): an active
        // superseded BOM would be dropped by the BOM pickers and by the valuation (APPROVED only).
        if (bom.status !== "APPROVED") {
          throw new HttpError(`Only approved BOMs can be activated — BOM ${bom.code} is ${statusWord(bom.status)}; revise the current BOM instead`, 409);
        }
        if (bom.projectId) await assertProjectOpen(bom.projectId, tx, "activate a BOM for it");
        await assertNoCycle(bom.finishedItemId, bom.items.map((l) => l.itemId), tx, bom.id);
        await claimActive(bom.finishedItemId, bom.projectId, bom.code, bom.finishedItem.code, replace, tx, user, bom.id);
        await tx.bom.update({ where: { id }, data: { isActive: true } });
        await explodeBom(id, 1, tx);
        await audit(user.email, "ACTIVATE", "Bom", id, tx, { userId: user.id, details: { status: bom.status, projectId: bom.projectId } });
        return { id, isActive: true, changed: true };
      });
      return ok(result);
    }
    if (action === "deactivate") {
      const result = await prisma.$transaction(async (tx) => {
        const bom = await tx.bom.findUnique({ where: { id }, select: { id: true, isActive: true, finishedItemId: true } });
        if (!bom) throw new HttpError("BOM not found", 404);
        // Parent BOMs that will now treat this item as a purchased / stocked component.
        const parents = await tx.bomItem.findMany({
          where: { itemId: bom.finishedItemId, bom: { isActive: true } },
          select: { bom: { select: { id: true, code: true } } },
        });
        if (!bom.isActive) return { id, isActive: false, changed: false, usedIn: parents.map((p) => p.bom) };
        await tx.bom.update({ where: { id }, data: { isActive: false } });
        await audit(user.email, "DEACTIVATE", "Bom", id, tx, { userId: user.id, details: { usedIn: parents.map((p) => p.bom.code) } });
        return { id, isActive: false, changed: true, usedIn: parents.map((p) => p.bom) };
      });
      return ok(result);
    }
    if (action === "copy") {
      const target = posInt(body.finishedItemId);
      const wantedCode = typeof body.code === "string" && body.code.trim() ? body.code : null;
      const wantedName = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 200) : null;
      const projectRaw = body.projectId;
      const projectOverride = projectRaw === undefined ? undefined : blank(projectRaw) || projectRaw === "none" ? null : posInt(projectRaw);
      if (projectOverride === null && !blank(projectRaw) && projectRaw !== "none") throw new HttpError("Project: is not a valid selection", 422);
      const result = await prisma.$transaction(async (tx) => {
        const src = await tx.bom.findUnique({ where: { id }, include: { ...currentInclude, items: { orderBy: [{ sequence: "asc" }, { id: "asc" }] } } });
        if (!src) throw new HttpError("BOM not found", 404);
        const { requireBomApproval: gated } = await getControls(tx);
        const fg = await loadFinishedItem(target ?? src.finishedItemId, tx);
        if (src.items.some((l) => l.itemId === fg.id)) throw new HttpError(`${fg.code} is a component of this BOM — it cannot also be the finished item`, 422);
        const projectId = projectOverride === undefined ? src.projectId : projectOverride;
        await checkBomProject(projectId, !gated, tx);
        const code = wantedCode
          ? await checkCode(wantedCode, tx)
          : gated
            ? await seriesCode(tx)
            : await uniqueCode(fg.id === src.finishedItemId ? `${src.code}-COPY` : `BOM-${fg.code}`, tx);
        let isActive = false;
        if (!gated) {
          const hasActive = await tx.bom.count({ where: { finishedItemId: fg.id, projectId, isActive: true } });
          isActive = hasActive === 0;
          if (isActive && (await findBomCycle(fg.id, src.items.map((l) => l.itemId), tx))) isActive = false;
        }
        const status = gated ? "DRAFT" : "APPROVED";
        const copy = await tx.bom.create({
          data: {
            code,
            name: wantedName ?? (fg.id === src.finishedItemId ? `${src.name} (copy)`.slice(0, 200) : fg.name),
            finishedItemId: fg.id,
            bomType: src.bomType,
            isActive,
            notes: src.notes,
            revision: 1,
            status,
            kind: projectId ? "PROJECT" : "STANDARD",
            projectId,
            items: {
              create: src.items.map((l, i) => ({
                itemId: l.itemId, qty: l.qty, sequence: i + 1, size: l.size, uomId: l.uomId, make: l.make,
                vendorId: l.vendorId, rate: l.rate, scrapPct: l.scrapPct, remarks: l.remarks,
              })),
            },
          },
        });
        await explodeBom(copy.id, 1, tx);
        await audit(user.email, `COPY from ${src.code} r${src.revision}`, "Bom", copy.id, tx, {
          userId: user.id,
          details: { source: src.code, status, projectId, isActive },
        });
        return { id: copy.id, code: copy.code, isActive, ...(status !== "APPROVED" ? { status } : {}) };
      });
      return ok(result);
    }
  } catch (err) {
    const res = conflictResponse(err);
    if (res) return res;
    throw err;
  }
  throw new HttpError(`Unknown BOM action: ${action}`, 404);
}

/* ───────────────────────── reads ───────────────────────── */

export async function getBom(id: number, user: SessionUser): Promise<Response> {
  const bom = await prisma.bom.findUnique({
    where: { id },
    include: {
      finishedItem: { select: { id: true, code: true, name: true, uom: { select: { code: true } } } },
      project: { select: { id: true, code: true, name: true, status: true } },
      supersedes: { select: { id: true, code: true, revision: true, status: true } },
      supersededBy: { select: { id: true, code: true, revision: true, status: true } },
      items: {
        include: {
          item: { select: { id: true, code: true, name: true, type: true, uom: { select: { code: true } } } },
          uom: { select: { id: true, code: true } },
          vendor: { select: { id: true, name: true } },
        },
        orderBy: [{ sequence: "asc" }, { id: "asc" }],
      },
    },
  });
  if (!bom) throw new HttpError("BOM not found", 404);
  const cost = (await computeBomCosts()).get(bom.id) ?? null;
  const avail = can(user.role, "stock", "read") ? Object.fromEntries(await itemAvailability(bom.items.map((l) => l.itemId))) : null;
  return ok({ ...bom, cost, availability: avail });
}

export async function getBomPlan(id: number, qtyRaw: string | null, user: SessionUser): Promise<Response> {
  const qty = Number(qtyRaw ?? "1");
  if (!Number.isFinite(qty) || qty <= 0) throw new HttpError("Quantity to produce must be greater than zero", 422);
  return ok(await planBom(id, qty, { includeStock: can(user.role, "stock", "read") }));
}

export async function getBomCost(id: number): Promise<Response> {
  const cost = (await computeBomCosts()).get(id);
  if (!cost) throw new HttpError("BOM not found", 404);
  return ok(cost);
}

export async function whereUsed(itemId: number): Promise<Response> {
  const rows = await prisma.bomItem.findMany({
    where: { itemId },
    select: {
      qty: true, scrapPct: true,
      uom: { select: { code: true } },
      bom: { select: { id: true, code: true, name: true, isActive: true, revision: true, status: true, projectId: true, finishedItem: { select: { id: true, code: true, name: true } } } },
    },
    orderBy: { bomId: "asc" },
  });
  return ok(rows.map((r) => ({
    bomId: r.bom.id, code: r.bom.code, name: r.bom.name, isActive: r.bom.isActive, revision: r.bom.revision,
    status: r.bom.status, projectId: r.bom.projectId,
    finishedItem: r.bom.finishedItem, qty: Number(r.qty), scrapPct: Number(r.scrapPct), uom: r.uom?.code ?? null,
  })));
}

export async function stockFor(raw: string | null): Promise<Response> {
  const ids = (raw ?? "").split(",").map((s) => posInt(s.trim())).filter((v): v is number => v !== null).slice(0, 500);
  if (!ids.length) throw new HttpError("Pass itemIds=1,2,3", 400);
  return ok(Object.fromEntries(await itemAvailability(ids)));
}

/** GET /boms/:id/revisions — the revision chain (oldest first) the BOM belongs to. */
export async function bomRevisions(id: number): Promise<Response> {
  return ok(await revisionChain(id));
}

export type BomRevisionRow = {
  id: number;
  code: string;
  revision: number;
  status: string;
  isActive: boolean;
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
  approvedAt: Date | null;
  standardCostPerUnit: number | null;
};

/**
 * Every BOM linked to `id` through supersedesId, oldest first (back to the first version, forward to
 * the newest revision). At most 50 steps each way.
 */
export async function revisionChain(id: number, db: DbClient = prisma): Promise<BomRevisionRow[]> {
  const select = {
    id: true, code: true, revision: true, status: true, isActive: true, effectiveFrom: true, effectiveTo: true,
    approvedAt: true, standardCostPerUnit: true, supersedesId: true,
  } as const;
  const start = await db.bom.findUnique({ where: { id }, select });
  if (!start) throw new HttpError("BOM not found", 404);
  const back: (typeof start)[] = [];
  let cursor = start;
  for (let i = 0; i < 50 && cursor.supersedesId; i++) {
    const prev = await db.bom.findUnique({ where: { id: cursor.supersedesId }, select });
    if (!prev) break;
    back.unshift(prev);
    cursor = prev;
  }
  const forward: (typeof start)[] = [];
  cursor = start;
  for (let i = 0; i < 50; i++) {
    const next = await db.bom.findUnique({ where: { supersedesId: cursor.id }, select });
    if (!next) break;
    forward.push(next);
    cursor = next;
  }
  return [...back, start, ...forward].map((b) => ({
    id: b.id, code: b.code, revision: b.revision, status: b.status, isActive: b.isActive,
    effectiveFrom: b.effectiveFrom, effectiveTo: b.effectiveTo, approvedAt: b.approvedAt,
    standardCostPerUnit: b.standardCostPerUnit === null ? null : Number(b.standardCostPerUnit),
  }));
}

/**
 * What the viewer may do with a BOM right now (detail page buttons). Pure apart from the grant
 * lookup, so the page and the tests agree with the handlers.
 */
export type BomPermissions = BomActionPerms;

export async function bomPermissions(
  bom: { status: string; isActive: boolean; submittedById: number | null; hasOpenRevision: boolean },
  user: SessionUser,
  db: DbClient = prisma,
): Promise<BomPermissions> {
  const { requireBomApproval: gated } = await getControls(db);
  const canWrite = can(user.role, "boms", "write");
  const approver = can(user.role, "boms", "read") && (await hasGrant(user, "APPROVE_BOM", db));
  const s = bom.status;
  const draft = s === "DRAFT" || s === "REJECTED";
  let readOnlyReason: string | null = null;
  if (s === "UNDER_REVIEW") readOnlyReason = "Under review — approve it or send it back to make changes.";
  else if (s === "SUPERSEDED") readOnlyReason = "Superseded by a newer revision — it is kept for the record. Change the current revision instead.";
  else if (gated && s === "APPROVED") readOnlyReason = "Approved BOMs are read-only. Use Revise to start a new revision.";
  const own = bom.submittedById === user.id;
  return {
    canWrite,
    canEdit: canWrite && readOnlyReason === null,
    canSubmit: canWrite && draft,
    canApprove: approver && s === "UNDER_REVIEW" && (!own || user.role === "ADMIN"),
    canReject: approver && s === "UNDER_REVIEW" && !own,
    canWithdraw: canWrite && s === "UNDER_REVIEW" && own,
    canRevise: canWrite && s === "APPROVED" && !bom.hasOpenRevision,
    canActivate: canWrite && !bom.isActive && s === "APPROVED",
    readOnlyReason,
  };
}

/* ───────────────────────── form options (server components) ───────────────────────── */

/**
 * Everything the BOM editor needs, in one round trip. `keep*` keeps inactive rows already on the BOM
 * selectable; `projectId` resolves sub-BOM hints inside that project (project BOM first).
 */
export async function bomFormOptions(
  user: SessionUser,
  keep: { itemIds?: number[]; vendorIds?: number[]; projectId?: number | null } = {},
): Promise<BomFormOptions> {
  const stockVisible = can(user.role, "stock", "read");
  const keepItems = keep.itemIds?.length ? keep.itemIds : [-1];
  const keepVendors = keep.vendorIds?.length ? keep.vendorIds : [-1];
  const context = keep.projectId ?? null;
  const [items, vendors, uoms, activeBoms, costs, projects, controls] = await Promise.all([
    prisma.item.findMany({
      where: { OR: [{ isActive: true }, { id: { in: keepItems } }] },
      select: {
        id: true, code: true, name: true, type: true, isActive: true, uomId: true, altUom: true, altFactor: true,
        standardCost: true, purchaseRate: true, preferredVendorId: true, partNo: true, size: true,
        uom: { select: { code: true } },
      },
      orderBy: { code: "asc" },
    }),
    prisma.party.findMany({
      where: { type: { in: ["SUPPLIER", "BOTH"] }, OR: [{ isActive: true }, { id: { in: keepVendors } }] },
      select: { id: true, name: true, code: true, type: true },
      orderBy: { name: "asc" },
    }),
    prisma.uom.findMany({ select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
    prisma.bom.findMany({
      where: { isActive: true, OR: [{ projectId: null }, ...(context ? [{ projectId: context }] : [])] },
      select: { id: true, code: true, finishedItemId: true, projectId: true },
      orderBy: { id: "asc" },
    }),
    computeBomCosts(),
    can(user.role, "pm", "read")
      ? prisma.project.findMany({
          where: {
            OR: [
              { status: { in: [...OPEN_PROJECT_STATUSES] }, closedAt: null },
              ...(context ? [{ id: context }] : []),
            ],
          },
          select: { id: true, code: true, name: true, status: true },
          orderBy: { id: "desc" },
          take: 300,
        })
      : Promise.resolve([] as BomFormProject[]),
    getControls(),
  ]);
  const activeByItem = new Map<number, { id: number; code: string; projectId: number | null }>();
  // Project BOMs of the context win over the standard BOM of the same item.
  for (const b of activeBoms) if (context && b.projectId === context && !activeByItem.has(b.finishedItemId)) activeByItem.set(b.finishedItemId, { id: b.id, code: b.code, projectId: b.projectId });
  for (const b of activeBoms) if (b.projectId === null && !activeByItem.has(b.finishedItemId)) activeByItem.set(b.finishedItemId, { id: b.id, code: b.code, projectId: null });
  const avail = stockVisible ? await itemAvailability(items.map((i) => i.id)) : null;
  const uomByCode = new Map(uoms.map((u) => [u.code.toUpperCase(), u.id]));
  const pos = (v: unknown) => (v !== null && v !== undefined && Number(v) > 0 ? Number(v) : null);

  return {
    stockVisible,
    uoms,
    vendors,
    projects: projects.map((p) => ({ id: p.id, code: p.code, name: p.name, status: p.status })),
    approvalRequired: controls.requireBomApproval,
    items: items.map((i) => {
      const sub = activeByItem.get(i.id) ?? null;
      const subCost = sub ? costs.get(sub.id)?.perUnit ?? 0 : 0;
      const std = pos(i.standardCost);
      const pur = pos(i.purchaseRate);
      const rate = sub && subCost > 0 ? subCost : std ?? pur;
      const rateSource = sub && subCost > 0 ? "SUB_BOM" : std ? "STANDARD" : pur ? "PURCHASE" : null;
      const a = avail?.get(i.id);
      return {
        id: i.id, code: i.code, name: i.name, type: i.type, isActive: i.isActive,
        uomId: i.uomId, uom: i.uom?.code ?? null,
        altUomId: i.altUom ? uomByCode.get(i.altUom.trim().toUpperCase()) ?? null : null,
        altUom: i.altUom ?? null,
        altFactor: pos(i.altFactor),
        rate, rateSource,
        preferredVendorId: i.preferredVendorId,
        partNo: i.partNo, size: i.size,
        activeBom: sub,
        free: a ? a.free : null,
        onHand: a ? a.onHand : null,
        reserved: a ? a.reserved : null,
      } satisfies BomFormItem;
    }),
  };
}
