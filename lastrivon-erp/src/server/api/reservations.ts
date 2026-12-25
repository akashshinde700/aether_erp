import type { Prisma, ReservationRef, ReservationStatus } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { isJobcardScopedRole, jobcardAccessError, jobcardWhereForUser } from "@/lib/scoping";
import { assertProjectExecutable, projectForSalesOrder } from "@/lib/projectGate";
import { fmtQty } from "@/lib/format";
import {
  RESERVATION_REF_LABELS, RESERVATION_REF_TYPES, RES_REF, assertReservable, atpSummary, describeRefs, itemAtp, refInfoKey, reserve,
  type ItemAtp, type ReservationRefInfo,
} from "@/lib/reservations";
import { syncRequirementLines } from "@/lib/materialRequirements";

/*
 * Stock reservations and the availability-to-promise screen (round 3, module A3).
 *
 *   GET  /stock-reservations             list (?status=ACTIVE|CONSUMED|RELEASED|ALL&itemId&warehouseId&refType&refId&projectId&q)
 *   GET  /stock-reservations/:id         detail
 *   POST /stock-reservations             hold stock: MANUAL (a reason), SALES_ORDER or PROJECT
 *   POST /stock-reservations/:id/release {reason}
 *   GET  /stock/availability?itemId|q    physical, held, reserved, ATP and qty pending QC per item and warehouse
 *
 * Work-order (JOBCARD) and material-requirement reservations are made by their documents; a
 * JOBCARD reservation is released by its work order only.
 */

const TX_OPTS = { timeout: 30_000, maxWait: 10_000 } as const;
const EPS = 0.0005;
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/* ───────────────────────── zod helpers (shared with ./materialRequirements) ───────────────────────── */

const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

/** A required positive id ("Select …" when missing). */
export const idField = (label: string) =>
  z.union([z.number(), z.string(), z.null()]).optional().transform((v, ctx) => {
    if (isBlank(v)) {
      ctx.addIssue({ code: "custom", message: `Select ${label}` });
      return z.NEVER;
    }
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) {
      ctx.addIssue({ code: "custom", message: `Invalid ${label}` });
      return z.NEVER;
    }
    return n;
  });

/** An optional positive id (blank = null). */
export const idOptional = z.union([z.number(), z.string(), z.null()]).optional().transform((v, ctx) => {
  if (isBlank(v)) return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) {
    ctx.addIssue({ code: "custom", message: "invalid id" });
    return z.NEVER;
  }
  return n;
});

/** A quantity greater than zero (3 decimals). */
export const qtyField = (label: string) =>
  z.union([z.number(), z.string(), z.null()]).optional().transform((v, ctx) => {
    const n = isBlank(v) ? Number.NaN : Number(v);
    if (!Number.isFinite(n) || n <= 0) {
      ctx.addIssue({ code: "custom", message: `${label} must be greater than zero` });
      return z.NEVER;
    }
    if (n > 1e9) {
      ctx.addIssue({ code: "custom", message: `${label} is too large` });
      return z.NEVER;
    }
    return r3(n);
  });

/** Trimmed optional text. */
export const textField = (max: number) =>
  z.union([z.string(), z.number(), z.null()]).optional()
    .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
    .refine((v) => v.length <= max, `must be at most ${max} characters`);

/** A reason of 3 to 500 characters. */
export const reasonField = z.union([z.string(), z.null()]).optional()
  .transform((v) => (v ?? "").trim())
  .refine((v) => v.length >= 3, "Give a reason (at least 3 characters)")
  .refine((v) => v.length <= 500, "The reason must be at most 500 characters");

export const boolField = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => v === true || v === "true" || v === "1" || v === 1 || v === "on");

const takeField = (max: number, dflt: number) =>
  z.union([z.string(), z.number(), z.null()]).optional().transform((v) => {
    const n = isBlank(v) ? dflt : Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(1, n)) : dflt;
  });

/** Parse a body or query object; the first issue becomes a 422. */
export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid request", 422);
  }
  return res.data;
}

/** URLSearchParams (or a plain object) as a plain object for zod. */
export function queryObject(params: URLSearchParams | Record<string, unknown> | undefined): Record<string, unknown> {
  if (!params) return {};
  if (params instanceof URLSearchParams) {
    const o: Record<string, string> = {};
    for (const [k, v] of params.entries()) o[k] = v;
    return o;
  }
  return params;
}

/* ───────────────────────── row-level scope ───────────────────────── */

