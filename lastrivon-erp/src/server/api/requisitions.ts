import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, ok } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { notifyUsers } from "@/lib/notify";
import { can } from "@/lib/permissions";
import { businessDay } from "@/lib/format";
import { grantHolders, hasGrant } from "@/lib/grants";
import { REQ_CANCELLABLE_STATUSES, REQ_EDITABLE_STATUSES, REQ_PRIORITY_KEYS } from "@/components/requisition/meta";
import { r2, r3 } from "./helpers";
import { dayValue, enumOpt, idOpt, nul, numOpt, parse, txt } from "./deliveryChallans";
import { createPurchaseOrderTx, preferredTerms, termsOf, vendorTermsFor } from "./purchaseFlow";

/**
 * Indent-quantity claims for purchase-order lines (round 3 · B1, used by C8's RFQ award). Note that
 * createDoc("purchase-orders") already claims the lines that carry requisitionLineId: call this only
 * for PO lines created some other way, never for the same lines twice.
 */
export { claimRequisitionLines } from "./purchaseFlow";

/*
 * Purchase requisition (indent): a department asks for material → an indent approver (ADMIN,
 * MANAGER, or a user holding the APPROVE_INDENT grant) approves or rejects → purchasing converts
 * the approved lines into DRAFT purchase order(s), one per vendor, in one go or in parts
 * (PurchaseRequisitionLine.orderedQty tracks what is on order; round 3 · B1).
 */

type Tx = Prisma.TransactionClient;

const EPS = 0.0005;

const boolOpt = z.union([z.boolean(), z.string()]).optional().transform((v) => v === true || v === "true");

const requisitionSchema = z.object({
  date: txt(30),
  requiredBy: txt(30),
  departmentId: idOpt,
  priority: enumOpt(REQ_PRIORITY_KEYS),
  purpose: txt(1000),
  lines: z.array(z.unknown()).max(100, "a requisition can have at most 100 lines").optional(),
  submit: boolOpt,
});
const lineSchema = z.object({
  itemId: idOpt,
  qty: numOpt,
  estRate: numOpt,
  vendorId: idOpt,
  remarks: txt(300),
});
const convertSchema = z.object({
  expectedDate: txt(30),
  lines: z.array(z.object({ lineId: idOpt, vendorId: idOpt, rate: numOpt, qty: numOpt })).max(100).optional(),
});
const reasonSchema = z.object({ reason: txt(500) });

/** RFQ statuses that still source the requisition (convert must wait for them). */
const OPEN_RFQ_STATUSES = ["DRAFT", "SENT", "QUOTED", "AWARDED"] as const;

/** Who may edit / submit / cancel a requisition: purchasing roles, the requester, or the requester's department head. */
export function canManageRequisition(
  user: Pick<SessionUser, "id" | "role" | "departmentId">,
  req: { requestedById: number | null; departmentId: number | null },
): boolean {
  if (user.role === "ADMIN" || user.role === "MANAGER" || user.role === "STAFF") return true;
  if (req.requestedById === user.id) return true;
  return user.role === "DEPARTMENT_HEAD" && Boolean(user.departmentId) && req.departmentId === user.departmentId;
}

/**
 * Row-level visibility: purchasing roles see every requisition; a department head sees their
 * department's and their own; anyone else (project engineers) sees only their own.
 */
export function requisitionScope(user: Pick<SessionUser, "id" | "role" | "departmentId">): Prisma.PurchaseRequisitionWhereInput {
  if (user.role === "ADMIN" || user.role === "MANAGER" || user.role === "STAFF") return {};
  if (user.role === "DEPARTMENT_HEAD" && user.departmentId) {
    return { OR: [{ requestedById: user.id }, { departmentId: user.departmentId }] };
  }
  return { requestedById: user.id };
}

/**
 * Requisitions waiting for this user's review: visible to them, PENDING_APPROVAL, and not raised by
 * them (an Admin may review their own). The same filter drives /requisitions?tab=pending and the
 * purchase / home dashboard counts; callers show it only to APPROVE_INDENT holders.
 */
