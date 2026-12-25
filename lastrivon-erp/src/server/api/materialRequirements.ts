import type { MrStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, bad, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser, jobcardWriteAccessError } from "@/lib/scoping";
import { explodeBom } from "@/lib/bom";
import { RES_REF, atpSummary } from "@/lib/reservations";
import {
  CLOSED_JOBCARD_STATUSES, LIVE_INDENT_STATUSES, MR_SOURCES, MR_SOURCE_LABELS, MR_STATUSES, MR_STATUS_LABELS, OPEN_MR_STATUSES,
  buildRequirement, cancelRequirement, raiseIndentForShortage, reserveForRequirement,
} from "@/lib/materialRequirements";
import { boolField, idField, idOptional, parseInput, qtyField, queryObject, reasonField, textField } from "./reservations";

/*
 * Material requirements (round 3, module A3).
 *
 *   GET  /material-requirements                    list (?status=OPEN|PARTIALLY_ISSUED|ISSUED|CLOSED|CANCELLED|open|ALL&source&projectId&jobcardId&bomId&q)
 *   GET  /material-requirements/preview            explode a BOM without saving (?bomId&qty&warehouseId)
 *   GET  /material-requirements/:id                detail
 *   POST /material-requirements                    raise a MANUAL requirement {bomId, qty, jobcardId?, projectId?, warehouseId?, notes?, reserve?, raiseIndent?}
 *   POST /material-requirements/:id/reserve        reserve what is free for the open lines
 *   POST /material-requirements/:id/raise-indent   one PENDING_APPROVAL shortage indent per requirement
 *   POST /material-requirements/:id/cancel {reason}
 *
 * Row scope: project engineers and department heads see requirements without a work order and
 * those of the work orders in their jobcard scope; changing a work order's requirement needs
 * write access to that work order.
 */

const TX_OPTS = { timeout: 30_000, maxWait: 10_000 } as const;
const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const isOpen = (s: string) => (OPEN_MR_STATUSES as readonly string[]).includes(s);

/* ───────────────────────── access ───────────────────────── */

const ACCESS_SELECT = {
  id: true, number: true, status: true, source: true, jobcardId: true, createdById: true, projectId: true,
  jobcard: { select: { id: true, number: true, assignedOperatorId: true, projectEngineerId: true } },
  project: { select: { managerId: true } },
} satisfies Prisma.MaterialRequirementSelect;

type AccessRow = Prisma.MaterialRequirementGetPayload<{ select: typeof ACCESS_SELECT }>;

/** Prisma filter for the requirements a user may see. */
export async function materialRequirementWhereForUser(user: SessionUser, db: DbClient = prisma): Promise<Prisma.MaterialRequirementWhereInput> {
  if (!isJobcardScopedRole(user.role)) return {};
  const scope = await jobcardWhereForUser(user, db);
  return { OR: [{ jobcardId: null }, { jobcard: { is: scope } }] };
}

async function readAccessError(user: SessionUser, mr: AccessRow, db: DbClient): Promise<Response | null> {
  if (mr.jobcard && isJobcardScopedRole(user.role)) return jobcardAccessError(user, mr.jobcard, db);
  return null;
}

async function writeAccessError(user: SessionUser, mr: AccessRow, db: DbClient): Promise<Response | null> {
  if (!can(user.role, "material-requirements", "write")) return bad(`Your role (${user.role}) cannot write material-requirements`, 403);
  if (mr.jobcard) {
    const denied = await jobcardAccessError(user, mr.jobcard, db);
    if (denied) return denied;
    return jobcardWriteAccessError(user, mr.jobcard);
  }
  if (user.role === "PROJECT_ENGINEER" && mr.createdById !== user.id && mr.project?.managerId !== user.id) {
    return bad("Only the engineer who raised this requirement, or the project's manager, can change it", 403);
  }
  return null;
}

async function loadForWrite(tx: DbClient, id: number, user: SessionUser): Promise<AccessRow> {
  const mr = await tx.materialRequirement.findUnique({ where: { id }, select: ACCESS_SELECT });
  if (!mr) throw new HttpError("Material requirement not found", 404);
  const denied = await writeAccessError(user, mr, tx);
  if (denied) throw denied;
  return mr;
}

/* ───────────────────────── list ───────────────────────── */

const STATUS_FILTERS = [...MR_STATUSES, "open", "ALL"] as const;

