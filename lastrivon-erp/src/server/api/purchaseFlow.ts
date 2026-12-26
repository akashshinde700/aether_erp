/**
 * Round 3 · B1 purchaseControls: the purchase-order rules shared by createDoc("purchase-orders"),
 * requisition convert (requisitions.ts), the PO approval actions (actions.ts hooks) and the routes
 * served by ext/purchaseFlow.ts (cancel, short-close, pending receipts).
 *
 * Rules
 * - Supplier: a missing or CUSTOMER party keeps the round-1 400 "Select a supplier…"; an inactive
 *   supplier is 422 (always on).
 * - `createdById`, `receiptTolerancePct` (0-25 %, used by the GRN caps of module inwardQc) and an
 *   optional `projectId` (assertProjectExecutable) are stored on the PO.
 * - Indent link: a line may carry `requisitionLineId`. The line must belong to an APPROVED or ORDERED
 *   requisition, be for the same item and fit what is left (orderedQty + qty <= qty); the quantity is
 *   claimed with an optimistic `updateMany where {id, orderedQty: current}`. With the company flag
 *   `requireIndentForPo` every line needs one (422). createPurchaseOrderTx only claims line
 *   quantities: the requisition status (APPROVED → ORDERED) is moved by the flow that orders it —
 *   convert, the RFQ award, or, for a PO raised directly through createDoc, settleOrderedRequisitionsTx
 *   in the same transaction (header link, ORDERED once every line is on order, CONVERT audit, the
 *   requester told; skipped while an open RFQ still sources the requisition — its award orders it).
 * - A line without a description takes the item's name.
 * - Approval: `APPROVE_PO` grant with the value limit (DB-fresh, lib/grants); under `poMakerChecker`
 *   the creator cannot approve their own PO unless ADMIN. Approval records the ordered rate on the
 *   vendor price list (ItemVendor.lastRate; isPreferred is never written here).
 * - Reject: a reason is required (REJECT_REASON_REQUIRED, flipped by module C5) and stored. A
 *   rejected PO is final, so it releases its indent claims like a cancel.
 * - Cancel (DRAFT / PENDING_APPROVAL / APPROVED, nothing received) and short-close (receipts exist, no
 *   GRN pending) release the ordered quantity on the linked indent lines and re-open a requisition
 *   that is no longer fully ordered (ORDERED → APPROVED); a requisition header pointing at the PO is
 *   moved to another live PO of the requisition, or cleared.
 * - Every flag defaults to false: with them off, the round-1/2 PO behaviour is unchanged apart from
 *   the always-on active-supplier check.
 *
 * Round 6 (lib/purchaseOrder.ts holds the arithmetic)
 * - Line discount % (0–100) and a header discount spread over the lines before GST; freight and P&F
 *   with their own GST rates (0/5/12/18/28, default 18). The GST split is stored: CGST + SGST when the
 *   supplier's state equals the delivery state (ship-to state, else the company's), else IGST.
 *   PurchaseOrderLine.amount is the line's taxable value; its net rate (amount ÷ qty) is the GRN
 *   default rate and the three-way-match PO rate.
 * - Line delivery date (default: the PO's expected date) drives the pending-receipts overdue check.
 * - Terms (default Company.purchaseOrderTerms) and a ship-to (name, address, state code).
 * - PUT /purchase-orders/:id edits a DRAFT or REJECTED PO (a rejected one goes back to DRAFT).
 * - POST /purchase-orders/:id/amend {reason, …} amends an APPROVED / PARTIALLY_RECEIVED PO:
 *   amendmentNo + 1; a line cannot go below its received + short-closed quantity; a line with receipts
 *   keeps its item, rate and discount and cannot be removed; when the total rises, or the approver's
 *   APPROVE_PO limit no longer covers it, the PO goes back to PENDING_APPROVAL (the amender then
 *   counts as the maker); the audit row carries the before / after values.
 */
import type { Prisma, PurchaseStatus } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, num, ok, optionalDate, optionalStr, posInt } from "@/lib/api";
import { allocateDocNumber } from "@/lib/numbering";
import { notifyUsers } from "@/lib/notify";
import { getControls } from "@/lib/controls";
import { assertGrant, checkGrant, grantHolders } from "@/lib/grants";
import { assertProjectExecutable } from "@/lib/projectGate";
import { businessDay, fmtMoney, todayISO } from "@/lib/format";
import {
  DEFAULT_CHARGE_GST_RATE, PO_GST_RATES, computePoTotals, isStandardPoGstRate, poIntraState, poLineNetRate, poReceiptStatus,
  type PoTotals,
} from "@/lib/purchaseOrder";
import { distributeAcrossLines, itemGstMap, linesOf, r2, r3, resolveGstRate } from "./helpers";

type Tx = Prisma.TransactionClient;

/**
 * A PO reject needs a reason of at least 3 characters (422 without one). Module C5 flipped it once every
 * Reject button asks for a reason: purchase-orders/[id] (ReasonDialog), /approvals and the purchase
 * dashboard panel (required prompt).
 */
export const REJECT_REASON_REQUIRED = true;
/** Upper bound of PurchaseOrder.receiptTolerancePct (percent over the ordered quantity a GRN may bring). */
export const MAX_RECEIPT_TOLERANCE_PCT = 25;
/** A PO in these statuses can be cancelled (when nothing was received against it). */
export const PO_CANCELLABLE_STATUSES: readonly PurchaseStatus[] = ["DRAFT", "PENDING_APPROVAL", "APPROVED"];
/** A PO in these statuses can be short-closed (when something was received and nothing is pending). */
export const PO_SHORT_CLOSABLE_STATUSES: readonly PurchaseStatus[] = ["APPROVED", "PARTIALLY_RECEIVED"];
/** POs that still expect goods (the pending-receipts register). */
export const PO_OPEN_RECEIPT_STATUSES: readonly PurchaseStatus[] = ["APPROVED", "PARTIALLY_RECEIVED"];
/** POs that never ordered anything (they do not count as "on order" for a requisition). */
const PO_DEAD_STATUSES: PurchaseStatus[] = ["CANCELLED", "REJECTED"];
/** RFQ statuses that still source a requisition: their award orders it (rfqs.ts), not a direct PO. */
const OPEN_RFQ_STATUSES = ["DRAFT", "SENT", "QUOTED", "AWARDED"] as const;

const EPS = 0.0005;

const STATUS_WORD: Record<string, string> = {
  DRAFT: "draft",
  PENDING_APPROVAL: "pending-approval",
  APPROVED: "approved",
  REJECTED: "rejected",
  PARTIALLY_RECEIVED: "partially received",
  RECEIVED: "fully received",
  CANCELLED: "cancelled",
  SHORT_CLOSED: "short-closed",
  ORDERED: "ordered",
};
const word = (s: string) => STATUS_WORD[s] ?? s.toLowerCase().replace(/_/g, " ");

/* ───────── input parsing ───────── */

const reasonText = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
  .refine((v) => v.length <= max, `must be at most ${max} characters`);

const requiredReasonSchema = z.object({
  reason: reasonText(500).refine((v) => v.length >= 3, "Give a reason (at least 3 characters)"),
});
const optionalReasonSchema = z.object({ reason: reasonText(500) });

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body ?? {});
  if (!res.success) {
    const first = res.error.issues[0];
    throw new HttpError(first?.message ?? "Invalid request", 422);
  }
  return res.data;
}

/* ───────── vendor price list (ItemVendor) defaults ───────── */

export type VendorTerms = {
  itemId: number;
  partyId: number;
  /** A valid last rate (active row, not expired, > 0), else null. */
  lastRate: number | null;
  lastRefNo: string | null;
  lastSource: string | null;
  moq: number | null;
  leadTimeDays: number | null;
  isPreferred: boolean;
};

const ivKey = (itemId: number, partyId: number) => `${itemId}:${partyId}`;

/**
 * Active vendor price-list rows for the items (and, when given, only those suppliers), keyed
 * "itemId:partyId". A row whose `validUntil` is before today keeps its MOQ / lead time but offers no
 * rate. Rows of inactive or customer-only parties are ignored.
 */
export async function vendorTermsFor(
  itemIds: number[],
  db: DbClient = prisma,
  opts: { partyIds?: number[]; today?: string } = {},
): Promise<Map<string, VendorTerms>> {
  const ids = [...new Set(itemIds.filter((x) => Number.isSafeInteger(x) && x > 0))];
  const out = new Map<string, VendorTerms>();
  if (!ids.length) return out;
  const today = opts.today ?? todayISO();
  const rows = await db.itemVendor.findMany({
    where: {
      itemId: { in: ids },
      isActive: true,
      ...(opts.partyIds?.length ? { partyId: { in: [...new Set(opts.partyIds)] } } : {}),
      party: { isActive: true, type: { not: "CUSTOMER" } },
    },
    orderBy: { id: "asc" },
    select: {
      itemId: true, partyId: true, lastRate: true, lastRefNo: true, lastSource: true, moq: true, leadTimeDays: true,
      isPreferred: true, validUntil: true,
    },
  });
  for (const r of rows) {
    const expired = r.validUntil ? r.validUntil.toISOString().slice(0, 10) < today : false;
    const rate = r.lastRate === null ? null : Number(r.lastRate);
    const moq = r.moq === null ? null : Number(r.moq);
    out.set(ivKey(r.itemId, r.partyId), {
      itemId: r.itemId,
      partyId: r.partyId,
      lastRate: !expired && rate !== null && Number.isFinite(rate) && rate > 0 ? r2(rate) : null,
      lastRefNo: r.lastRefNo,
      lastSource: r.lastSource,
      moq: moq !== null && Number.isFinite(moq) && moq > 0 ? r3(moq) : null,
      leadTimeDays: r.leadTimeDays,
      isPreferred: r.isPreferred,
    });
  }
  return out;
}

/** The vendor-price row of (item, supplier) from a vendorTermsFor() map, if any. */
export function termsOf(terms: Map<string, VendorTerms>, itemId: number, partyId: number): VendorTerms | null {
  return terms.get(ivKey(itemId, partyId)) ?? null;
}

/** The preferred vendor-price row of an item (the first isPreferred row), if any. */
export function preferredTerms(terms: Map<string, VendorTerms>, itemId: number): VendorTerms | null {
  for (const t of terms.values()) if (t.itemId === itemId && t.isPreferred) return t;
  return null;
}

/** A non-blocking note when a quantity is below the supplier's minimum order quantity. */
export function moqWarning(code: string, qty: number, terms: VendorTerms | null | undefined, supplier?: string): string | null {
  if (!terms?.moq || !(qty > 0) || qty >= terms.moq - EPS) return null;
  return `${code}: ${qty} is below ${supplier ? `${supplier}'s` : "the supplier's"} minimum order quantity of ${terms.moq}`;
}