/**
 * For jobcard-scoped roles (project engineers, department heads): the reservation refs that
 * point at a work order (directly, or through its material requirement) outside the user's scope.
 * Other roles see every reservation.
 */
async function hiddenRefKeys(
  user: SessionUser,
  refs: readonly { refType: string; refId: number }[],
  db: DbClient,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (!isJobcardScopedRole(user.role)) return hidden;
  const jcRefs = [...new Set(refs.filter((r) => r.refType === "JOBCARD").map((r) => r.refId))];
  const mrRefs = [...new Set(refs.filter((r) => r.refType === "MATERIAL_REQUIREMENT").map((r) => r.refId))];
  const mrs = mrRefs.length
    ? await db.materialRequirement.findMany({ where: { id: { in: mrRefs }, jobcardId: { not: null } }, select: { id: true, jobcardId: true } })
    : [];
  const jcIds = [...new Set([...jcRefs, ...mrs.map((m) => m.jobcardId as number)])];
  if (!jcIds.length) return hidden;
  const scope = await jobcardWhereForUser(user, db);
  const visible = new Set(
    (await db.jobcard.findMany({ where: { AND: [{ id: { in: jcIds } }, scope] }, select: { id: true } })).map((j) => j.id),
  );
  for (const id of jcRefs) if (!visible.has(id)) hidden.add(refInfoKey("JOBCARD", id));
  for (const m of mrs) if (!visible.has(m.jobcardId as number)) hidden.add(refInfoKey("MATERIAL_REQUIREMENT", m.id));
  return hidden;
}

/** The jobcard behind a reservation ref (directly or through its MR), for the detail access check. */
async function refJobcard(refType: ReservationRef, refId: number, db: DbClient) {
  let jobcardId: number | null = null;
  if (refType === "JOBCARD") jobcardId = refId;
  else if (refType === "MATERIAL_REQUIREMENT") {
    jobcardId = (await db.materialRequirement.findUnique({ where: { id: refId }, select: { jobcardId: true } }))?.jobcardId ?? null;
  }
  if (!jobcardId) return null;
  return db.jobcard.findUnique({ where: { id: jobcardId }, select: { id: true, assignedOperatorId: true, projectEngineerId: true } });
}

/* ───────────────────────── list / detail ───────────────────────── */

const STATUS_FILTERS = ["ACTIVE", "CONSUMED", "RELEASED", "ALL"] as const;

const listQuery = z.object({
  status: z.union([z.enum(STATUS_FILTERS), z.literal("")]).optional().transform((v) => v || "ACTIVE"),
  itemId: idOptional,
  warehouseId: idOptional,
  projectId: idOptional,
  refType: z.union([z.enum(RESERVATION_REF_TYPES), z.literal("")]).optional().transform((v) => v || null),
  refId: idOptional,
  q: textField(100),
  take: takeField(1000, 500),
});

const RES_SELECT = {
  id: true, itemId: true, warehouseId: true, qty: true, consumedQty: true, refType: true, refId: true, projectId: true,
  status: true, notes: true, createdById: true, createdAt: true, releasedAt: true, releaseReason: true,
  item: { select: { code: true, name: true, uom: { select: { code: true } } } },
  warehouse: { select: { code: true, name: true } },
  project: { select: { code: true, name: true } },
} satisfies Prisma.StockReservationSelect;

type ResRow = Prisma.StockReservationGetPayload<{ select: typeof RES_SELECT }>;

export type ReservationView = {
  id: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  warehouseId: number | null;
  warehouseCode: string | null;
  qty: number;
  consumedQty: number;
  openQty: number;
  refType: ReservationRef;
  refTypeLabel: string;
  refId: number;
  refLabel: string;
  refHref: string | null;
  projectId: number | null;
  projectCode: string | null;
  status: ReservationStatus;
  notes: string | null;
  createdAt: string;
  createdBy: string | null;
  releasedAt: string | null;
  releaseReason: string | null;
};