const listQuery = z.object({
  status: z.union([z.enum(STATUS_FILTERS), z.literal("")]).optional().transform((v) => v || "ALL"),
  source: z.union([z.enum(MR_SOURCES), z.literal("")]).optional().transform((v) => v || null),
  projectId: idOptional,
  jobcardId: idOptional,
  bomId: idOptional,
  q: textField(100),
  take: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => {
    const n = v === null || v === undefined || v === "" ? 500 : Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.min(1000, Math.max(1, n)) : 500;
  }),
});

export type RequirementListRow = {
  id: number;
  number: string;
  date: string;
  source: string;
  sourceLabel: string;
  status: MrStatus;
  statusLabel: string;
  projectId: number | null;
  projectCode: string | null;
  jobcardId: number | null;
  jobcardNumber: string | null;
  bomId: number | null;
  bomCode: string | null;
  itemCode: string | null;
  itemName: string | null;
  qty: number;
  lineCount: number;
  shortLines: number;
  coveredLines: number;
  createdAt: string;
};

export type RequirementListData = { rows: RequirementListRow[]; counts: Record<MrStatus, number>; truncated: boolean };

export async function listRequirements(params: URLSearchParams | Record<string, unknown> | undefined, user: SessionUser): Promise<Response> {
  return ok(await listRequirementsData(params, user));
}

/** The list as data (pages); `listRequirements` wraps it for the API. */
export async function listRequirementsData(
  params: URLSearchParams | Record<string, unknown> | undefined,
  user: SessionUser,
): Promise<RequirementListData> {
  const f = parseInput(listQuery, queryObject(params));
  const scope = await materialRequirementWhereForUser(user, prisma);
  const base: Prisma.MaterialRequirementWhereInput = {
    AND: [
      scope,
      f.source ? { source: f.source } : {},
      f.projectId ? { projectId: f.projectId } : {},
      f.jobcardId ? { jobcardId: f.jobcardId } : {},
      f.bomId ? { bomId: f.bomId } : {},
      f.q
        ? {
            OR: [
              { number: { contains: f.q } },
              { notes: { contains: f.q } },
              { jobcard: { is: { number: { contains: f.q } } } },
              { project: { is: { code: { contains: f.q } } } },
              { bom: { is: { finishedItem: { is: { code: { contains: f.q } } } } } },
              { bom: { is: { finishedItem: { is: { name: { contains: f.q } } } } } },
            ],
          }
        : {},
    ],
  };
  const statusWhere: Prisma.MaterialRequirementWhereInput =
    f.status === "ALL" ? {} : f.status === "open" ? { status: { in: [...OPEN_MR_STATUSES] } } : { status: f.status };
  const rows = await prisma.materialRequirement.findMany({
    where: { AND: [base, statusWhere] },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    take: f.take + 1,
    select: {
      id: true, number: true, date: true, source: true, status: true, qty: true, projectId: true, jobcardId: true, bomId: true, createdAt: true,
      project: { select: { code: true } },
      jobcard: { select: { number: true } },
      bom: { select: { code: true, finishedItem: { select: { code: true, name: true } } } },
      lines: { select: { shortQty: true, requiredQty: true, reservedQty: true, issuedQty: true } },
    },
  });
  const truncated = rows.length > f.take;
  const out: RequirementListRow[] = rows.slice(0, f.take).map((r) => {
    const shortLines = r.lines.filter((l) => num(l.shortQty) > EPS).length;
    const coveredLines = r.lines.filter((l) => num(l.reservedQty) + num(l.issuedQty) >= num(l.requiredQty) - EPS).length;
    return {
      id: r.id,
      number: r.number,
      date: r.date.toISOString(),
      source: r.source,
      sourceLabel: MR_SOURCE_LABELS[r.source],
      status: r.status,
      statusLabel: MR_STATUS_LABELS[r.status],
      projectId: r.projectId,
      projectCode: r.project?.code ?? null,
      jobcardId: r.jobcardId,
      jobcardNumber: r.jobcard?.number ?? null,
      bomId: r.bomId,
      bomCode: r.bom?.code ?? null,
      itemCode: r.bom?.finishedItem.code ?? null,
      itemName: r.bom?.finishedItem.name ?? null,
      qty: num(r.qty),
      lineCount: r.lines.length,
      shortLines,
      coveredLines,
      createdAt: r.createdAt.toISOString(),
    };
  });
  const grouped = await prisma.materialRequirement.groupBy({ by: ["status"], where: base, _count: { _all: true } });
  const counts: Record<MrStatus, number> = { OPEN: 0, PARTIALLY_ISSUED: 0, ISSUED: 0, CLOSED: 0, CANCELLED: 0 };
  for (const g of grouped) counts[g.status] = g._count._all;
  return { rows: out, counts, truncated };
}

/* ───────────────────────── detail ───────────────────────── */