/* ───────── requisition (indent) line claims ───────── */

export type RequisitionClaim = { requisitionLineId: number; qty: number; itemId?: number | null };
export type ClaimedRequisitionLine = {
  requisitionLineId: number;
  requisitionId: number;
  requisitionNumber: string;
  itemId: number;
  qty: number;
  orderedQty: number;
};

/**
 * Claim indent quantity for purchase-order lines (C8's RFQ award uses it too): each requisition line
 * must belong to an APPROVED or ORDERED requisition, match `itemId` when given and keep
 * orderedQty + qty <= qty. Claims on the same line are summed. Optimistic: `updateMany where
 * {id, orderedQty: current}`, 409 when the line changed meanwhile. Does not change the requisition
 * status and writes no audit row (the calling flow does).
 */
/**
 * `rfqId` is the RFQ whose award raises this PO (internal callers only, never a request field): its
 * own requisition lines may be claimed. Any other claim on a requisition an open RFQ sources is refused,
 * so a direct PO cannot take the lines the award will order (the indent would stay APPROVED, unlinked).
 */
export async function claimRequisitionLines(tx: Tx, claims: RequisitionClaim[], opts: { rfqId?: number | null } = {}): Promise<ClaimedRequisitionLine[]> {
  const wanted = new Map<number, { qty: number; itemId: number | null }>();
  for (const c of claims) {
    const id = posInt(c.requisitionLineId);
    if (!id) throw new HttpError("Invalid requisition line", 422);
    const qty = r3(Number(c.qty));
    if (!Number.isFinite(qty) || qty <= 0) throw new HttpError("The quantity ordered against a requisition line must be more than zero", 422);
    const cur = wanted.get(id);
    const itemId = c.itemId ?? null;
    if (cur && cur.itemId !== null && itemId !== null && cur.itemId !== itemId) {
      throw new HttpError("Two lines claim the same requisition line for different items", 422);
    }
    wanted.set(id, { qty: r3((cur?.qty ?? 0) + qty), itemId: cur?.itemId ?? itemId });
  }
  if (!wanted.size) return [];
  const rows = await tx.purchaseRequisitionLine.findMany({
    where: { id: { in: [...wanted.keys()] } },
    select: {
      id: true, itemId: true, qty: true, orderedQty: true,
      item: { select: { code: true } },
      requisition: { select: { id: true, number: true, status: true } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const reqIds = [...new Set(rows.map((r) => r.requisition.id))];
  const openRfq = reqIds.length ? await tx.rfq.findFirst({
    where: { requisitionId: { in: reqIds }, status: { in: [...OPEN_RFQ_STATUSES] }, ...(opts.rfqId ? { id: { not: opts.rfqId } } : {}) },
    orderBy: { id: "asc" },
    select: { number: true, requisitionId: true },
  }) : null;
  if (openRfq) {
    const reqNo = rows.find((r) => r.requisition.id === openRfq.requisitionId)?.requisition.number ?? "This requisition";
    throw new HttpError(`${reqNo} is out for quotation on ${openRfq.number}: award or cancel the RFQ before ordering its lines`, 409);
  }
  const out: ClaimedRequisitionLine[] = [];
  for (const [id, want] of wanted) {
    const row = byId.get(id);
    if (!row) throw new HttpError(`Requisition line #${id} not found`, 422);
    const req = row.requisition;
    if (req.status !== "APPROVED" && req.status !== "ORDERED") {
      throw new HttpError(`Requisition ${req.number} is ${word(req.status)} — only an approved requisition can be ordered`, 422);
    }
    if (want.itemId !== null && want.itemId !== row.itemId) {
      throw new HttpError(`The item differs from requisition ${req.number}'s line for ${row.item.code}`, 422);
    }
    const lineQty = r3(Number(row.qty));
    const already = r3(Number(row.orderedQty));
    const left = r3(Math.max(0, lineQty - already));
    if (want.qty > left + EPS) {
      throw new HttpError(
        `${row.item.code}: ordering ${want.qty} exceeds what is left on requisition ${req.number} (${left} of ${lineQty})`,
        422,
      );
    }
    const next = r3(already + want.qty);
    const res = await tx.purchaseRequisitionLine.updateMany({ where: { id, orderedQty: row.orderedQty }, data: { orderedQty: next } });
    if (res.count !== 1) throw new HttpError(`Requisition ${req.number} changed while ordering — refresh and try again`, 409);
    out.push({ requisitionLineId: id, requisitionId: req.id, requisitionNumber: req.number, itemId: row.itemId, qty: lineQty, orderedQty: next });
  }
  return out;
}

/** Add `delta` (negative = release) to a requisition line's orderedQty, never below zero. */
async function adjustOrderedQty(tx: Tx, lineId: number, delta: number): Promise<void> {
  const row = await tx.purchaseRequisitionLine.findUnique({ where: { id: lineId }, select: { orderedQty: true } });
  if (!row) return;
  const next = Math.max(0, r3(Number(row.orderedQty) + delta));
  const res = await tx.purchaseRequisitionLine.updateMany({ where: { id: lineId, orderedQty: row.orderedQty }, data: { orderedQty: next } });
  if (res.count !== 1) throw new HttpError("A requisition changed meanwhile — refresh and try again", 409);
}

/**
 * Ids of the purchase orders (not cancelled or rejected) that order material for a requisition:
 * lines linked to its requisition lines, POs raised by the round-1 convert or an RFQ award (notes
 * "Against requisition REQ-…"), RFQ supplier links and the requisition's header link.
 */
export async function liveRequisitionPoIds(
  db: DbClient,
  req: { id: number; number: string; purchaseOrderId: number | null },
  excludePoId?: number,
): Promise<number[]> {
  const rfqLinks = await db.rfqSupplier.findMany({
    where: { rfq: { requisitionId: req.id }, purchaseOrderId: { not: null } },
    select: { purchaseOrderId: true },
  });
  const rfqPoIds = rfqLinks.map((r) => r.purchaseOrderId).filter((x): x is number => x !== null);
  const rows = await db.purchaseOrder.findMany({
    where: {
      status: { notIn: PO_DEAD_STATUSES },
      ...(excludePoId ? { id: { not: excludePoId } } : {}),
      OR: [
        { lines: { some: { requisitionLine: { requisitionId: req.id } } } },
        { notes: `Against requisition ${req.number}` },
        { notes: { startsWith: `Against requisition ${req.number} — ` } },
        ...(rfqPoIds.length ? [{ id: { in: rfqPoIds } }] : []),
        ...(req.purchaseOrderId ? [{ id: req.purchaseOrderId }] : []),
      ],
    },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

export type ReopenedRequisition = { id: number; number: string };

/**
 * After a PO stopped ordering some quantity (reject / cancel / short-close): release `released`
 * (requisition line id → qty) and bring every requisition the PO touched back in line:
 * - its header link moves to another live PO of the requisition, or to null;
 * - an ORDERED requisition goes back to APPROVED when a released line is no longer fully ordered, or
 *   when no live PO orders anything for it any more (then nothing is on order: orderedQty → 0);
 * - an ORDERED requisition that was already not fully on order before this release (its rest was
 *   closed on purpose with "Close the rest" — cancelRequisition — or is ordered outside the line
 *   claims, e.g. by a round-2 RFQ award) stays ORDERED when only a released line falls short; it
 *   re-opens only when nothing at all is on order for it any more.
 */
async function releaseRequisitionsTx(
  tx: Tx,
  po: { id: number; number: string },
  released: Map<number, number>,
  user: SessionUser,
  why: string,
): Promise<ReopenedRequisition[]> {
  const viaLines = released.size
    ? await tx.purchaseRequisitionLine.findMany({ where: { id: { in: [...released.keys()] } }, select: { requisitionId: true } })
    : [];
  const viaHeader = await tx.purchaseRequisition.findMany({ where: { purchaseOrderId: po.id }, select: { id: true } });
  const lineReqIds = new Set(viaLines.map((l) => l.requisitionId));
  const reqIds = [...new Set([...lineReqIds, ...viaHeader.map((r) => r.id)])].sort((a, b) => a - b);
  // Read before releasing: which ORDERED requisitions were already short (closed rest / RFQ-ordered)?
  const closedRest = new Set<number>();
  if (lineReqIds.size) {
    const before = await tx.purchaseRequisition.findMany({
      where: { id: { in: [...lineReqIds] }, status: "ORDERED" },
      select: { id: true, lines: { select: { qty: true, orderedQty: true } } },
    });
    for (const r of before) if (r.lines.some((l) => Number(l.orderedQty) < Number(l.qty) - EPS)) closedRest.add(r.id);
  }
  for (const [lineId, qty] of released) if (qty > EPS) await adjustOrderedQty(tx, lineId, -qty);
  const reopened: ReopenedRequisition[] = [];
  for (const reqId of reqIds) {
    const req = await tx.purchaseRequisition.findUnique({
      where: { id: reqId },
      select: {
        id: true, number: true, status: true, purchaseOrderId: true, requestedById: true,
        lines: { select: { id: true, qty: true, orderedQty: true } },
      },
    });
    if (!req) continue;
    // The PO's own status is already CANCELLED (dead) or SHORT_CLOSED (still live: it ordered what it received).
    const live = await liveRequisitionPoIds(tx, req);
    const header = req.purchaseOrderId !== null && live.includes(req.purchaseOrderId) ? req.purchaseOrderId : live[0] ?? null;
    const nothingOnOrder = live.length === 0;
    if (nothingOnOrder) {
      for (const l of req.lines) {
        if (Number(l.orderedQty) > EPS) await tx.purchaseRequisitionLine.update({ where: { id: l.id }, data: { orderedQty: 0 } });
      }
    }
    const short = lineReqIds.has(req.id) && !closedRest.has(req.id) && req.lines.some((l) => Number(l.orderedQty) < Number(l.qty) - EPS);
    const reopen = req.status === "ORDERED" && (nothingOnOrder || short);
    const res = await tx.purchaseRequisition.updateMany({
      where: { id: req.id, status: req.status },
      data: { purchaseOrderId: header, ...(reopen ? { status: "APPROVED" as const } : {}) },
    });
    if (res.count !== 1) throw new HttpError(`Requisition ${req.number} changed meanwhile — refresh and try again`, 409);
    if (reopen) {
      reopened.push({ id: req.id, number: req.number });
      await audit(user.email, "REOPEN", "PurchaseRequisition", req.id, tx, {
        userId: user.id,
        details: { purchaseOrder: po.number, reason: why, nothingOnOrder },
      });
      if (req.requestedById && req.requestedById !== user.id) {
        await notifyUsers([req.requestedById], {
          type: "INFO",
          title: `Requisition ${req.number} is open for ordering again`,
          body: `${po.number}: ${why}`.slice(0, 500),
          link: `/requisitions/${req.id}`,
        }, tx);
      }
    }
  }
  return reopened;
}

/* ───────── create ───────── */

export type PoLineInput = {
  itemId: number;
  description: string;
  qty: number;
  rate: number;
  /** Explicit GST % (else the item master's). */
  gstRate?: unknown;
  requisitionLineId?: number | null;
  /** Round 6: line discount % (0–100). */
  discountPct?: number | null;
  /** Round 6: when this line is due (default: the PO's expected date). */
  deliveryDate?: Date | null;
};

/**
 * Round 6 header fields. On create an absent field takes its default (no discount / charges, 18 %
 * charge GST, the company's purchase-order terms, no ship-to); on edit / amend it keeps the PO's value.
 */
export type PoExtras = {
  discount?: number;
  freight?: number;
  freightGstRate?: number;
  pnf?: number;
  pnfGstRate?: number;
  terms?: string | null;
  shipToName?: string | null;
  shipToAddress?: string | null;
  shipToStateCode?: number | null;
};

export type PoInput = {
  partyId: number;
  date: Date;
  expectedDate: Date | null;
  notes: string | null;
  projectId?: number | null;
  receiptTolerancePct?: number | null;
  lines: PoLineInput[];
  /** The RFQ whose award raises this PO (set by the award only); see claimRequisitionLines. */
  rfqId?: number | null;
  /** A typed PO number (Admin/Manager, when Settings → Number series allows it); otherwise drawn from the series. */
  manualNumber?: string | null;
} & PoExtras;

/* ───────── round 6: parsing the discount / charges / terms / ship-to fields ───────── */

const MONEY_MAX = 1e10;
const TERMS_MAX = 4000;
const present = (v: unknown) => v !== undefined && v !== null && v !== "";

function moneyField(v: unknown, label: string): number | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(`${label} must be zero or more`, 422);
  if (n > MONEY_MAX) throw new HttpError(`${label} is too large`, 422);
  return r2(n);
}

function chargeGstField(v: unknown, label: string): number | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return DEFAULT_CHARGE_GST_RATE;
  const n = Number(v);
  if (!Number.isFinite(n) || !isStandardPoGstRate(n)) throw new HttpError(`${label} must be one of ${PO_GST_RATES.join(" / ")} %`, 422);
  return n;
}

function textField(v: unknown, max: number, label: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(`${label} must be at most ${max} characters`, 422);
  return s || null;
}

function stateCodeField(v: unknown): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 99) throw new HttpError("The ship-to state must be a GST state code (1–99)", 422);
  return n;
}

/** The round-6 header fields of a create / edit / amend body (absent keys stay undefined). */
export function readPoExtras(body: Record<string, unknown>): PoExtras {
  return {
    discount: moneyField(body.discount, "The discount"),
    freight: moneyField(body.freight, "Freight"),
    freightGstRate: chargeGstField(body.freightGstRate, "The freight GST rate"),
    pnf: moneyField(body.pnf, "Packing & forwarding"),
    pnfGstRate: chargeGstField(body.pnfGstRate, "The P&F GST rate"),
    terms: textField(body.terms, TERMS_MAX, "Terms"),
    shipToName: textField(body.shipToName, 200, "The ship-to name"),
    shipToAddress: textField(body.shipToAddress, 1000, "The ship-to address"),
    shipToStateCode: stateCodeField(body.shipToStateCode),
  };
}

/** A line discount % from a request body: blank → 0; outside 0–100 → 422. */
function lineDiscountOf(v: unknown, index: number): number {
  if (!present(v)) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(`Line ${index + 1}: the discount must be between 0 and 100%`, 422);
  return r2(n);
}

/** A line delivery date from a request body (blank → null; unreadable → 400 like other dates). */
function lineDeliveryOf(v: unknown): Date | null {
  return optionalDate(v);
}

const dayOf = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

type PricedLine = {
  itemId: number;
  description: string;
  qty: number;
  rate: number;
  discountPct: number;
  gstRate: number;
  deliveryDate: Date | null;
  requisitionLineId: number | null;
};

/**
 * Price the PO: the GST split follows the supplier's state against the delivery state (ship-to state,
 * else the company's). A header discount above the order value after line discounts is refused.
 */
async function pricePurchaseOrder(
  tx: Tx,
  supplierState: number | null,
  lines: PricedLine[],
  extras: Required<Pick<PoExtras, "discount" | "freight" | "freightGstRate" | "pnf" | "pnfGstRate">> & { shipToStateCode: number | null },
): Promise<{ totals: PoTotals; intraState: boolean }> {
  const company = await tx.company.findFirst({ orderBy: { id: "asc" }, select: { stateCode: true } });
  const intraState = poIntraState(supplierState, extras.shipToStateCode, company?.stateCode ?? 27);
  const totals = computePoTotals({
    lines: lines.map((l) => ({ qty: l.qty, rate: l.rate, discountPct: l.discountPct, gstRate: l.gstRate })),
    discount: extras.discount,
    freight: extras.freight,
    freightGstRate: extras.freightGstRate,
    pnf: extras.pnf,
    pnfGstRate: extras.pnfGstRate,
    intraState,
  });
  if (extras.discount > totals.discount + 0.005) {
    throw new HttpError(`The discount ${fmtMoney(extras.discount)} is more than the order value after line discounts (${fmtMoney(r2(totals.subtotal - totals.lineDiscount))})`, 422);
  }
  return { totals, intraState };
}

/** The PO header columns written from a priced PO. */
function totalsData(t: PoTotals) {
  return {
    subtotal: t.subtotal,
    discount: t.discount,
    freight: t.freight,
    freightGstRate: t.freightGstRate,
    pnf: t.pnf,
    pnfGstRate: t.pnfGstRate,
    cgst: t.cgst,
    sgst: t.sgst,
    igst: t.igst,
    gstTotal: t.gstTotal,
    total: t.total,
  };
}

/** Line checks shared by create, edit and amend. */
function assertLineValues(lines: { qty: number; rate: number; discountPct?: number | null; deliveryDate?: Date | null }[], poDate: Date): void {
  for (const [i, l] of lines.entries()) {
    if (!(l.qty > 0)) throw new HttpError(`Line ${i + 1}: quantity must be more than zero`, 422);
    if (!Number.isFinite(l.rate) || l.rate < 0) throw new HttpError(`Line ${i + 1}: rate cannot be negative`, 422);
    if (l.qty > 1e9 || l.rate > 1e10) throw new HttpError(`Line ${i + 1}: quantity or rate is too large`, 422);
    const d = Number(l.discountPct ?? 0);
    if (!Number.isFinite(d) || d < 0 || d > 100) throw new HttpError(`Line ${i + 1}: the discount must be between 0 and 100%`, 422);
    const due = dayOf(l.deliveryDate);
    if (due && due < (dayOf(poDate) as string)) throw new HttpError(`Line ${i + 1}: the delivery date cannot be before the PO date`, 422);
  }
}

export type CreatedPurchaseOrder = {
  id: number;
  number: string;
  /** The supplier's name. */
  partyName: string;
  total: number;
  /** Non-blocking notes (quantity below the supplier's MOQ). */
  warnings: string[];
  claimed: ClaimedRequisitionLine[];
};

/** Validate and create one DRAFT purchase order inside the caller's transaction (see the file header). */
export async function createPurchaseOrderTx(tx: Tx, input: PoInput, user: SessionUser): Promise<CreatedPurchaseOrder> {
  if (!input.lines.length) throw new HttpError("Add at least one valid line", 400);
  const party = await tx.party.findUnique({ where: { id: input.partyId }, select: { id: true, name: true, type: true, isActive: true, stateCode: true } });
  if (!party || party.type === "CUSTOMER") throw new HttpError("Select a supplier for purchase order", 400);
  if (!party.isActive) throw new HttpError(`Supplier ${party.name} is inactive — reactivate it or choose another supplier`, 422);

  const tolerance = input.receiptTolerancePct === null || input.receiptTolerancePct === undefined ? 0 : Number(input.receiptTolerancePct);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > MAX_RECEIPT_TOLERANCE_PCT) {
    throw new HttpError(`Receipt tolerance must be between 0 and ${MAX_RECEIPT_TOLERANCE_PCT}%`, 422);
  }
  const project = await assertProjectExecutable(input.projectId ?? null, tx, "order material for it");

  const itemIds = [...new Set(input.lines.map((l) => l.itemId))];
  const items = await tx.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, name: true } });
  if (items.length !== itemIds.length) throw new HttpError("One or more items on the order do not exist", 422);
  const codeOf = new Map(items.map((i) => [i.id, i.code]));
  const nameOf = new Map(items.map((i) => [i.id, i.name]));

  assertLineValues(input.lines, input.date);

  const controls = await getControls(tx);
  if (controls.requireIndentForPo && input.lines.some((l) => !l.requisitionLineId)) {
    throw new HttpError("Company policy: raise this PO from an approved indent", 422);
  }
  const claimed = await claimRequisitionLines(
    tx,
    input.lines.filter((l) => l.requisitionLineId).map((l) => ({ requisitionLineId: l.requisitionLineId as number, qty: l.qty, itemId: l.itemId })),
    { rfqId: input.rfqId ?? null },
  );

  const rates = await itemGstMap(itemIds, tx);
  const priced: PricedLine[] = input.lines.map((l) => ({
    itemId: l.itemId,
    // A blank description (e.g. a purchase-suggestions line) takes the item's name; a given one is kept.
    description: l.description.trim() ? l.description : nameOf.get(l.itemId) ?? "",
    qty: r3(l.qty),
    rate: r2(l.rate),
    discountPct: r2(Number(l.discountPct ?? 0)),
    gstRate: resolveGstRate(l.gstRate, l.itemId, rates),
    // Round 6: a line without its own date is due on the PO's expected date.
    deliveryDate: l.deliveryDate ?? input.expectedDate ?? null,
    requisitionLineId: l.requisitionLineId ?? null,
  }));
  const shipToStateCode = input.shipToStateCode ?? null;
  const { totals } = await pricePurchaseOrder(tx, party.stateCode, priced, {
    discount: input.discount ?? 0,
    freight: input.freight ?? 0,
    freightGstRate: input.freightGstRate ?? DEFAULT_CHARGE_GST_RATE,
    pnf: input.pnf ?? 0,
    pnfGstRate: input.pnfGstRate ?? DEFAULT_CHARGE_GST_RATE,
    shipToStateCode,
  });
  const ls = priced.map((l, i) => ({ ...l, amount: totals.lines[i].taxable }));
  const total = totals.total;
  // Terms default to the company's purchase-order terms (Settings); an explicit blank keeps none.
  const terms = input.terms !== undefined
    ? input.terms
    : (await tx.company.findFirst({ orderBy: { id: "asc" }, select: { purchaseOrderTerms: true } }))?.purchaseOrderTerms?.trim() || null;
  const number = await allocateDocNumber("PO", tx, {
    manual: input.manualNumber,
    role: user.role,
    exists: async (n) => !!(await tx.purchaseOrder.findUnique({ where: { number: n }, select: { id: true } })),
  });
  const created = await tx.purchaseOrder.create({
    data: {
      number,
      date: input.date,
      expectedDate: input.expectedDate,
      partyId: party.id,
      status: "DRAFT",
      ...totalsData(totals),
      notes: input.notes,
      terms,
      shipToName: input.shipToName ?? null,
      shipToAddress: input.shipToAddress ?? null,
      shipToStateCode,
      createdById: user.id,
      receiptTolerancePct: r2(tolerance),
      projectId: project?.id ?? null,
      lines: { create: ls },
    },
  });
  await audit(user.email, "CREATE", "PurchaseOrder", created.id, tx, {
    userId: user.id,
    details: {
      total,
      lines: ls.length,
      ...(totals.discount || totals.lineDiscount ? { discount: r2(totals.discount + totals.lineDiscount) } : {}),
      ...(totals.freight || totals.pnf ? { freight: totals.freight, pnf: totals.pnf } : {}),
      ...(project ? { project: project.code } : {}),
      ...(tolerance ? { receiptTolerancePct: r2(tolerance) } : {}),
      ...(claimed.length ? { requisitions: [...new Set(claimed.map((c) => c.requisitionNumber))] } : {}),
    },
  });

  const vendorTerms = await vendorTermsFor(itemIds, tx, { partyIds: [party.id] });
  const warnings: string[] = [];
  for (const l of ls) {
    const w = moqWarning(codeOf.get(l.itemId) ?? `#${l.itemId}`, l.qty, vendorTerms.get(ivKey(l.itemId, party.id)), party.name);
    if (w) warnings.push(w);
  }
  return { id: created.id, number, partyName: party.name, total, warnings, claimed };
}