async function toViews(rows: ResRow[], user: SessionUser, db: DbClient): Promise<{ views: ReservationView[]; hidden: number }> {
  const hiddenKeys = await hiddenRefKeys(user, rows, db);
  const visible = rows.filter((r) => !hiddenKeys.has(refInfoKey(r.refType, r.refId)));
  const refs = await describeRefs(visible, db);
  const userIds = [...new Set(visible.map((r) => r.createdById).filter((x): x is number => Boolean(x)))];
  const users = userIds.length
    ? new Map((await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]))
    : new Map<number, string>();
  const views = visible.map((r): ReservationView => {
    const ref = refs.get(refInfoKey(r.refType, r.refId)) as ReservationRefInfo | undefined;
    const qty = num(r.qty);
    const consumed = num(r.consumedQty);
    return {
      id: r.id,
      itemId: r.itemId,
      itemCode: r.item.code,
      itemName: r.item.name,
      uom: r.item.uom?.code ?? null,
      warehouseId: r.warehouseId,
      warehouseCode: r.warehouse?.code ?? null,
      qty,
      consumedQty: consumed,
      openQty: r.status === "ACTIVE" ? Math.max(0, r3(qty - consumed)) : 0,
      refType: r.refType,
      refTypeLabel: RESERVATION_REF_LABELS[r.refType],
      refId: r.refId,
      refLabel: ref?.label ?? `${RESERVATION_REF_LABELS[r.refType]} #${r.refId}`,
      refHref: ref?.href ?? null,
      projectId: r.projectId,
      projectCode: r.project?.code ?? null,
      status: r.status,
      notes: r.notes,
      createdAt: r.createdAt.toISOString(),
      createdBy: r.createdById ? users.get(r.createdById) ?? null : null,
      releasedAt: r.releasedAt ? r.releasedAt.toISOString() : null,
      releaseReason: r.releaseReason,
    };
  });
  return { views, hidden: rows.length - visible.length };
}

export type ReservationListData = {
  rows: ReservationView[];
  counts: Record<ReservationStatus, number>;
  truncated: boolean;
  /** Rows left out because they belong to work orders outside the user's scope. */
  hidden: number;
  status: (typeof STATUS_FILTERS)[number];
};

/** The list as data (pages); `listReservations` wraps it for the API. */
export async function listReservationsData(
  params: URLSearchParams | Record<string, unknown> | undefined,
  user: SessionUser,
): Promise<ReservationListData> {
  const f = parseInput(listQuery, queryObject(params));
  const base: Prisma.StockReservationWhereInput = {
    ...(f.itemId ? { itemId: f.itemId } : {}),
    ...(f.warehouseId ? { warehouseId: f.warehouseId } : {}),
    ...(f.projectId ? { projectId: f.projectId } : {}),
    ...(f.refType ? { refType: f.refType } : {}),
    ...(f.refId ? { refId: f.refId } : {}),
    ...(f.q
      ? { OR: [{ item: { is: { code: { contains: f.q } } } }, { item: { is: { name: { contains: f.q } } } }, { notes: { contains: f.q } }] }
      : {}),
  };
  const where: Prisma.StockReservationWhereInput = f.status === "ALL" ? base : { ...base, status: f.status };
  const rows = await prisma.stockReservation.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: f.take + 1,
    select: RES_SELECT,
  });
  const truncated = rows.length > f.take;
  const { views, hidden } = await toViews(rows.slice(0, f.take), user, prisma);
  const counts: Record<ReservationStatus, number> = { ACTIVE: 0, CONSUMED: 0, RELEASED: 0 };
  if (isJobcardScopedRole(user.role)) {
    // Scoped roles count only what they may open: holds of work orders outside their scope are left out.
    const all = await prisma.stockReservation.findMany({ where: base, select: { status: true, refType: true, refId: true } });
    const hiddenAll = await hiddenRefKeys(user, all, prisma);
    for (const r of all) if (!hiddenAll.has(refInfoKey(r.refType, r.refId))) counts[r.status] += 1;
  } else {
    const grouped = await prisma.stockReservation.groupBy({ by: ["status"], where: base, _count: { _all: true } });
    for (const g of grouped) counts[g.status] = g._count._all;
  }
  return { rows: views, counts, truncated, hidden, status: f.status };
}

export async function listReservations(params: URLSearchParams | Record<string, unknown> | undefined, user: SessionUser): Promise<Response> {
  return ok(await listReservationsData(params, user));
}

/**
 * One reservation as data (pages). Throws HttpError 404, or the 403 Response of the jobcard
 * scope check when it belongs to a work order outside the user's scope.
 */