export async function getRequirement(id: number, user: SessionUser): Promise<Response> {
  return ok(await getRequirementData(id, user));
}

export type RequirementDetail = Awaited<ReturnType<typeof getRequirementData>>;

/**
 * One requirement as data (pages). Throws HttpError 404, or the 403 Response of the jobcard
 * scope check for a work order outside the user's scope.
 */
export async function getRequirementData(id: number, user: SessionUser) {
  const head = await prisma.materialRequirement.findUnique({ where: { id }, select: ACCESS_SELECT });
  if (!head) throw new HttpError("Material requirement not found", 404);
  const denied = await readAccessError(user, head, prisma);
  if (denied) throw denied;
  const mr = await prisma.materialRequirement.findUniqueOrThrow({
    where: { id },
    select: {
      id: true, number: true, date: true, source: true, status: true, qty: true, notes: true, createdById: true, createdAt: true,
      cancelledAt: true, cancelReason: true, projectId: true, jobcardId: true, bomId: true,
      project: { select: { id: true, code: true, name: true, status: true } },
      jobcard: { select: { id: true, number: true, status: true, qtyOrdered: true, qtyProduced: true, startDate: true } },
      bom: { select: { id: true, code: true, kind: true, status: true, finishedItem: { select: { id: true, code: true, name: true, uom: { select: { code: true } } } } } },
      lines: {
        orderBy: { id: "asc" },
        select: {
          id: true, itemId: true, warehouseId: true, requiredQty: true, reservedQty: true, issuedQty: true, shortQty: true, requisitionLineId: true,
          item: { select: { code: true, name: true, isActive: true, uom: { select: { code: true } } } },
          warehouse: { select: { code: true } },
          requisitionLine: { select: { requisition: { select: { id: true, number: true, status: true } } } },
        },
      },
      requisitions: { orderBy: { id: "desc" }, select: { id: true, number: true, date: true, status: true, source: true, _count: { select: { lines: true } } } },
      issueSlips: { orderBy: { id: "desc" }, select: { id: true, number: true, date: true, status: true } },
    },
  });
  const canStock = can(user.role, "stock", "read");
  const itemIds = mr.lines.map((l) => l.itemId);
  // Free stock = what could still be reserved now (ATP); this requirement's own holds are in reservedQty.
  const atp = canStock ? await atpSummary(itemIds, prisma) : null;
  const reservations = await prisma.stockReservation.findMany({
    where: { refType: RES_REF.MR, refId: mr.id },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true, itemId: true, qty: true, consumedQty: true, status: true, createdAt: true, releasedAt: true, releaseReason: true,
      item: { select: { code: true } }, warehouse: { select: { code: true } },
    },
  });
  const createdBy = mr.createdById
    ? (await prisma.user.findUnique({ where: { id: mr.createdById }, select: { name: true } }))?.name ?? null
    : null;

  const planning = mr.source === "BOM_APPROVAL";
  const lines = mr.lines.map((l) => {
    const required = num(l.requiredQty);
    const reserved = num(l.reservedQty);
    const issued = num(l.issuedQty);
    const short = num(l.shortQty);
    const a = atp?.get(l.itemId);
    let free: number | null = null;
    let elsewhere: number | null = null;
    if (a) {
      const w = l.warehouseId ? a.warehouses.find((x) => x.warehouseId === l.warehouseId) : null;
      free = Math.max(0, l.warehouseId ? (w?.atp ?? 0) : a.atp);
      // Free stock in the other stores: a transfer covers it, so it is not bought (the indent nets it too).
      elsewhere = l.warehouseId ? Math.max(0, r3(Math.max(0, a.atp) - free)) : 0;
    }
    return {
      id: l.id,
      itemId: l.itemId,
      itemCode: l.item.code,
      itemName: l.item.name,
      itemActive: l.item.isActive,
      uom: l.item.uom?.code ?? null,
      warehouseId: l.warehouseId,
      warehouseCode: l.warehouse?.code ?? null,
      requiredQty: required,
      reservedQty: reserved,
      issuedQty: issued,
      pendingQty: Math.max(0, r3(required - issued)),
      shortQty: short,
      freeQty: free,
      freeElsewhereQty: elsewhere,
      toBuyQty: free === null ? null : Math.max(0, r3(short - free - (elsewhere ?? 0))),
      requisition: l.requisitionLine?.requisition ?? null,
    };
  });

  const writeDenied = await writeAccessError(user, head, prisma);
  const canWrite = !writeDenied;
  let writeBlockedReason: string | null = null;
  if (writeDenied) {
    // A read-only role gets the plain message; a record-level refusal says who can change it.
    writeBlockedReason = "You can view this requirement but not change it";
    if (can(user.role, "material-requirements", "write")) {
      const body = (await writeDenied.clone().json().catch(() => null)) as { error?: unknown } | null;
      if (typeof body?.error === "string" && body.error) writeBlockedReason = body.error;
    }
  }
  const open = isOpen(mr.status);
  const liveIndent = mr.requisitions.find((r) => r.source === "MR_SHORTAGE" && (LIVE_INDENT_STATUSES as readonly string[]).includes(r.status)) ?? null;
  const needsReserve = lines.some((l) => l.requiredQty - l.issuedQty - l.reservedQty > EPS);
  const anyShort = lines.some((l) => l.shortQty > EPS);
  // A completed or cancelled work order needs no more stock: only cancel / close stays possible.
  const workOrderClosed = open && mr.jobcard && CLOSED_JOBCARD_STATUSES.includes(mr.jobcard.status)
    ? `Work order ${mr.jobcard.number} is ${mr.jobcard.status.toLowerCase()} — cancel or close this requirement to free its stock`
    : null;
  return {
    id: mr.id,
    number: mr.number,
    date: mr.date.toISOString(),
    source: mr.source,
    sourceLabel: MR_SOURCE_LABELS[mr.source],
    status: mr.status,
    statusLabel: MR_STATUS_LABELS[mr.status],
    planning,
    qty: num(mr.qty),
    notes: mr.notes,
    createdBy,
    createdAt: mr.createdAt.toISOString(),
    cancelledAt: mr.cancelledAt ? mr.cancelledAt.toISOString() : null,
    cancelReason: mr.cancelReason,
    project: mr.project,
    jobcard: mr.jobcard
      ? { ...mr.jobcard, qtyOrdered: num(mr.jobcard.qtyOrdered), qtyProduced: num(mr.jobcard.qtyProduced), startDate: mr.jobcard.startDate?.toISOString() ?? null }
      : null,
    bom: mr.bom
      ? { id: mr.bom.id, code: mr.bom.code, kind: mr.bom.kind, status: mr.bom.status, itemId: mr.bom.finishedItem.id, itemCode: mr.bom.finishedItem.code, itemName: mr.bom.finishedItem.name, uom: mr.bom.finishedItem.uom?.code ?? null }
      : null,
    lines,
    reservations: reservations.map((r) => ({
      id: r.id,
      itemId: r.itemId,
      itemCode: r.item.code,
      warehouseCode: r.warehouse?.code ?? null,
      qty: num(r.qty),
      consumedQty: num(r.consumedQty),
      openQty: r.status === "ACTIVE" ? Math.max(0, r3(num(r.qty) - num(r.consumedQty))) : 0,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      releasedAt: r.releasedAt ? r.releasedAt.toISOString() : null,
      releaseReason: r.releaseReason,
    })),
    indents: mr.requisitions.map((r) => ({ id: r.id, number: r.number, date: r.date.toISOString(), status: r.status, source: r.source, lines: r._count.lines })),
    issueSlips: mr.issueSlips.map((s) => ({ id: s.id, number: s.number, date: s.date.toISOString(), status: s.status })),
    canSeeStock: canStock,
    actions: {
      reserve: canWrite && open && !planning && needsReserve && !workOrderClosed,
      raiseIndent: canWrite && open && anyShort && !liveIndent && !workOrderClosed && can(user.role, "requisitions", "write"),
      cancel: canWrite && open,
      cancelLabel: mr.status === "PARTIALLY_ISSUED" ? "Close" : "Cancel",
      liveIndent: liveIndent ? { id: liveIndent.id, number: liveIndent.number } : null,
      writeBlockedReason,
      workOrderClosed,
    },
  };
}