/**
 * A PO raised directly (createDoc "purchase-orders") orders the requisitions whose lines it claimed,
 * as convert does: each APPROVED one gets the PO as its header link when it has none, becomes ORDERED
 * once every line is fully on order, is audited (CONVERT, via "purchase-orders") and its requester is
 * told. Skipped: a requisition an open RFQ still sources (the award raises its POs through createDoc
 * and orders the requisition itself, with the lines its award note closed) and one that is no longer
 * APPROVED (e.g. ORDERED after "Close the rest"). Convert and the award call createPurchaseOrderTx /
 * createDoc and claim the header afterwards themselves, so this runs only from createPurchaseOrder.
 */
async function settleOrderedRequisitionsTx(tx: Tx, po: CreatedPurchaseOrder, user: SessionUser): Promise<void> {
  const reqIds = [...new Set(po.claimed.map((c) => c.requisitionId))].sort((a, b) => a - b);
  for (const reqId of reqIds) {
    const req = await tx.purchaseRequisition.findUnique({
      where: { id: reqId },
      select: { id: true, number: true, status: true, purchaseOrderId: true, requestedById: true, lines: { select: { qty: true, orderedQty: true } } },
    });
    if (!req || req.status !== "APPROVED") continue;
    const sourcedByRfq = await tx.rfq.count({ where: { requisitionId: req.id, status: { in: [...OPEN_RFQ_STATUSES] } } });
    if (sourcedByRfq) continue;
    const fullyOrdered = req.lines.every((l) => Number(l.orderedQty) >= Number(l.qty) - EPS);
    const res = await tx.purchaseRequisition.updateMany({
      where: { id: req.id, status: "APPROVED" },
      data: { purchaseOrderId: req.purchaseOrderId ?? po.id, ...(fullyOrdered ? { status: "ORDERED" as const } : {}) },
    });
    if (res.count !== 1) throw new HttpError(`Requisition ${req.number} changed meanwhile — refresh and try again`, 409);
    await audit(user.email, "CONVERT", "PurchaseRequisition", req.id, tx, {
      userId: user.id,
      details: { purchaseOrders: [po.number], fullyOrdered, via: "purchase-orders" },
    });
    if (req.requestedById && req.requestedById !== user.id) {
      await notifyUsers([req.requestedById], {
        type: "INFO",
        title: fullyOrdered ? `Requisition ${req.number} ordered` : `Requisition ${req.number} partly ordered`,
        body: `${po.number} (${po.partyName}) raised by ${user.name}`,
        link: `/requisitions/${req.id}`,
      }, tx);
    }
  }
}