export function pendingIndentWhere(user: Pick<SessionUser, "id" | "role" | "departmentId">): Prisma.PurchaseRequisitionWhereInput {
  return {
    AND: [
      requisitionScope(user),
      { status: "PENDING_APPROVAL" },
      ...(user.role === "ADMIN" ? [] : [{ OR: [{ requestedById: null }, { requestedById: { not: user.id } }] }]),
    ],
  };
}

/** In-memory twin of pendingIndentWhere for rows already loaded with requisitionScope(user). */
export function awaitsIndentReview(user: Pick<SessionUser, "id" | "role">, req: { status: string; requestedById: number | null }): boolean {
  return req.status === "PENDING_APPROVAL" && (user.role === "ADMIN" || req.requestedById !== user.id);
}

async function prepareRequisition(input: z.infer<typeof requisitionSchema>, user: SessionUser, tx: Tx) {
  const date = dayValue(input.date, "requisition date") ?? businessDay();
  const requiredBy = dayValue(input.requiredBy, "required-by date");
  if (requiredBy && requiredBy.getTime() < date.getTime()) throw new HttpError("The required-by date cannot be before the requisition date", 422);

  const departmentId = input.departmentId ?? user.departmentId ?? null;
  if (departmentId) {
    const dept = await tx.department.findFirst({ where: { id: departmentId, isActive: true }, select: { id: true } });
    if (!dept) throw new HttpError("Select an active department", 422);
  }

  const rawLines = (input.lines ?? []).map((raw, i) => {
    const res = lineSchema.safeParse(raw);
    if (!res.success) {
      const first = res.error.issues[0];
      throw new HttpError(`Line ${i + 1}: ${first?.path?.length ? `${first.path.join(".")} ` : ""}${first?.message ?? "invalid"}`, 422);
    }
    return res.data;
  }).filter((l) => l.itemId || (l.qty ?? 0) !== 0);
  if (!rawLines.length) throw new HttpError("Add at least one item", 422);

  const itemIds = [...new Set(rawLines.map((l) => l.itemId).filter((x): x is number => Boolean(x)))];
  const items = await tx.item.findMany({
    where: { id: { in: itemIds } },
    select: { id: true, code: true, isActive: true, purchaseRate: true, standardCost: true, preferredVendorId: true },
  });
  const itemMap = new Map(items.map((i) => [i.id, i]));

  const vendorIds = [...new Set([
    ...rawLines.map((l) => l.vendorId),
    ...items.map((i) => i.preferredVendorId),
  ].filter((x): x is number => Boolean(x)))];
  const vendors = vendorIds.length
    ? await tx.party.findMany({ where: { id: { in: vendorIds } }, select: { id: true, name: true, type: true, isActive: true } })
    : [];
  const vendorOk = new Map(vendors.map((v) => [v.id, v.isActive && v.type !== "CUSTOMER"]));

  const lines = rawLines.map((l, i) => {
    const label = `Line ${i + 1}`;
    if (!l.itemId) throw new HttpError(`${label}: pick an item`, 422);
    const item = itemMap.get(l.itemId);
    if (!item) throw new HttpError(`${label}: item not found`, 422);
    if (!item.isActive) throw new HttpError(`${label}: ${item.code} is inactive`, 422);
    const qty = r3(l.qty ?? 0);
    if (!(qty > 0)) throw new HttpError(`${label}: quantity must be more than zero`, 422);
    if (qty > 1e9) throw new HttpError(`${label}: quantity is too large`, 422);
    const fallbackRate = Number(item.purchaseRate ?? 0) || Number(item.standardCost ?? 0) || 0;
    const estRate = l.estRate ?? (fallbackRate > 0 ? fallbackRate : null);
    if (estRate !== null && (estRate < 0 || estRate > 1e10)) throw new HttpError(`${label}: estimated rate must be zero or more`, 422);
    let vendorId = l.vendorId;
    if (vendorId && !vendorOk.get(vendorId)) throw new HttpError(`${label}: the vendor must be an active supplier`, 422);
    if (!vendorId && item.preferredVendorId && vendorOk.get(item.preferredVendorId)) vendorId = item.preferredVendorId;
    return { itemId: item.id, qty, estRate: estRate === null ? null : r2(estRate), vendorId: vendorId ?? null, remarks: nul(l.remarks) };
  });

  return {
    header: { date, requiredBy, departmentId, priority: input.priority ?? "MEDIUM", purpose: nul(input.purpose) },
    lines,
  };
}