/* ───────────────────────── preview ───────────────────────── */

const previewQuery = z.object({
  bomId: idField("a BOM"),
  qty: qtyField("Quantity to plan"),
  warehouseId: idOptional,
});

export async function previewRequirement(params: URLSearchParams | Record<string, unknown> | undefined, user: SessionUser): Promise<Response> {
  const f = parseInput(previewQuery, queryObject(params));
  const bom = await prisma.bom.findUnique({
    where: { id: f.bomId },
    select: { id: true, code: true, isActive: true, status: true, finishedItem: { select: { code: true, name: true } } },
  });
  if (!bom) throw new HttpError("BOM not found", 404);
  const { leaves } = await explodeBom(bom.id, f.qty, prisma);
  const merged = new Map<number, { itemId: number; itemCode: string; itemName: string; uom: string | null; requiredQty: number }>();
  for (const l of leaves) {
    const cur = merged.get(l.itemId) ?? { itemId: l.itemId, itemCode: l.itemCode, itemName: l.itemName, uom: l.uom ?? null, requiredQty: 0 };
    cur.requiredQty = r3(cur.requiredQty + Number(l.qtyPlanned));
    merged.set(l.itemId, cur);
  }
  const service = new Set(
    (await prisma.item.findMany({ where: { id: { in: [...merged.keys()] }, type: "SERVICE" }, select: { id: true } })).map((i) => i.id),
  );
  const canStock = can(user.role, "stock", "read");
  const atp = canStock ? await atpSummary([...merged.keys()], prisma) : null;
  const lines = [...merged.values()]
    .filter((l) => !service.has(l.itemId) && l.requiredQty > EPS)
    .map((l) => {
      const a = atp?.get(l.itemId);
      let free: number | null = null;
      if (a) {
        const w = f.warehouseId ? a.warehouses.find((x) => x.warehouseId === f.warehouseId) : null;
        free = Math.max(0, f.warehouseId ? (w?.atp ?? 0) : a.atp);
      }
      return { ...l, freeQty: free, shortQty: free === null ? null : Math.max(0, r3(l.requiredQty - free)) };
    });
  return ok({
    bom: { id: bom.id, code: bom.code, isActive: bom.isActive, status: bom.status, itemCode: bom.finishedItem.code, itemName: bom.finishedItem.name },
    qty: f.qty,
    lines,
    skippedServiceItems: service.size,
    canSeeStock: canStock,
  });
}