/**
 * The lines of a create / edit / amend body. Round-1 behaviour kept: lines without an item, a positive
 * quantity or a non-negative rate are dropped. `id` (edit / amend) names an existing PO line.
 */
function readPoBodyLines(body: Record<string, unknown>) {
  return linesOf(body)
    .map((l, i) => ({
      id: posInt(l.id),
      itemId: posInt(l.itemId),
      description: optionalStr(l.description) ?? "",
      qty: r3(num(l.qty)),
      rate: r2(num(l.rate)),
      gstRate: l.gstRate,
      requisitionLineId: posInt(l.requisitionLineId),
      rawRequisitionLineId: l.requisitionLineId,
      discountPct: lineDiscountOf(l.discountPct, i),
      deliveryDate: lineDeliveryOf(l.deliveryDate),
    }))
    .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0 && l.rate >= 0);
}

/** createDoc("purchase-orders"): the round-1 body ({partyId, date, expectedDate, notes, lines}) plus round-3 and round-6 fields. */
export async function createPurchaseOrder(body: Record<string, unknown>, user: SessionUser, opts: { rfqId?: number | null } = {}): Promise<Response> {
  const partyId = posInt(body.partyId);
  if (!partyId) return bad("Select a supplier");
  const date = dateOf(body.date);
  const lines = readPoBodyLines(body);
  if (!lines.length) return bad("Add at least one valid line");
  const badLink = lines.find((l) => l.rawRequisitionLineId !== undefined && l.rawRequisitionLineId !== null && l.rawRequisitionLineId !== "" && !l.requisitionLineId);
  if (badLink) return bad("Invalid requisition line", 422);
  const rawTolerance = body.receiptTolerancePct;
  const receiptTolerancePct = rawTolerance === undefined || rawTolerance === null || rawTolerance === "" ? 0 : Number(rawTolerance);
  if (!Number.isFinite(receiptTolerancePct)) return bad("Receipt tolerance must be a number", 422);
  const rawProject = body.projectId;
  const projectId = rawProject === undefined || rawProject === null || rawProject === "" ? null : posInt(rawProject);
  if (rawProject !== undefined && rawProject !== null && rawProject !== "" && !projectId) return bad("Invalid project", 422);
  const extras = readPoExtras(body);

  const created = await prisma.$transaction(async (tx) => {
    const po = await createPurchaseOrderTx(tx, {
      partyId,
      date,
      expectedDate: optionalDate(body.expectedDate),
      notes: optionalStr(body.notes),
      projectId,
      receiptTolerancePct,
      lines: lines.map((l) => ({
        itemId: l.itemId, description: l.description, qty: l.qty, rate: l.rate, gstRate: l.gstRate, requisitionLineId: l.requisitionLineId,
        discountPct: l.discountPct, deliveryDate: l.deliveryDate,
      })),
      rfqId: opts.rfqId ?? null,
      manualNumber: typeof body.number === "string" ? body.number : null,
      ...extras,
    }, user);
    await settleOrderedRequisitionsTx(tx, po, user);
    return po;
  });
  return ok({ id: created.id, number: created.number, ...(created.warnings.length ? { warnings: created.warnings } : {}) });
}

/* ───────── submit / approve / reject (actions.ts hooks) ───────── */

/** DRAFT → PENDING_APPROVAL; the APPROVE_PO holders whose limit covers the total are notified. */
export async function submitPurchaseOrder(id: number, user: SessionUser): Promise<Response> {
  const po = await prisma.$transaction(async (tx) => {
    const claim = await tx.purchaseOrder.updateMany({ where: { id, status: "DRAFT" }, data: { status: "PENDING_APPROVAL" } });
    if (claim.count !== 1) {
      const exists = await tx.purchaseOrder.findUnique({ where: { id }, select: { status: true } });
      if (!exists) throw new HttpError("Purchase order not found", 404);
      throw new HttpError(`Cannot submit a ${exists.status} purchase order`, 409);
    }
    const row = await tx.purchaseOrder.findUniqueOrThrow({ where: { id }, select: { number: true, total: true, party: { select: { name: true } } } });
    await audit(user.email, "SUBMIT", "PurchaseOrder", id, tx, { userId: user.id, details: { total: Number(row.total) } });
    return row;
  });
  const total = Number(po.total);
  let holders = await grantHolders("APPROVE_PO", prisma, { amount: total });
  if (!holders.length) holders = await grantHolders("APPROVE_PO", prisma);
  await notifyUsers(holders.filter((u) => u !== user.id), {
    type: "APPROVAL",
    title: `Purchase order ${po.number} awaits approval`,
    body: `${po.party.name} · ${fmtMoney(total)} · submitted by ${user.name}`,
    link: `/purchase-orders/${id}`,
  });
  return ok({ id });
}

/**
 * Record the approved rates on the vendor price list: one ItemVendor row per (item, supplier) with
 * lastRate / lastSource "PO" / lastRefNo / lastQuotedAt = PO date. A rate from a newer document is
 * kept; isPreferred is never written here (round-2 rfqs keeps it in step with Item.preferredVendorId).
 */
async function recordApprovedRatesTx(
  tx: Tx,
  po: { number: string; date: Date; partyId: number; lines: { itemId: number; rate: unknown; qty: unknown; discountPct?: unknown }[] },
): Promise<void> {
  const latest = new Map<number, number>();
  for (const l of po.lines) {
    // Round 6: the price after the line discount (a header discount is a one-order concession).
    const d = Number(l.discountPct ?? 0);
    const rate = r2(Number(l.rate) * (d > 0 ? 1 - Math.min(100, d) / 100 : 1));
    if (Number(l.qty) > 0 && rate > 0) latest.set(l.itemId, rate);
  }
  for (const [itemId, rate] of latest) {
    const existing = await tx.itemVendor.findUnique({ where: { itemId_partyId: { itemId, partyId: po.partyId } }, select: { id: true, lastQuotedAt: true } });
    if (!existing) {
      await tx.itemVendor.create({
        data: { itemId, partyId: po.partyId, lastRate: rate, lastQuotedAt: po.date, lastSource: "PO", lastRefNo: po.number },
      });
      continue;
    }
    if (existing.lastQuotedAt && existing.lastQuotedAt.getTime() > po.date.getTime()) continue;
    await tx.itemVendor.update({
      where: { id: existing.id },
      data: { lastRate: rate, lastQuotedAt: po.date, lastSource: "PO", lastRefNo: po.number, validUntil: null },
    });
  }
}