/** Indent approvers to notify: ADMIN, MANAGER and APPROVE_INDENT holders, without the submitter. */
async function approverIds(excludeUserId: number, tx: Tx): Promise<number[]> {
  return (await grantHolders("APPROVE_INDENT", tx)).filter((id) => id !== excludeUserId);
}

async function submitTx(tx: Tx, id: number, user: SessionUser): Promise<void> {
  const req = await tx.purchaseRequisition.findUnique({ where: { id }, include: { _count: { select: { lines: true } } } });
  if (!req) throw new HttpError("Requisition not found", 404);
  if (!canManageRequisition(user, req)) throw new HttpError("You can submit only your own (or your department's) requisitions", 403);
  if (!REQ_EDITABLE_STATUSES.includes(req.status)) throw new HttpError(`A ${req.status.toLowerCase().replace(/_/g, " ")} requisition cannot be submitted`, 409);
  if (req._count.lines === 0) throw new HttpError("Add at least one item before submitting", 422);
  const claim = await tx.purchaseRequisition.updateMany({
    where: { id, status: req.status },
    data: { status: "PENDING_APPROVAL", rejectReason: null, approvedById: null, approvedAt: null },
  });
  if (claim.count !== 1) throw new HttpError("The requisition changed — refresh and try again", 409);
  await notifyUsers(await approverIds(user.id, tx), {
    type: "APPROVAL",
    title: `Requisition ${req.number} awaits approval`,
    body: `${user.name}${req.purpose ? ` — ${req.purpose.slice(0, 120)}` : ""}`,
    link: `/requisitions/${id}`,
  }, tx);
  await audit(user.email, "SUBMIT", "PurchaseRequisition", id, tx, { userId: user.id, details: { number: req.number, lines: req._count.lines } });
}

export async function createRequisition(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(requisitionSchema, body);
  const created = await prisma.$transaction(async (tx) => {
    const { header, lines } = await prepareRequisition(input, user, tx);
    const number = await nextNumber("REQ", tx);
    const req = await tx.purchaseRequisition.create({
      data: { ...header, number, status: "DRAFT", requestedById: user.id, lines: { create: lines } },
    });
    await audit(user.email, "CREATE", "PurchaseRequisition", req.id, tx, { userId: user.id, details: { number, lines: lines.length } });
    if (input.submit) await submitTx(tx, req.id, user);
    return req;
  });
  return ok({ id: created.id, number: created.number });
}

export async function updateRequisition(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(requisitionSchema, body);
  await prisma.$transaction(async (tx) => {
    const current = await tx.purchaseRequisition.findUnique({ where: { id }, select: { status: true, requestedById: true, departmentId: true } });
    if (!current) throw new HttpError("Requisition not found", 404);
    if (!canManageRequisition(user, current)) throw new HttpError("You can edit only your own (or your department's) requisitions", 403);
    if (!REQ_EDITABLE_STATUSES.includes(current.status)) throw new HttpError("Only a draft or rejected requisition can be edited", 409);
    const { header, lines } = await prepareRequisition(input, user, tx);
    const claim = await tx.purchaseRequisition.updateMany({
      where: { id, status: current.status },
      data: { ...header, status: "DRAFT", rejectReason: null, approvedById: null, approvedAt: null },
    });
    if (claim.count !== 1) throw new HttpError("The requisition changed while saving — refresh and try again", 409);
    await tx.purchaseRequisitionLine.deleteMany({ where: { requisitionId: id } });
    await tx.purchaseRequisitionLine.createMany({ data: lines.map((l) => ({ ...l, requisitionId: id })) });
    await audit(user.email, "UPDATE", "PurchaseRequisition", id, tx, { userId: user.id, details: { from: current.status, lines: lines.length } });
    if (input.submit) await submitTx(tx, id, user);
  });
  return ok({ id });
}