export async function getReservationData(id: number, user: SessionUser) {
  const row = await prisma.stockReservation.findUnique({ where: { id }, select: RES_SELECT });
  if (!row) throw new HttpError("Reservation not found", 404);
  if (isJobcardScopedRole(user.role)) {
    const jc = await refJobcard(row.refType, row.refId, prisma);
    if (jc) {
      const denied = await jobcardAccessError(user, jc, prisma);
      if (denied) throw denied;
    }
  }
  const { views } = await toViews([row], user, prisma);
  const view = views[0];
  if (!view) throw new HttpError("Reservation not found", 404);
  const atp = await itemAtp(row.itemId, prisma);
  const canWrite = can(user.role, "stock-reservations", "write");
  return {
    ...view,
    atp: {
      physical: atp.physical, held: atp.held, reserved: atp.reserved, atp: atp.atp,
      warehouses: atp.warehouses.map((w) => ({ code: w.code, name: w.name, nettable: w.nettable, physical: w.physical, reserved: w.reserved, atp: w.atp })),
    },
    canRelease: canWrite && row.status === "ACTIVE" && row.refType !== "JOBCARD",
    releaseBlockedReason: row.status === "ACTIVE" && row.refType === "JOBCARD"
      ? "Held for a work order — released when the work order is cancelled or closed"
      : null,
  };
}

export async function getReservation(id: number, user: SessionUser): Promise<Response> {
  return ok(await getReservationData(id, user));
}

/* ───────────────────────── create / release ───────────────────────── */

const MANUAL_REF_TYPES = ["MANUAL", "SALES_ORDER", "PROJECT"] as const;
const SO_RESERVABLE = new Set(["CONFIRMED", "PROCESSING"]);

const createSchema = z.object({
  itemId: idField("the item to reserve"),
  warehouseId: idOptional,
  qty: qtyField("Quantity to reserve"),
  refType: z.union([z.enum(MANUAL_REF_TYPES), z.literal(""), z.null()]).optional().transform((v) => v || "MANUAL"),
  refId: idOptional,
  notes: textField(500),
  allowShort: boolField,
});

export async function createReservation(body: unknown, user: SessionUser): Promise<Response> {
  const input = parseInput(createSchema, body);
  if (input.refType === "MANUAL" && input.notes.length < 3) throw new HttpError("Say why the stock is held (at least 3 characters)", 422);
  if (input.refType === "SALES_ORDER" && !input.refId) throw new HttpError("Select the sales order to reserve for", 422);
  if (input.refType === "PROJECT" && !input.refId) throw new HttpError("Select the project to reserve for", 422);

  const out = await prisma.$transaction(async (tx) => {
    const { item, warehouse } = await assertReservable(tx, input.itemId, input.warehouseId);
    let projectId: number | null = null;
    let refLabel = "Manual hold";
    if (input.refType === "SALES_ORDER") {
      const soId = input.refId as number;
      const so = await tx.salesOrder.findUnique({
        where: { id: soId },
        select: { id: true, number: true, status: true, lines: { where: { itemId: item.id }, select: { qty: true, qtyDispatched: true } } },
      });
      if (!so) throw new HttpError("Sales order not found", 404);
      if (!SO_RESERVABLE.has(so.status)) {
        throw new HttpError(`Sales order ${so.number} is ${so.status.toLowerCase().replace(/_/g, " ")} — reserve stock against a confirmed order`, 409);
      }
      if (!so.lines.length) throw new HttpError(`${item.code} is not on sales order ${so.number}`, 422);
      const open = r3(so.lines.reduce((s, l) => s + Math.max(0, num(l.qty) - num(l.qtyDispatched)), 0));
      const heldRows = await tx.stockReservation.findMany({
        where: { refType: RES_REF.SALES_ORDER, refId: so.id, itemId: item.id, status: "ACTIVE" },
        select: { qty: true, consumedQty: true },
      });
      const held = r3(heldRows.reduce((s, r) => s + Math.max(0, num(r.qty) - num(r.consumedQty)), 0));
      if (input.qty > open - held + EPS) {
        throw new HttpError(
          `Sales order ${so.number} still needs only ${fmtQty(Math.max(0, open - held))} of ${item.code} (${fmtQty(held)} already reserved)`,
          422,
        );
      }
      projectId = (await projectForSalesOrder(so.id, tx))?.id ?? null;
      refLabel = so.number;
    } else if (input.refType === "PROJECT") {
      const p = await assertProjectExecutable(input.refId as number, tx, "reserve stock for it");
      projectId = p?.id ?? (input.refId as number);
      refLabel = p?.code ?? `Project #${input.refId}`;
    }
    const res = await reserve(tx, {
      itemId: item.id,
      warehouseId: warehouse?.id ?? null,
      qty: input.qty,
      refType: input.refType,
      refId: input.refType === "MANUAL" ? 0 : (input.refId as number),
      projectId,
      notes: input.notes || null,
      allowShort: input.allowShort,
    }, user);
    if (!res.reservationId) {
      throw new HttpError(`Nothing of ${item.code} is available to promise in ${warehouse?.code ?? "any store"}`, 409);
    }
    if (input.refType === "MANUAL") {
      await tx.stockReservation.update({ where: { id: res.reservationId }, data: { refId: res.reservationId } });
    }
    await audit(user.email, "CREATE", "StockReservation", res.reservationId, tx, {
      userId: user.id,
      details: {
        item: item.code, warehouse: warehouse?.code ?? "any store", qty: res.reserved, asked: input.qty, short: res.short,
        refType: input.refType, ref: refLabel, notes: input.notes || null,
      },
    });
    return { id: res.reservationId, reserved: res.reserved, short: res.short };
  }, TX_OPTS);
  return ok(out, 201);
}