/**
 * The user who made the PO's latest amendment (round 6), when it was amended: under maker-checker
 * the amender is the maker of the re-approval.
 */
export async function lastAmenderId(poId: number, db: DbClient = prisma): Promise<number | null> {
  const row = await db.auditLog.findFirst({
    where: { entity: "PurchaseOrder", entityId: poId, action: "AMEND" },
    orderBy: { id: "desc" },
    select: { userId: true },
  });
  return row?.userId ?? null;
}

/**
 * PENDING_APPROVAL → APPROVED: APPROVE_PO within the limit, maker-checker under poMakerChecker. An
 * amended PO that already has receipts goes back to PARTIALLY_RECEIVED / RECEIVED (round 6).
 */
export async function approvePurchaseOrder(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const po = await tx.purchaseOrder.findUnique({
      where: { id },
      select: {
        id: true, number: true, status: true, total: true, createdById: true, partyId: true, date: true, amendmentNo: true,
        lines: { select: { itemId: true, rate: true, qty: true, qtyReceived: true, discountPct: true } },
      },
    });
    if (!po) throw new HttpError("Purchase order not found", 404);
    await assertGrant(user, "APPROVE_PO", tx);
    if (po.status !== "PENDING_APPROVAL") throw new HttpError(`Cannot approve a ${po.status} purchase order`, 409);
    const total = Number(po.total);
    await assertGrant(user, "APPROVE_PO", tx, { amount: total });
    const controls = await getControls(tx);
    if (controls.poMakerChecker && po.createdById === user.id && user.role !== "ADMIN") {
      throw new HttpError(`You raised ${po.number} — another approver must approve it (maker-checker)`, 403);
    }
    if (controls.poMakerChecker && po.amendmentNo > 0 && user.role !== "ADMIN" && (await lastAmenderId(po.id, tx)) === user.id) {
      throw new HttpError(`You amended ${po.number} — another approver must approve it (maker-checker)`, 403);
    }
    const claim = await tx.purchaseOrder.updateMany({
      where: { id, status: "PENDING_APPROVAL" },
      data: { status: poReceiptStatus(po.lines), approvedById: user.id, approvedAt: new Date(), rejectReason: null },
    });
    if (claim.count !== 1) throw new HttpError("The purchase order changed — refresh and try again", 409);
    await recordApprovedRatesTx(tx, po);
    await audit(user.email, "APPROVE", "PurchaseOrder", id, tx, { userId: user.id, details: { total } });
    if (po.createdById && po.createdById !== user.id) {
      await notifyUsers([po.createdById], {
        type: "INFO", title: `Purchase order ${po.number} approved`, body: `Approved by ${user.name}`, link: `/purchase-orders/${id}`,
      }, tx);
    }
  });
  return ok({ id });
}

/**
 * PENDING_APPROVAL → REJECTED by an APPROVE_PO holder; the reason (required, 3+ characters) is stored. As
 * on cancel, the indent quantity its lines claimed (less anything already received) is released and a
 * requisition it fully ordered re-opens (ORDERED → APPROVED); editing the rejected PO (round 6) claims
 * it again and makes it a DRAFT.
 */
export async function rejectPurchaseOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parseBody(optionalReasonSchema, body);
  const reopened = await prisma.$transaction(async (tx) => {
    const po = await tx.purchaseOrder.findUnique({
      where: { id },
      select: { id: true, number: true, status: true, createdById: true, lines: { select: { qty: true, qtyShortClosed: true, qtyReceived: true, requisitionLineId: true } } },
    });
    if (!po) throw new HttpError("Purchase order not found", 404);
    await assertGrant(user, "APPROVE_PO", tx);
    if (po.status !== "PENDING_APPROVAL") throw new HttpError(`Cannot reject a ${po.status} purchase order`, 409);
    // Checked after the grant and the status (403 / 409 first), like the other validation errors.
    if (REJECT_REASON_REQUIRED && reason.length < 3) {
      throw new HttpError("Give a reason for rejecting the purchase order (at least 3 characters)", 422);
    }
    const claim = await tx.purchaseOrder.updateMany({
      where: { id, status: "PENDING_APPROVAL" },
      data: { status: "REJECTED", rejectReason: reason || null },
    });
    if (claim.count !== 1) throw new HttpError("The purchase order changed — refresh and try again", 409);
    const released = new Map<number, number>();
    for (const l of po.lines) {
      if (!l.requisitionLineId) continue;
      // Round 6: a re-submitted amendment may already have receipts — the received quantity stays ordered.
      const qty = r3(Math.max(0, Number(l.qty) - Number(l.qtyShortClosed) - Number(l.qtyReceived)));
      released.set(l.requisitionLineId, r3((released.get(l.requisitionLineId) ?? 0) + qty));
    }
    const reopened = await releaseRequisitionsTx(tx, po, released, user, reason ? `rejected — ${reason}` : "rejected");
    await audit(user.email, "REJECT", "PurchaseOrder", id, tx, {
      userId: user.id,
      details: reason || reopened.length
        ? { ...(reason ? { reason } : {}), ...(reopened.length ? { requisitionsReopened: reopened.map((r) => r.number) } : {}) }
        : undefined,
    });
    if (po.createdById && po.createdById !== user.id) {
      await notifyUsers([po.createdById], {
        type: "INFO", title: `Purchase order ${po.number} rejected`, body: reason ? `${user.name}: ${reason}` : `Rejected by ${user.name}`,
        link: `/purchase-orders/${id}`,
      }, tx);
    }
    return reopened;
  });
  return ok({ id, ...(reopened.length ? { reopened } : {}) });
}

/* ───────── cancel / short-close ───────── */

export type PoCloseResult = { id: number; number: string; status: PurchaseStatus; reopened: ReopenedRequisition[]; warnings: string[] };

/** Cancel a DRAFT / PENDING_APPROVAL / APPROVED PO with no live receipt (see the file header). */
export async function cancelPurchaseOrderTx(tx: Tx, id: number, reason: string, user: SessionUser): Promise<PoCloseResult> {
  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    select: { id: true, number: true, status: true, createdById: true, lines: { select: { id: true, qty: true, qtyReceived: true, qtyShortClosed: true, requisitionLineId: true } } },
  });
  if (!po) throw new HttpError("Purchase order not found", 404);
  if (!PO_CANCELLABLE_STATUSES.includes(po.status)) {
    const hint = po.status === "PARTIALLY_RECEIVED" ? " — goods were received against it: short-close it instead" : "";
    throw new HttpError(`A ${word(po.status)} purchase order cannot be cancelled${hint}`, 409);
  }
  const grn = await tx.gRN.findFirst({ where: { poId: id, status: { in: ["PENDING", "ACCEPTED"] } }, orderBy: { id: "asc" }, select: { number: true, status: true } });
  if (grn) {
    throw new HttpError(
      grn.status === "PENDING"
        ? `Goods receipt ${grn.number} is pending against ${po.number} — reject it first`
        : `Goods were received on ${grn.number} against ${po.number} — short-close the PO instead`,
      409,
    );
  }
  if (po.lines.some((l) => Number(l.qtyReceived) > EPS)) {
    throw new HttpError(`Goods were received against ${po.number} — short-close it instead`, 409);
  }
  const vwo = await tx.vendorWorkOrder.findFirst({ where: { poId: id, status: { not: "CANCELLED" } }, select: { number: true } });
  if (vwo) throw new HttpError(`Vendor work order ${vwo.number} is linked to ${po.number} — cancel it first`, 409);

  const claim = await tx.purchaseOrder.updateMany({
    where: { id, status: po.status },
    data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
  });
  if (claim.count !== 1) throw new HttpError("The purchase order changed — refresh and try again", 409);

  const released = new Map<number, number>();
  for (const l of po.lines) {
    if (!l.requisitionLineId) continue;
    const qty = r3(Math.max(0, Number(l.qty) - Number(l.qtyShortClosed)));
    released.set(l.requisitionLineId, r3((released.get(l.requisitionLineId) ?? 0) + qty));
  }
  const reopened = await releaseRequisitionsTx(tx, po, released, user, `cancelled — ${reason}`);

  const warnings: string[] = [];
  const advances = await tx.partyAdvance.findMany({
    where: { purchaseOrderId: id, status: { not: "CANCELLED" } },
    select: { number: true, amount: true, adjustedAmount: true, refundedAmount: true },
  });
  for (const a of advances) {
    const open = r2(Number(a.amount) - Number(a.adjustedAmount) - Number(a.refundedAmount));
    if (open > 0.005) warnings.push(`Advance ${a.number} (${fmtMoney(open)} unadjusted) stays with the supplier — adjust it against another bill or refund it`);
  }
  await audit(user.email, "CANCEL", "PurchaseOrder", id, tx, {
    userId: user.id,
    details: { reason, from: po.status, ...(reopened.length ? { requisitionsReopened: reopened.map((r) => r.number) } : {}) },
  });
  if (po.createdById && po.createdById !== user.id) {
    await notifyUsers([po.createdById], {
      type: "INFO", title: `Purchase order ${po.number} cancelled`, body: `${user.name}: ${reason}`.slice(0, 500), link: `/purchase-orders/${id}`,
    }, tx);
  }
  return { id, number: po.number, status: "CANCELLED", reopened, warnings };
}

/**
 * Short-close a partly received PO: the open quantity of every line becomes qtyShortClosed, the
 * status SHORT_CLOSED, and the indent lines are released by the closed quantity. Needs APPROVE_PO
 * (managers hold it implicitly) and no GRN pending against the PO.
 */