/** Approve / reject: the APPROVE_INDENT grant (DB-fresh), within the reviewer's visibility, never their own (Admin excepted). */
async function review(id: number, approve: boolean, reason: string, user: SessionUser): Promise<Response> {
  if (!(await hasGrant(user, "APPROVE_INDENT"))) {
    return bad("You need the Indent approval right to approve or reject requisitions", 403);
  }
  if (!approve && !reason) return bad("Give a reason for rejecting the requisition", 422);
  await prisma.$transaction(async (tx) => {
    const req = await tx.purchaseRequisition.findFirst({
      where: { AND: [{ id }, requisitionScope(user)] },
      select: { status: true, number: true, requestedById: true },
    });
    if (!req) throw new HttpError("Requisition not found", 404);
    if (req.status !== "PENDING_APPROVAL") throw new HttpError(`Only a requisition pending approval can be ${approve ? "approved" : "rejected"} (current: ${req.status})`, 409);
    if (req.requestedById === user.id && user.role !== "ADMIN") {
      throw new HttpError("You raised this requisition — another manager (or an Admin) must review it", 403);
    }
    const claim = await tx.purchaseRequisition.updateMany({
      where: { id, status: "PENDING_APPROVAL" },
      data: approve
        ? { status: "APPROVED", approvedById: user.id, approvedAt: new Date(), rejectReason: null }
        : { status: "REJECTED", rejectReason: reason, approvedById: null, approvedAt: null },
    });
    if (claim.count !== 1) throw new HttpError("The requisition changed — refresh and try again", 409);
    if (req.requestedById && req.requestedById !== user.id) {
      await notifyUsers([req.requestedById], {
        type: "INFO",
        title: approve ? `Requisition ${req.number} approved` : `Requisition ${req.number} rejected`,
        body: approve ? `Approved by ${user.name}` : `${user.name}: ${reason}`,
        link: `/requisitions/${id}`,
      }, tx);
    }
    await audit(user.email, approve ? "APPROVE" : "REJECT", "PurchaseRequisition", id, tx, { userId: user.id, details: approve ? { number: req.number } : { reason } });
  });
  return ok({ id });
}

export type ConvertedRequisition = {
  purchaseOrders: { id: number; number: string; vendor: string }[];
  /** Every line is now fully on order (the requisition moved to ORDERED). */
  fullyOrdered: boolean;
  /** Non-blocking notes (quantities below a supplier's MOQ). */
  warnings: string[];
};

/**
 * APPROVED → DRAFT purchase order(s), one per vendor, inside the caller's transaction.
 * Body: { expectedDate?, lines?: [{ lineId, qty?, vendorId?, rate? }] }. Every requisition line is
 * ordered: by default its remaining quantity (qty − orderedQty), or `qty` from the override (0
 * leaves the line for later). Vendor: override → the line's vendor → the item's preferred vendor
 * price-list row → Item.preferredVendorId. Rate: override → the valid ItemVendor.lastRate for
 * (item, vendor) → the requisition's estimated rate → Item.purchaseRate. The POs go through the
 * same rules as createDoc("purchase-orders") (active supplier, createdById, project gate,
 * requisitionLineId claims). The requisition becomes ORDERED only when every line is fully ordered;
 * otherwise it stays APPROVED for the next convert. An open RFQ on the requisition blocks (409).
 */