/* ───────────────────────── create / actions ───────────────────────── */

const createSchema = z.object({
  bomId: idField("a BOM"),
  qty: qtyField("Quantity to plan"),
  jobcardId: idOptional,
  projectId: idOptional,
  warehouseId: idOptional,
  notes: textField(1000),
  reserve: boolField,
  raiseIndent: boolField,
});

export async function createRequirement(body: unknown, user: SessionUser): Promise<Response> {
  const input = parseInput(createSchema, body);
  if (input.raiseIndent && !can(user.role, "requisitions", "write")) {
    return bad(`Your role (${user.role}) cannot raise purchase requisitions`, 403);
  }
  const out = await prisma.$transaction(async (tx) => {
    if (input.jobcardId) {
      const jc = await tx.jobcard.findUnique({
        where: { id: input.jobcardId },
        select: { id: true, assignedOperatorId: true, projectEngineerId: true },
      });
      if (!jc) throw new HttpError("Jobcard not found", 404);
      const denied = (await jobcardAccessError(user, jc, tx)) ?? jobcardWriteAccessError(user, jc);
      if (denied) throw denied;
    }
    const ref = await buildRequirement(tx, {
      source: "MANUAL",
      bomId: input.bomId,
      qty: input.qty,
      jobcardId: input.jobcardId,
      projectId: input.projectId,
      warehouseId: input.warehouseId,
      notes: input.notes || null,
    }, user);
    const reserved = input.reserve ? await reserveForRequirement(tx, ref.id, user) : null;
    const indent = input.raiseIndent ? await raiseIndentForShortage(tx, ref.id, user) : null;
    return { ...ref, reserved, indent };
  }, TX_OPTS);
  return ok(out, 201);
}

const cancelSchema = z.object({ reason: reasonField });

export async function requirementAction(id: number, action: string, body: unknown, user: SessionUser): Promise<Response> {
  if (action === "reserve") {
    const out = await prisma.$transaction(async (tx) => {
      await loadForWrite(tx, id, user);
      return reserveForRequirement(tx, id, user);
    }, TX_OPTS);
    return ok(out);
  }
  if (action === "raise-indent") {
    if (!can(user.role, "requisitions", "write")) return bad(`Your role (${user.role}) cannot raise purchase requisitions`, 403);
    const out = await prisma.$transaction(async (tx) => {
      await loadForWrite(tx, id, user);
      return raiseIndentForShortage(tx, id, user);
    }, TX_OPTS);
    return ok(out, out.created ? 201 : 200);
  }
  if (action === "cancel") {
    const { reason } = parseInput(cancelSchema, body);
    const out = await prisma.$transaction(async (tx) => {
      await loadForWrite(tx, id, user);
      await cancelRequirement(tx, id, reason, user);
      const after = await tx.materialRequirement.findUniqueOrThrow({ where: { id }, select: { id: true, number: true, status: true } });
      return after;
    }, TX_OPTS);
    return ok(out);
  }
  return bad(`Unknown material requirement action: ${action}`, 404);
}