export async function shortClosePurchaseOrderTx(tx: Tx, id: number, reason: string, user: SessionUser): Promise<PoCloseResult> {
  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    select: {
      id: true, number: true, status: true, createdById: true,
      lines: { select: { id: true, qty: true, qtyReceived: true, qtyShortClosed: true, requisitionLineId: true, item: { select: { code: true } } } },
    },
  });
  if (!po) throw new HttpError("Purchase order not found", 404);
  await assertGrant(user, "APPROVE_PO", tx);
  if (!PO_SHORT_CLOSABLE_STATUSES.includes(po.status)) {
    const hint = po.status === "DRAFT" || po.status === "PENDING_APPROVAL" ? " — nothing was received: cancel it instead" : "";
    throw new HttpError(`A ${word(po.status)} purchase order cannot be short-closed${hint}`, 409);
  }
  if (!po.lines.some((l) => Number(l.qtyReceived) > EPS)) {
    throw new HttpError(`Nothing has been received against ${po.number} yet — cancel it instead`, 409);
  }
  const open = po.lines.map((l) => ({ line: l, closed: r3(Math.max(0, Number(l.qty) - Number(l.qtyReceived) - Number(l.qtyShortClosed))) }));
  if (!open.some((o) => o.closed > EPS)) throw new HttpError(`Every line of ${po.number} is fully received — nothing to short-close`, 409);
  const pending = await tx.gRN.findFirst({ where: { poId: id, status: "PENDING" }, orderBy: { id: "asc" }, select: { number: true } });
  if (pending) throw new HttpError(`Goods receipt ${pending.number} is still pending against ${po.number} — accept or reject it first`, 409);

  const claim = await tx.purchaseOrder.updateMany({
    where: { id, status: po.status },
    data: { status: "SHORT_CLOSED", shortClosedAt: new Date(), shortCloseReason: reason },
  });
  if (claim.count !== 1) throw new HttpError("The purchase order changed — refresh and try again", 409);
  const released = new Map<number, number>();
  for (const o of open) {
    if (o.closed <= EPS) continue;
    const res = await tx.purchaseOrderLine.updateMany({
      where: { id: o.line.id, qtyReceived: o.line.qtyReceived },
      data: { qtyShortClosed: r3(Number(o.line.qtyShortClosed) + o.closed) },
    });
    if (res.count !== 1) throw new HttpError("A receipt was recorded meanwhile — refresh and try again", 409);
    if (o.line.requisitionLineId) released.set(o.line.requisitionLineId, r3((released.get(o.line.requisitionLineId) ?? 0) + o.closed));
  }
  const reopened = await releaseRequisitionsTx(tx, po, released, user, `short-closed — ${reason}`);
  await audit(user.email, "SHORT_CLOSE", "PurchaseOrder", id, tx, {
    userId: user.id,
    details: {
      reason,
      closed: open.filter((o) => o.closed > EPS).map((o) => ({ item: o.line.item.code, qty: o.closed })),
      ...(reopened.length ? { requisitionsReopened: reopened.map((r) => r.number) } : {}),
    },
  });
  if (po.createdById && po.createdById !== user.id) {
    await notifyUsers([po.createdById], {
      type: "INFO", title: `Purchase order ${po.number} short-closed`, body: `${user.name}: ${reason}`.slice(0, 500), link: `/purchase-orders/${id}`,
    }, tx);
  }
  return { id, number: po.number, status: "SHORT_CLOSED", reopened, warnings: [] };
}

export async function cancelPurchaseOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parseBody(requiredReasonSchema, body);
  const res = await prisma.$transaction((tx) => cancelPurchaseOrderTx(tx, id, reason, user));
  return ok(res);
}

export async function shortClosePurchaseOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parseBody(requiredReasonSchema, body);
  const res = await prisma.$transaction((tx) => shortClosePurchaseOrderTx(tx, id, reason, user));
  return ok(res);
}

/* ───────── round 6: edit a draft / rejected PO, amend an approved one ───────── */

/** A PO in these statuses can be edited in place (a rejected one goes back to DRAFT). */
export const PO_EDITABLE_STATUSES: readonly PurchaseStatus[] = ["DRAFT", "REJECTED"];
/** A PO in these statuses can be amended (amendment no + 1; re-approval when the total rises). */
export const PO_AMENDABLE_STATUSES: readonly PurchaseStatus[] = ["APPROVED", "PARTIALLY_RECEIVED"];

export type PoChangeResult = {
  id: number;
  number: string;
  status: PurchaseStatus;
  amendmentNo: number;
  /** The amendment sent the PO back for approval. */
  reapproval: boolean;
  total: number;
  /** Non-blocking notes (quantity below the supplier's MOQ). */
  warnings: string[];
};

const amendReasonSchema = z.object({
  reason: reasonText(500).refine((v) => v.length >= 3, "Give the reason for the amendment (at least 3 characters)"),
});

type SnapLine = { item: string; qty: number; rate: number; discountPct: number; gstRate: number; deliveryDate: string | null };
type PoSnapshot = {
  total: number; subtotal: number; discount: number; freight: number; pnf: number; gstTotal: number;
  expectedDate: string | null; lines: SnapLine[];
};

/**
 * Edit (DRAFT / REJECTED) or amend (APPROVED / PARTIALLY_RECEIVED) a purchase order: the body is the
 * whole document as on create; lines carrying `id` update that PO line, lines without one are added and
 * PO lines left out are removed. Header fields that are absent keep their value. See the file header
 * for the amendment rules.
 */