export async function convertRequisitionTx(tx: Tx, id: number, body: Record<string, unknown>, user: SessionUser): Promise<ConvertedRequisition> {
  const input = parse(convertSchema, body);
  const req = await tx.purchaseRequisition.findUnique({
    where: { id },
    include: {
      lines: {
        orderBy: { id: "asc" },
        include: { item: { select: { id: true, code: true, name: true, purchaseRate: true, preferredVendorId: true } } },
      },
    },
  });
  if (!req) throw new HttpError("Requisition not found", 404);
  if (req.status !== "APPROVED") throw new HttpError(`Only an approved requisition can be converted (current: ${req.status})`, 409);
  if (!req.lines.length) throw new HttpError("This requisition has no lines", 422);
  const openRfq = await tx.rfq.findFirst({
    where: { requisitionId: req.id, status: { in: [...OPEN_RFQ_STATUSES] } },
    orderBy: { id: "asc" },
    select: { number: true, status: true },
  });
  if (openRfq) {
    throw new HttpError(
      openRfq.status === "AWARDED"
        ? `Requisition ${req.number} has an open RFQ ${openRfq.number} (awarded) — close or cancel it first`
        : `Requisition ${req.number} has an open RFQ ${openRfq.number} — award or cancel it first`,
      409,
    );
  }

  const overrides = new Map<number, { vendorId: number | null; rate: number | null; qty: number | null }>();
  for (const o of input.lines ?? []) {
    if (!o.lineId) continue;
    if (!req.lines.some((l) => l.id === o.lineId)) throw new HttpError("A line in the request does not belong to this requisition", 422);
    if (overrides.has(o.lineId)) throw new HttpError("A requisition line is listed twice", 422);
    overrides.set(o.lineId, { vendorId: o.vendorId, rate: o.rate, qty: o.qty });
  }

  const terms = await vendorTermsFor(req.lines.map((l) => l.itemId), tx);
  const prefIds = [...new Set(req.lines.map((l) => l.item.preferredVendorId).filter((x): x is number => Boolean(x)))];
  const prefOk = new Set(
    prefIds.length
      ? (await tx.party.findMany({ where: { id: { in: prefIds }, isActive: true, type: { not: "CUSTOMER" } }, select: { id: true } })).map((p) => p.id)
      : [],
  );

  const chosen: { line: (typeof req.lines)[number]; vendorId: number; qty: number; rate: number }[] = [];
  for (const l of req.lines) {
    const o = overrides.get(l.id);
    const lineQty = r3(Number(l.qty));
    const left = r3(Math.max(0, lineQty - Number(l.orderedQty)));
    const qty = o?.qty === null || o?.qty === undefined ? left : r3(o.qty);
    if (!Number.isFinite(qty) || qty < 0) throw new HttpError(`Quantity for ${l.item.code} must be zero or more`, 422);
    if (qty > left + EPS) {
      throw new HttpError(`${l.item.code}: ${qty} is more than what is left to order on ${req.number} (${left} of ${lineQty})`, 422);
    }
    if (qty <= EPS) continue;
    const preferred = preferredTerms(terms, l.itemId)?.partyId ?? null;
    const master = l.item.preferredVendorId && prefOk.has(l.item.preferredVendorId) ? l.item.preferredVendorId : null;
    const vendorId = o?.vendorId ?? l.vendorId ?? preferred ?? master;
    if (!vendorId) throw new HttpError(`Choose a vendor for ${l.item.code}`, 422);
    const listed = vendorId > 0 ? termsOf(terms, l.itemId, vendorId)?.lastRate ?? null : null;
    const rate = o?.rate ?? listed ?? (l.estRate !== null ? Number(l.estRate) : Number(l.item.purchaseRate ?? 0));
    if (!Number.isFinite(rate) || rate < 0) throw new HttpError(`Rate for ${l.item.code} must be zero or more`, 422);
    chosen.push({ line: l, vendorId, qty, rate: r2(rate) });
  }
  if (!chosen.length) throw new HttpError(`Nothing is left to order on ${req.number}`, 422);

  const vendorIds = [...new Set(chosen.map((c) => c.vendorId))];
  const vendors = await tx.party.findMany({ where: { id: { in: vendorIds.filter((v) => v > 0) } }, select: { id: true, name: true, type: true, isActive: true } });
  for (const vid of vendorIds) {
    const v = vendors.find((x) => x.id === vid);
    if (!v || !v.isActive || v.type === "CUSTOMER") {
      const codes = chosen.filter((c) => c.vendorId === vid).map((c) => c.line.item.code).join(", ");
      throw new HttpError(`Every vendor must be an active supplier — ${v ? v.name : "the chosen vendor"} (${codes}) is not: choose another vendor`, 422);
    }
  }

  const expectedDate = dayValue(input.expectedDate, "expected delivery date") ?? req.requiredBy ?? null;
  const notes = `Against requisition ${req.number}${req.purpose ? ` — ${req.purpose.slice(0, 200)}` : ""}`;
  const orders: ConvertedRequisition["purchaseOrders"] = [];
  const warnings: string[] = [];
  for (const vid of vendorIds) {
    const group = chosen.filter((c) => c.vendorId === vid);
    const po = await createPurchaseOrderTx(tx, {
      partyId: vid,
      date: businessDay(),
      expectedDate,
      notes,
      projectId: req.projectId ?? null,
      receiptTolerancePct: 0,
      lines: group.map((c) => ({ itemId: c.line.itemId, description: c.line.item.name, qty: c.qty, rate: c.rate, requisitionLineId: c.line.id })),
    }, user);
    orders.push({ id: po.id, number: po.number, vendor: vendors.find((v) => v.id === vid)?.name ?? "" });
    warnings.push(...po.warnings);
  }
  for (const c of chosen) {
    if (c.line.vendorId !== c.vendorId) {
      await tx.purchaseRequisitionLine.update({ where: { id: c.line.id }, data: { vendorId: c.vendorId } });
    }
  }
  const after = await tx.purchaseRequisitionLine.findMany({ where: { requisitionId: id }, select: { qty: true, orderedQty: true } });
  const fullyOrdered = after.every((l) => Number(l.orderedQty) >= Number(l.qty) - EPS);
  const header = req.purchaseOrderId ?? orders[0]?.id ?? null;
  const claim = await tx.purchaseRequisition.updateMany({
    where: { id, status: "APPROVED" },
    data: fullyOrdered ? { status: "ORDERED", purchaseOrderId: header } : { purchaseOrderId: header },
  });
  if (claim.count !== 1) throw new HttpError("The requisition changed — refresh and try again", 409);
  if (req.requestedById && req.requestedById !== user.id) {
    await notifyUsers([req.requestedById], {
      type: "INFO",
      title: fullyOrdered ? `Requisition ${req.number} ordered` : `Requisition ${req.number} partly ordered`,
      body: orders.map((o) => `${o.number} (${o.vendor})`).join(", "),
      link: `/requisitions/${id}`,
    }, tx);
  }
  await audit(user.email, "CONVERT", "PurchaseRequisition", id, tx, {
    userId: user.id,
    details: {
      purchaseOrders: orders.map((o) => o.number),
      fullyOrdered,
      lines: chosen.map((c) => ({ item: c.line.item.code, qty: c.qty, rate: c.rate })),
    },
  });
  return { purchaseOrders: orders, fullyOrdered, warnings };
}