const releaseSchema = z.object({ reason: reasonField });

export async function releaseReservation(id: number, body: unknown, user: SessionUser): Promise<Response> {
  const { reason } = parseInput(releaseSchema, body);
  const out = await prisma.$transaction(async (tx) => {
    const row = await tx.stockReservation.findUnique({
      where: { id },
      select: { id: true, status: true, refType: true, refId: true, qty: true, consumedQty: true, item: { select: { code: true } }, warehouse: { select: { code: true } } },
    });
    if (!row) throw new HttpError("Reservation not found", 404);
    if (row.status !== "ACTIVE") throw new HttpError(`Reservation #${row.id} is already ${row.status.toLowerCase()}`, 409);
    if (row.refType === "JOBCARD") {
      throw new HttpError("This stock is held for a work order — it is released when the work order is cancelled or closed", 409);
    }
    const open = Math.max(0, r3(num(row.qty) - num(row.consumedQty)));
    const claim = await tx.stockReservation.updateMany({
      where: { id: row.id, status: "ACTIVE" },
      data: { status: "RELEASED", releasedAt: new Date(), releaseReason: reason },
    });
    if (claim.count !== 1) throw new HttpError("The reservation changed — refresh and try again", 409);
    if (row.refType === "MATERIAL_REQUIREMENT") await syncRequirementLines(tx, row.refId);
    const refs = await describeRefs([{ refType: row.refType, refId: row.refId }], tx);
    await audit(user.email, "RELEASE", "StockReservation", row.id, tx, {
      userId: user.id,
      details: {
        item: row.item.code, warehouse: row.warehouse?.code ?? "any store", released: open,
        ref: refs.get(refInfoKey(row.refType, row.refId))?.label ?? `${row.refType} #${row.refId}`, reason,
      },
    });
    return { id: row.id, status: "RELEASED" as const, released: open };
  }, TX_OPTS);
  return ok(out);
}

/* ───────────────────────── availability (ATP) ───────────────────────── */

const availabilityQuery = z.object({
  itemId: idOptional,
  q: textField(100),
  take: takeField(500, 200),
});

export type AvailabilityRow = {
  itemId: number;
  code: string;
  name: string;
  type: string;
  uom: string | null;
  isActive: boolean;
  minStock: number;
  /** Stock in active nettable stores. */
  physical: number;
  /** Part of physical in quarantined / on-hold / rejected / expired lots. */
  held: number;
  reserved: number;
  atp: number;
  /** Received on GRNs still PENDING (not in stock yet). */
  pendingGrn: number;
  /** Stock in QC-hold stores (awaiting a quality decision). */
  qcHold: number;
  /** pendingGrn + qcHold. */
  pendingQc: number;
  wip: number;
  rejected: number;
};

function bucket(a: ItemAtp | undefined, kind: string): number {
  if (!a) return 0;
  return r3(a.warehouses.filter((w) => w.kind === kind && w.active).reduce((s, w) => s + w.physical, 0));
}

export type AvailabilityWarehouse = {
  warehouseId: number; code: string; name: string; kind: string; active: boolean; nettable: boolean;
  physical: number; held: number; pinned: number; reserved: number; atp: number;
};

export type AvailabilityData = {
  rows: AvailabilityRow[];
  truncated: boolean;
  /** With ?itemId only: */
  item?: AvailabilityRow;
  floating?: number;
  warehouses?: AvailabilityWarehouse[];
  reservations?: ReservationView[];
  hiddenReservations?: number;
  pendingGrns?: { grnId: number; number: string; date: string; qty: number; warehouseCode: string | null }[];
};