async function changePurchaseOrderTx(
  tx: Tx,
  id: number,
  body: Record<string, unknown>,
  user: SessionUser,
  mode: "EDIT" | "AMEND",
): Promise<PoChangeResult & { partyName: string }> {
  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    include: {
      party: { select: { id: true, name: true, type: true, isActive: true, stateCode: true } },
      lines: {
        orderBy: { id: "asc" },
        include: {
          item: { select: { code: true } },
          grnLines: { select: { grn: { select: { status: true } } } },
          vendorWorkOrderLines: { select: { id: true } },
        },
      },
    },
  });
  if (!po) throw new HttpError("Purchase order not found", 404);
  if (mode === "EDIT" && !PO_EDITABLE_STATUSES.includes(po.status)) {
    const hint = PO_AMENDABLE_STATUSES.includes(po.status) ? " — amend it instead" : "";
    throw new HttpError(`A ${word(po.status)} purchase order cannot be edited${hint}`, 409);
  }
  if (mode === "AMEND" && !PO_AMENDABLE_STATUSES.includes(po.status)) {
    const hint = PO_EDITABLE_STATUSES.includes(po.status) ? " — edit it instead" : "";
    throw new HttpError(`A ${word(po.status)} purchase order cannot be amended${hint}`, 409);
  }
  const reason = mode === "AMEND" ? parseBody(amendReasonSchema, { reason: body.amendReason ?? body.reason }).reason : "";
  if (mode === "AMEND") {
    const pending = await tx.gRN.findFirst({ where: { poId: id, status: "PENDING" }, orderBy: { id: "asc" }, select: { number: true } });
    if (pending) throw new HttpError(`Goods receipt ${pending.number} is pending against ${po.number} — accept or reject it before amending`, 409);
  }

  /* header */
  let party = po.party;
  if (present(body.partyId)) {
    const pid = posInt(body.partyId);
    if (!pid) throw new HttpError("Select a supplier", 400);
    if (pid !== po.partyId) {
      if (mode === "AMEND") throw new HttpError("The supplier of an approved purchase order cannot change — cancel it and raise a new one", 422);
      if (po.lines.some((l) => Number(l.qtyReceived) > EPS)) throw new HttpError(`Goods were received against ${po.number}: its supplier cannot change`, 422);
      const viaRfq = await tx.rfqSupplier.findFirst({ where: { purchaseOrderId: id }, select: { id: true } });
      if (viaRfq) throw new HttpError(`${po.number} was raised from an RFQ award: its supplier cannot change`, 422);
      const next = await tx.party.findUnique({ where: { id: pid }, select: { id: true, name: true, type: true, isActive: true, stateCode: true } });
      if (!next || next.type === "CUSTOMER") throw new HttpError("Select a supplier for purchase order", 400);
      if (!next.isActive) throw new HttpError(`Supplier ${next.name} is inactive — reactivate it or choose another supplier`, 422);
      party = next;
    }
  }
  const date = body.date !== undefined ? dateOf(body.date) : po.date;
  if (mode === "AMEND" && dayOf(date) !== dayOf(po.date)) throw new HttpError("The date of an approved purchase order cannot change", 422);
  const expectedDate = body.expectedDate !== undefined ? optionalDate(body.expectedDate) : po.expectedDate;
  const notes = body.notes !== undefined ? optionalStr(body.notes) : po.notes;
  let tolerance = Number(po.receiptTolerancePct);
  if (body.receiptTolerancePct !== undefined) {
    const raw = body.receiptTolerancePct;
    tolerance = raw === null || raw === "" ? 0 : Number(raw);
    if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > MAX_RECEIPT_TOLERANCE_PCT) {
      throw new HttpError(`Receipt tolerance must be between 0 and ${MAX_RECEIPT_TOLERANCE_PCT}%`, 422);
    }
  }
  let projectId = po.projectId;
  if (body.projectId !== undefined) {
    const raw = body.projectId;
    const next = raw === null || raw === "" ? null : posInt(raw);
    if (raw !== null && raw !== "" && !next) throw new HttpError("Invalid project", 422);
    if (next !== po.projectId) {
      if (mode === "AMEND") throw new HttpError("The project of an approved purchase order cannot change", 422);
      projectId = (await assertProjectExecutable(next, tx, "order material for it"))?.id ?? null;
    }
  }
  const extras = readPoExtras(body);
  const charges = {
    discount: extras.discount ?? Number(po.discount),
    freight: extras.freight ?? Number(po.freight),
    freightGstRate: extras.freightGstRate ?? Number(po.freightGstRate),
    pnf: extras.pnf ?? Number(po.pnf),
    pnfGstRate: extras.pnfGstRate ?? Number(po.pnfGstRate),
    shipToStateCode: extras.shipToStateCode !== undefined ? extras.shipToStateCode : po.shipToStateCode,
  };
  const terms = extras.terms !== undefined ? extras.terms : po.terms;
  const shipToName = extras.shipToName !== undefined ? extras.shipToName : po.shipToName;
  const shipToAddress = extras.shipToAddress !== undefined ? extras.shipToAddress : po.shipToAddress;

  /* lines */
  const input = readPoBodyLines(body);
  if (!input.length) throw new HttpError("Add at least one valid line", 400);
  if (input.some((l) => l.rawRequisitionLineId !== undefined && l.rawRequisitionLineId !== null && l.rawRequisitionLineId !== "" && !l.requisitionLineId)) {
    throw new HttpError("Invalid requisition line", 422);
  }
  assertLineValues(input, date);
  const itemIds = [...new Set(input.map((l) => l.itemId))];
  const items = await tx.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, name: true } });
  if (items.length !== itemIds.length) throw new HttpError("One or more items on the order do not exist", 422);
  const codeOf = new Map(items.map((i) => [i.id, i.code]));
  const nameOf = new Map(items.map((i) => [i.id, i.name]));

  const byId = new Map(po.lines.map((l) => [l.id, l]));
  const hasReceipts = (l: (typeof po.lines)[number]) =>
    Number(l.qtyReceived) > EPS || l.grnLines.some((g) => g.grn.status === "ACCEPTED" || g.grn.status === "PENDING");
  const seen = new Set<number>();
  for (const [i, l] of input.entries()) {
    if (!l.id) continue;
    const old = byId.get(l.id);
    if (!old) throw new HttpError(`Line ${i + 1}: PO line #${l.id} is not on ${po.number}`, 422);
    if (seen.has(l.id)) throw new HttpError(`Line ${i + 1}: PO line #${l.id} is listed twice`, 422);
    seen.add(l.id);
    const code = old.item.code;
    const received = hasReceipts(old);
    if (l.itemId !== old.itemId) {
      if (received) throw new HttpError(`Line ${i + 1} (${code}): goods were received against it — the item cannot change`, 422);
      if (old.vendorWorkOrderLines.length) throw new HttpError(`Line ${i + 1} (${code}): a vendor work order is linked to it — the item cannot change`, 422);
      if (old.requisitionLineId) throw new HttpError(`Line ${i + 1} (${code}): it orders a requisition line — the item cannot change`, 422);
    }
    if (received && (Math.abs(r2(l.rate) - r2(Number(old.rate))) > 0.0049 || Math.abs(l.discountPct - r2(Number(old.discountPct))) > 0.0049)) {
      throw new HttpError(`Line ${i + 1} (${code}): goods were received at this rate — the rate and discount cannot change`, 422);
    }
    const shortClosed = r3(Number(old.qtyShortClosed));
    const floor = r3(Number(old.qtyReceived) + shortClosed);
    if (l.qty < floor - EPS) {
      throw new HttpError(`Line ${i + 1} (${code}): the quantity cannot go below the ${floor} already received${shortClosed > EPS ? " and short-closed" : ""}`, 422);
    }
  }
  const removed = po.lines.filter((l) => !seen.has(l.id));
  for (const l of removed) {
    if (hasReceipts(l) || l.grnLines.length) {
      throw new HttpError(`${l.item.code}: goods were received against this line — it cannot be removed (reduce it to the received quantity instead)`, 422);
    }
    if (l.vendorWorkOrderLines.length) throw new HttpError(`${l.item.code}: a vendor work order is linked to this line — it cannot be removed`, 422);
  }
  const controls = await getControls(tx);
  if (controls.requireIndentForPo && input.some((l) => !l.id && !l.requisitionLineId)) {
    throw new HttpError("Company policy: raise this PO from an approved indent", 422);
  }

  const rates = await itemGstMap(itemIds, tx);
  const planned = input.map((l) => {
    const old = l.id ? byId.get(l.id) : undefined;
    const keepGst = old && old.itemId === l.itemId && !present(l.gstRate);
    return {
      id: l.id ?? null,
      old,
      line: {
        itemId: l.itemId,
        description: l.description.trim() ? l.description : nameOf.get(l.itemId) ?? "",
        qty: r3(l.qty),
        rate: r2(l.rate),
        discountPct: l.discountPct,
        gstRate: keepGst ? Number(old.gstRate) : resolveGstRate(l.gstRate, l.itemId, rates),
        deliveryDate: l.deliveryDate ?? expectedDate ?? null,
        // An existing line keeps its indent link; a new line may claim one.
        requisitionLineId: old ? old.requisitionLineId : l.requisitionLineId ?? null,
      } satisfies PricedLine,
    };
  });
  const { totals } = await pricePurchaseOrder(tx, party.stateCode, planned.map((p) => p.line), charges);
  const total = totals.total;
  // A received line keeps its rate and discount (checked above), but a changed header discount is
  // spread over every line again: refuse a change that would move the net rate goods were received at.
  for (const [i, p] of planned.entries()) {
    if (!p.old || !hasReceipts(p.old) || p.line.qty <= EPS || Number(p.old.qty) <= EPS) continue;
    const oldNet = Number(p.old.amount) / Number(p.old.qty);
    const newNet = totals.lines[i].taxable / p.line.qty;
    if (Math.abs(newNet - oldNet) > 0.005) {
      throw new HttpError(
        `Line ${i + 1} (${p.old.item.code}): goods were received at a net rate of ${r2(oldNet)} — with the header discount spread again this change would make it ${r2(newNet)}; keep the discount's share on received lines unchanged, or order the extra on a new PO`,
        422,
      );
    }
  }

  /* indent claims: what each requisition line had on this PO against what it will have */
  const oldClaim = (l: (typeof po.lines)[number]) => (po.status === "REJECTED"
    // a rejection released everything but the received quantity
    ? r3(Number(l.qtyReceived))
    : r3(Math.max(0, Number(l.qty) - Number(l.qtyShortClosed))));
  const delta = new Map<number, { qty: number; itemId: number }>();
  const bump = (reqLineId: number, qty: number, itemId: number) => {
    const cur = delta.get(reqLineId);
    delta.set(reqLineId, { qty: r3((cur?.qty ?? 0) + qty), itemId });
  };
  for (const l of po.lines) if (l.requisitionLineId) bump(l.requisitionLineId, -oldClaim(l), l.itemId);
  for (const p of planned) if (p.line.requisitionLineId) bump(p.line.requisitionLineId, p.line.qty, p.line.itemId);
  const released = new Map<number, number>();
  const claims: RequisitionClaim[] = [];
  for (const [reqLineId, d] of delta) {
    if (d.qty < -EPS) released.set(reqLineId, r3(-d.qty));
    else if (d.qty > EPS) claims.push({ requisitionLineId: reqLineId, qty: d.qty, itemId: d.itemId });
  }

  /* status */
  let reapproval = false;
  let status: PurchaseStatus = "DRAFT";
  if (mode === "AMEND") {
    const rose = total > Number(po.total) + 0.005;
    const approverCovers = po.approvedById
      ? (await checkGrant({ id: po.approvedById }, "APPROVE_PO", tx, { amount: total })).ok
      : true;
    // Any change to what was approved goes back to the approver, not only a higher total: a new or
    // swapped item, a higher rate, quantity or GST rate, a smaller discount, a wider receipt tolerance,
    // other terms or another delivery address. Lower quantities, later dates and notes do not.
    const commercial = planned.some((p) => !p.old
      || p.line.itemId !== p.old.itemId
      || p.line.rate > r2(Number(p.old.rate)) + 0.005
      || p.line.qty > r3(Number(p.old.qty)) + EPS
      || Number(p.line.gstRate) !== Number(p.old.gstRate)
      || Number(p.line.discountPct ?? 0) < Number(p.old.discountPct) - 0.005)
      || r2(tolerance) > Number(po.receiptTolerancePct) + 0.005
      || (terms ?? null) !== (po.terms ?? null)
      || (shipToName ?? null) !== (po.shipToName ?? null)
      || (shipToAddress ?? null) !== (po.shipToAddress ?? null)
      || (charges.shipToStateCode ?? null) !== (po.shipToStateCode ?? null);
    reapproval = rose || !approverCovers || commercial;
    status = reapproval
      ? "PENDING_APPROVAL"
      : poReceiptStatus(planned.map((p) => ({ qty: p.line.qty, qtyReceived: p.old ? p.old.qtyReceived : 0 })));
  }

  const snapLine = (code: string, l: { qty: unknown; rate: unknown; discountPct: unknown; gstRate: unknown; deliveryDate: Date | null }): SnapLine => ({
    item: code, qty: r3(Number(l.qty)), rate: r2(Number(l.rate)), discountPct: r2(Number(l.discountPct)), gstRate: Number(l.gstRate),
    deliveryDate: dayOf(l.deliveryDate),
  });
  const before: PoSnapshot = {
    total: Number(po.total), subtotal: Number(po.subtotal), discount: Number(po.discount), freight: Number(po.freight), pnf: Number(po.pnf),
    gstTotal: Number(po.gstTotal), expectedDate: dayOf(po.expectedDate),
    lines: po.lines.map((l) => snapLine(l.item.code, l)),
  };
  const after: PoSnapshot = {
    total, subtotal: totals.subtotal, discount: totals.discount, freight: totals.freight, pnf: totals.pnf, gstTotal: totals.gstTotal,
    expectedDate: dayOf(expectedDate),
    lines: planned.map((p) => snapLine(codeOf.get(p.line.itemId) ?? `#${p.line.itemId}`, p.line)),
  };
  const sideBefore = [po.partyId, dayOf(po.date), po.notes, po.terms, po.shipToName, po.shipToAddress, po.shipToStateCode, Number(po.receiptTolerancePct), po.projectId,
    Number(po.freightGstRate), Number(po.pnfGstRate), po.lines.map((l) => [l.description, l.itemId])];
  const sideAfter = [party.id, dayOf(date), notes, terms, shipToName, shipToAddress, charges.shipToStateCode, r2(tolerance), projectId,
    totals.freightGstRate, totals.pnfGstRate, planned.map((p) => [p.line.description, p.line.itemId])];
  const changed = JSON.stringify([before, sideBefore]) !== JSON.stringify([after, sideAfter]) || removed.length > 0;
  if (mode === "AMEND" && !changed) throw new HttpError("Nothing was changed — an amendment needs at least one change", 422);

  const claimHeader = await tx.purchaseOrder.updateMany({
    where: { id, status: po.status, amendmentNo: po.amendmentNo },
    data: {
      partyId: party.id,
      date,
      expectedDate,
      notes,
      terms,
      shipToName,
      shipToAddress,
      shipToStateCode: charges.shipToStateCode,
      receiptTolerancePct: r2(tolerance),
      projectId,
      ...totalsData(totals),
      status,
      ...(mode === "AMEND" ? { amendmentNo: po.amendmentNo + 1, amendedAt: new Date(), amendReason: reason } : {}),
      ...(reapproval ? { approvedById: null, approvedAt: null } : {}),
    },
  });
  if (claimHeader.count !== 1) throw new HttpError("The purchase order changed — refresh and try again", 409);

  for (const l of removed) await tx.purchaseOrderLine.delete({ where: { id: l.id } });
  for (const [i, p] of planned.entries()) {
    const data = { ...p.line, amount: totals.lines[i].taxable };
    if (p.old) {
      const res = await tx.purchaseOrderLine.updateMany({ where: { id: p.old.id, poId: id, qtyReceived: p.old.qtyReceived }, data });
      if (res.count !== 1) throw new HttpError("A receipt was recorded meanwhile — refresh and try again", 409);
    } else {
      await tx.purchaseOrderLine.create({ data: { ...data, poId: id } });
    }
  }

  const why = mode === "AMEND" ? `amended — ${reason}` : "edited";
  if (released.size) await releaseRequisitionsTx(tx, { id, number: po.number }, released, user, why);
  if (claims.length) {
    const viaRfq = await tx.rfqSupplier.findFirst({ where: { purchaseOrderId: id }, select: { rfqId: true } });
    const claimed = await claimRequisitionLines(tx, claims, { rfqId: viaRfq?.rfqId ?? null });
    await settleOrderedRequisitionsTx(tx, { id, number: po.number, partyName: party.name, total, warnings: [], claimed }, user);
  }

  const amendmentNo = mode === "AMEND" ? po.amendmentNo + 1 : po.amendmentNo;
  await audit(user.email, mode === "AMEND" ? "AMEND" : "UPDATE", "PurchaseOrder", id, tx, {
    userId: user.id,
    details: {
      ...(mode === "AMEND" ? { amendmentNo, reason, reapproval } : {}),
      ...(po.status !== status ? { from: po.status, to: status } : {}),
      ...(party.id !== po.partyId ? { supplier: { before: po.party.name, after: party.name } } : {}),
      ...((po.terms ?? "") !== (terms ?? "") ? { termsChanged: true } : {}),
      before,
      after,
    },
  });

  const vendorTerms = await vendorTermsFor(itemIds, tx, { partyIds: [party.id] });
  const warnings: string[] = [];
  for (const p of planned) {
    const w = moqWarning(codeOf.get(p.line.itemId) ?? `#${p.line.itemId}`, p.line.qty, vendorTerms.get(ivKey(p.line.itemId, party.id)), party.name);
    if (w) warnings.push(w);
  }
  return { id, number: po.number, status, amendmentNo, reapproval, total, warnings, partyName: party.name };
}