/** POST /requisitions/:id/convert (purchase-orders write). */
export async function convertRequisition(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "purchase-orders", "write")) return bad(`Your role (${user.role}) cannot create purchase orders`, 403);
  parse(convertSchema, body);
  const result = await prisma.$transaction((tx) => convertRequisitionTx(tx, id, body, user));
  return ok({ id, ...result });
}

/**
 * Cancel a requisition (reason kept in cancelReason, and as "Cancelled: …" in rejectReason for the
 * round-2 screens). An approved requisition that is already partly on order is closed instead: it
 * moves to ORDERED with what is on order, and the rest is dropped (audit CLOSE).
 */
async function cancelRequisition(id: number, reason: string, user: SessionUser): Promise<Response> {
  const closed = await prisma.$transaction(async (tx) => {
    const req = await tx.purchaseRequisition.findUnique({
      where: { id },
      select: { status: true, number: true, requestedById: true, departmentId: true, purpose: true, lines: { select: { orderedQty: true } } },
    });
    if (!req) throw new HttpError("Requisition not found", 404);
    if (!canManageRequisition(user, req)) throw new HttpError("You can cancel only your own (or your department's) requisitions", 403);
    if (!REQ_CANCELLABLE_STATUSES.includes(req.status)) throw new HttpError(`A ${req.status.toLowerCase()} requisition cannot be cancelled`, 409);
    if (req.status === "APPROVED" && user.role !== "ADMIN" && user.role !== "MANAGER" && user.role !== "STAFF") {
      throw new HttpError("An approved requisition can be cancelled by purchasing or a manager", 403);
    }
    const partlyOrdered = req.status === "APPROVED" && req.lines.some((l) => Number(l.orderedQty) > EPS);
    const claim = await tx.purchaseRequisition.updateMany({
      where: { id, status: req.status },
      data: {
        status: partlyOrdered ? "ORDERED" : "CANCELLED",
        cancelReason: reason || null,
        ...(reason && !partlyOrdered ? { rejectReason: `Cancelled: ${reason}` } : {}),
      },
    });
    if (claim.count !== 1) throw new HttpError("The requisition changed — refresh and try again", 409);
    if (req.requestedById && req.requestedById !== user.id) {
      const verb = partlyOrdered ? "closed (the rest is not needed)" : "cancelled";
      await notifyUsers([req.requestedById], {
        type: "INFO",
        title: `Requisition ${req.number} ${verb}`,
        body: reason ? `${user.name}: ${reason}` : `${partlyOrdered ? "Closed" : "Cancelled"} by ${user.name}`,
        link: `/requisitions/${id}`,
      }, tx);
    }
    await audit(user.email, partlyOrdered ? "CLOSE" : "CANCEL", "PurchaseRequisition", id, tx, {
      userId: user.id,
      details: { from: req.status, ...(reason ? { reason } : {}) },
    });
    return partlyOrdered;
  });
  return ok({ id, ...(closed ? { closed: true } : {}) });
}