export async function stockAvailability(params: URLSearchParams | Record<string, unknown> | undefined, user: SessionUser): Promise<Response> {
  return ok(await stockAvailabilityData(params, user));
}

/** The availability figures as data (pages); `stockAvailability` wraps it for the API. */
export async function stockAvailabilityData(
  params: URLSearchParams | Record<string, unknown> | undefined,
  user: SessionUser,
): Promise<AvailabilityData> {
  const f = parseInput(availabilityQuery, queryObject(params));
  const itemSelect = { id: true, code: true, name: true, type: true, isActive: true, minStock: true, uom: { select: { code: true } } } as const;
  let items: Prisma.ItemGetPayload<{ select: typeof itemSelect }>[];
  let truncated = false;
  if (f.itemId) {
    const it = await prisma.item.findUnique({ where: { id: f.itemId }, select: itemSelect });
    if (!it) throw new HttpError("Item not found", 404);
    items = [it];
  } else if (f.q) {
    items = await prisma.item.findMany({
      where: { type: { not: "SERVICE" }, OR: [{ code: { contains: f.q } }, { name: { contains: f.q } }] },
      orderBy: { code: "asc" },
      take: f.take + 1,
      select: itemSelect,
    });
  } else {
    // Every stocked item with stock or a reservation.
    const all = await atpSummary("all", prisma);
    items = await prisma.item.findMany({
      where: { id: { in: [...all.keys()] }, type: { not: "SERVICE" } },
      orderBy: { code: "asc" },
      take: f.take + 1,
      select: itemSelect,
    });
  }
  if (items.length > f.take) {
    truncated = true;
    items = items.slice(0, f.take);
  }
  const ids = items.map((i) => i.id);
  const atp = await atpSummary(ids, prisma);
  const pending = ids.length
    ? await prisma.grnLine.groupBy({ by: ["itemId"], where: { itemId: { in: ids }, grn: { is: { status: "PENDING" } } }, _sum: { qty: true } })
    : [];
  const pendingBy = new Map(pending.map((p) => [p.itemId, r3(num(p._sum.qty))]));
  const rows: AvailabilityRow[] = items.map((i) => {
    const a = atp.get(i.id);
    const pendingGrn = pendingBy.get(i.id) ?? 0;
    const qcHold = bucket(a, "QC_HOLD");
    return {
      itemId: i.id,
      code: i.code,
      name: i.name,
      type: i.type,
      uom: i.uom?.code ?? null,
      isActive: i.isActive,
      minStock: num(i.minStock),
      physical: a?.physical ?? 0,
      held: a?.held ?? 0,
      reserved: a?.reserved ?? 0,
      atp: a?.atp ?? 0,
      pendingGrn,
      qcHold,
      pendingQc: r3(pendingGrn + qcHold),
      wip: bucket(a, "WIP"),
      rejected: bucket(a, "REJECTED"),
    };
  });
  if (!f.itemId) return { rows, truncated };

  // One item: the warehouse breakdown, who holds it and what is waiting for QC.
  const a = atp.get(f.itemId);
  const resRows = await prisma.stockReservation.findMany({
    where: { itemId: f.itemId, status: "ACTIVE" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: RES_SELECT,
  });
  const { views, hidden } = await toViews(resRows, user, prisma);
  const grnLines = await prisma.grnLine.findMany({
    where: { itemId: f.itemId, grn: { is: { status: "PENDING" } } },
    orderBy: { id: "asc" },
    take: 50,
    select: { qty: true, grn: { select: { id: true, number: true, date: true } }, warehouse: { select: { code: true } } },
  });
  return {
    rows,
    truncated: false,
    item: rows[0],
    floating: a?.floating ?? 0,
    warehouses: (a?.warehouses ?? []).map((w) => ({
      warehouseId: w.warehouseId, code: w.code, name: w.name, kind: w.kind, active: w.active, nettable: w.nettable,
      physical: w.physical, held: w.held, pinned: w.pinned, reserved: w.reserved, atp: w.atp,
    })),
    reservations: views,
    hiddenReservations: hidden,
    pendingGrns: grnLines.map((g) => ({
      grnId: g.grn.id, number: g.grn.number, date: g.grn.date.toISOString(), qty: num(g.qty), warehouseCode: g.warehouse?.code ?? null,
    })),
  };
}