/** PUT /purchase-orders/:id — edit a DRAFT or REJECTED purchase order (a rejected one becomes a DRAFT again). */
export async function updatePurchaseOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { partyName: _partyName, ...out } = await prisma.$transaction((tx) => changePurchaseOrderTx(tx, id, body, user, "EDIT"));
  void _partyName;
  return ok(out);
}

/**
 * POST /purchase-orders/:id/amend {reason, …whole document} — amend an APPROVED / PARTIALLY_RECEIVED PO.
 * When it goes back for approval the APPROVE_PO holders whose limit covers the new total are told.
 */
export async function amendPurchaseOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const res = await prisma.$transaction((tx) => changePurchaseOrderTx(tx, id, body, user, "AMEND"));
  if (res.reapproval) {
    let holders = await grantHolders("APPROVE_PO", prisma, { amount: res.total });
    if (!holders.length) holders = await grantHolders("APPROVE_PO", prisma);
    await notifyUsers(holders.filter((u) => u !== user.id), {
      type: "APPROVAL",
      title: `Purchase order ${res.number} (amendment ${res.amendmentNo}) awaits approval`,
      body: `${res.partyName} · ${fmtMoney(res.total)} · amended by ${user.name}`,
      link: `/purchase-orders/${id}`,
    });
  }
  const { partyName: _partyName, ...out } = res;
  void _partyName;
  return ok(out);
}

/* ───────── pending receipts register ───────── */

export type PendingReceiptRow = {
  poLineId: number;
  poId: number;
  poNumber: string;
  poDate: Date;
  /** When the line is due: its own delivery date (round 6), else the PO's expected date. */
  expectedDate: Date | null;
  /** The PO header's expected date. */
  poExpectedDate: Date | null;
  poStatus: PurchaseStatus;
  partyId: number;
  partyName: string;
  projectCode: string | null;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  ordered: number;
  received: number;
  /** Arrived on a GRN that is still PENDING (gate / QC). */
  onPendingGrn: number;
  shortClosed: number;
  /** ordered − received − short-closed. */
  open: number;
  /** open − on pending GRN: still with the supplier. */
  toArrive: number;
  rate: number;
  /** toArrive × net rate (after discounts, before GST and charges). */
  pendingValue: number;
  overdue: boolean;
  daysLate: number | null;
  receiptTolerancePct: number;
};

export type PendingReceipts = {
  rows: PendingReceiptRow[];
  totals: { lines: number; pos: number; pendingValue: number; overdueLines: number; overdueValue: number; onPendingGrn: number };
};

const DAY_MS = 86_400_000;

/**
 * Open PO lines (APPROVED / PARTIALLY_RECEIVED) with what is received, waiting on a GRN, short-closed and
 * still to arrive. A line is overdue after its own delivery date (round 6), else the PO's expected date.
 */
export async function pendingReceipts(
  db: DbClient = prisma,
  filters: { partyId?: number | null; poId?: number | null; overdueOnly?: boolean } = {},
  today: string = todayISO(),
): Promise<PendingReceipts> {
  const lines = await db.purchaseOrderLine.findMany({
    where: {
      po: {
        status: { in: [...PO_OPEN_RECEIPT_STATUSES] },
        ...(filters.partyId ? { partyId: filters.partyId } : {}),
        ...(filters.poId ? { id: filters.poId } : {}),
      },
    },
    orderBy: [{ po: { expectedDate: "asc" } }, { poId: "asc" }, { id: "asc" }],
    select: {
      id: true, poId: true, itemId: true, qty: true, qtyReceived: true, qtyShortClosed: true, rate: true,
      discountPct: true, amount: true, deliveryDate: true,
      item: { select: { code: true, name: true, uom: { select: { code: true } } } },
      po: {
        select: {
          number: true, date: true, expectedDate: true, status: true, partyId: true, receiptTolerancePct: true,
          party: { select: { name: true } }, project: { select: { code: true } },
        },
      },
    },
  });
  const poIds = [...new Set(lines.map((l) => l.poId))];
  const pendingLines = poIds.length
    ? await db.grnLine.findMany({
      where: { grn: { status: "PENDING", poId: { in: poIds } } },
      select: { poLineId: true, itemId: true, qty: true, grn: { select: { poId: true } } },
    })
    : [];
  const onGrn = new Map<number, number>();
  for (const g of pendingLines) if (g.poLineId) onGrn.set(g.poLineId, r3((onGrn.get(g.poLineId) ?? 0) + Number(g.qty)));
  // Legacy pending receipts without poLineId hold quantity on the matching lines of their PO.
  for (const g of pendingLines) {
    if (g.poLineId || !g.grn.poId) continue;
    const matching = lines
      .filter((l) => l.poId === g.grn.poId && l.itemId === g.itemId)
      .map((l) => ({
        id: l.id,
        capacity: Math.max(0, Number(l.qty) - Number(l.qtyReceived) - Number(l.qtyShortClosed) - (onGrn.get(l.id) ?? 0)),
      }));
    for (const step of distributeAcrossLines(matching, Number(g.qty))) onGrn.set(step.id, r3((onGrn.get(step.id) ?? 0) + step.delta));
  }

  const todayMs = new Date(`${today}T00:00:00.000Z`).getTime();
  const rows: PendingReceiptRow[] = [];
  for (const l of lines) {
    const ordered = r3(Number(l.qty));
    const received = r3(Number(l.qtyReceived));
    const shortClosed = r3(Number(l.qtyShortClosed));
    const open = r3(Math.max(0, ordered - received - shortClosed));
    if (open <= EPS) continue;
    const pendingQty = r3(Math.min(open, onGrn.get(l.id) ?? 0));
    const toArrive = r3(Math.max(0, open - pendingQty));
    const exp = l.deliveryDate ?? l.po.expectedDate;
    const expDay = exp ? exp.toISOString().slice(0, 10) : null;
    const overdue = Boolean(expDay && expDay < today && toArrive > EPS);
    const daysLate = overdue && exp ? Math.round((todayMs - new Date(`${expDay}T00:00:00.000Z`).getTime()) / DAY_MS) : null;
    if (filters.overdueOnly && !overdue) continue;
    const rate = poLineNetRate(l);
    rows.push({
      poLineId: l.id,
      poId: l.poId,
      poNumber: l.po.number,
      poDate: l.po.date,
      expectedDate: exp,
      poExpectedDate: l.po.expectedDate,
      poStatus: l.po.status,
      partyId: l.po.partyId,
      partyName: l.po.party.name,
      projectCode: l.po.project?.code ?? null,
      itemId: l.itemId,
      itemCode: l.item.code,
      itemName: l.item.name,
      uom: l.item.uom?.code ?? null,
      ordered,
      received,
      onPendingGrn: pendingQty,
      shortClosed,
      open,
      toArrive,
      rate,
      pendingValue: r2(toArrive * rate),
      overdue,
      daysLate,
      receiptTolerancePct: Number(l.po.receiptTolerancePct),
    });
  }
  // Line delivery dates can differ from the PO's: earliest due first, undated first (as SQLite sorts
  // the PO's expected date), then PO and line order.
  const dueMs = (r: PendingReceiptRow) => (r.expectedDate ? r.expectedDate.getTime() : Number.NEGATIVE_INFINITY);
  rows.sort((x, y) => (dueMs(x) === dueMs(y) ? 0 : dueMs(x) < dueMs(y) ? -1 : 1) || x.poId - y.poId || x.poLineId - y.poLineId);
  const overdueRows = rows.filter((r) => r.overdue);
  return {
    rows,
    totals: {
      lines: rows.length,
      pos: new Set(rows.map((r) => r.poId)).size,
      pendingValue: r2(rows.reduce((s, r) => s + r.pendingValue, 0)),
      overdueLines: overdueRows.length,
      overdueValue: r2(overdueRows.reduce((s, r) => s + r.pendingValue, 0)),
      onPendingGrn: r3(rows.reduce((s, r) => s + r.onPendingGrn, 0)),
    },
  };
}

/** GET /purchase/pending-receipts?partyId=&poId=&overdue=1 */
export async function listPendingReceipts(params: URLSearchParams): Promise<Response> {
  const partyId = params.get("partyId") ? posInt(params.get("partyId")) : null;
  const poId = params.get("poId") ? posInt(params.get("poId")) : null;
  if (params.get("partyId") && !partyId) return bad("Invalid supplier", 422);
  if (params.get("poId") && !poId) return bad("Invalid purchase order", 422);
  const overdueOnly = params.get("overdue") === "1" || params.get("overdue") === "true";
  return ok(await pendingReceipts(prisma, { partyId, poId, overdueOnly }));
}

/** Date-only helper for callers: the business day as "YYYY-MM-DD". */
export function poBusinessDay(): Date {
  return businessDay();
}