/* ───────── API entry points ───────── */

export async function requisitionAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  switch (action) {
    case "submit":
      await prisma.$transaction((tx) => submitTx(tx, id, user));
      return ok({ id });
    case "approve":
      return review(id, true, "", user);
    case "reject":
      return review(id, false, parse(reasonSchema, body).reason, user);
    case "convert":
      return convertRequisition(id, body, user);
    case "cancel":
      return cancelRequisition(id, parse(reasonSchema, body).reason, user);
    default:
      return bad(`Unknown requisition action: ${action}`, 404);
  }
}

export async function listRequisitions(user: SessionUser): Promise<Response> {
  const rows = await prisma.purchaseRequisition.findMany({
    where: requisitionScope(user),
    orderBy: { id: "desc" },
    take: 500,
    include: {
      department: { select: { id: true, name: true } },
      requestedBy: { select: { id: true, name: true } },
      lines: { select: { qty: true, estRate: true, orderedQty: true } },
    },
  });
  return ok(rows.map((r) => ({
    id: r.id, number: r.number, date: r.date, requiredBy: r.requiredBy, status: r.status, priority: r.priority,
    department: r.department, requestedBy: r.requestedBy, purpose: r.purpose, lines: r.lines.length,
    estimatedTotal: r2(r.lines.reduce((s, l) => s + Number(l.qty) * Number(l.estRate ?? 0), 0)),
    partlyOrdered: r.status === "APPROVED" && r.lines.some((l) => Number(l.orderedQty) > EPS),
  })));
}

export async function getRequisition(id: number, user: SessionUser): Promise<Response> {
  const req = await prisma.purchaseRequisition.findFirst({
    where: { AND: [{ id }, requisitionScope(user)] },
    include: {
      department: { select: { id: true, name: true } },
      requestedBy: { select: { id: true, name: true } },
      approvedBy: { select: { id: true, name: true } },
      purchaseOrder: { select: { id: true, number: true, status: true } },
      lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true } }, vendor: { select: { id: true, name: true } } } },
    },
  });
  if (!req) return bad("Requisition not found", 404);
  return ok(req);
}
