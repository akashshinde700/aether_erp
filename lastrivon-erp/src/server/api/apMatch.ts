/**
 * Round 3 · B3 apMatch: vendor bills with the three-way match (PO ↔ GRN ↔ bill).
 *
 * createVendorBill   POST /vendor-bills (createDoc "vendor-bills")
 *   - a missing or CUSTOMER party keeps the round-1 400 "Select a supplier for the vendor bill"; an
 *     inactive supplier is 422 (always on);
 *   - optional supplierInvoiceNo with the activeSupplierInvoiceKey duplicate guard ("partyId|UPPER(no)",
 *     409, always on), supplierInvoiceDate (not after the bill date), isReverseCharge (the supplier
 *     charges no GST: gstTotal 0, total = taxable value) and projectId (subcontract / non-stock cost);
 *   - header-only bills (body.grnId + free-text lines) keep the round-1 rules: an accepted GRN of the
 *     same supplier and one live bill per GRN (409);
 *   - line-matched bills: lines carry grnLineId, which sets itemId and the PO-rate snapshot (poRate).
 *     The GRN line must be on an ACCEPTED GRN of the same supplier and the qty must fit
 *     accepted − returned − billed − held on other draft bills (422). One bill may span several GRNs.
 *     A GRN is billed either header-only or line by line, never both (422);
 *   - under Company.enforceThreeWayMatch a matched bill needs the supplier invoice number (422).
 *     Variances only warn at create; a manager / APPROVE_PO holder may record the override here.
 * postVendorBill     POST /vendor-bills/:id/post {matchOverrideReason?, supplierInvoiceNo?, supplierInvoiceDate?}
 *   - a draft saved without the supplier invoice number may receive it here (bills are not editable),
 *     with the create-time date rule and duplicate guard;
 *   - re-checks that every linked GRN is still ACCEPTED (409) and the header-only / line mixing rule;
 *   - claims GrnLine.qtyBilled with guarded updates (409 on a race). A header-only bill claims
 *     accepted − billed on every line of its GRN; a matched bill claims its line quantities;
 *   - journal: matched bills clear GRN Clearing at billed qty × GRN rate (the rest is price variance);
 *     header-only bills keep grnAcceptedValues and the prior-returns reconciliation of round 1;
 *   - under enforceThreeWayMatch a line rate above the PO rate, or a header-only bill value above the
 *     GRN accepted value, by more than Company.matchRateTolerancePct is 409 (code MATCH_VARIANCE)
 *     unless a manager or an APPROVE_PO holder gives an override reason (stored on the bill).
 * cancelVendorBill   POST /vendor-bills/:id/cancel {reason?}
 *   - round-1 guards (payments, linked returns); releases the qtyBilled claims, clears the supplier
 *     invoice key and reverses the posted journal exactly (reversalOfId).
 * Reads: grnLineBilling, billableGrnLines (GET /vendor-bills/billable-lines), billMatch
 * (GET /vendor-bills/:id/match) and threeWayMatchReport (GET /reports/three-way-match).
 *
 * With enforceThreeWayMatch off (the default) the header-only and direct bills of rounds 1-2 behave
 * exactly as before; only the always-on supplier-invoice uniqueness and the GRN re-check are new.
 */
import type { Prisma, VendorBillStatus } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, num, ok, optionalDate, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { ACC, autoJournalVendorBill, autoJournalVendorBillCancel, postJournal } from "@/lib/journal";
import { assertBooksOpen, fyOf, fyRange, getControls } from "@/lib/controls";
import { hasGrant } from "@/lib/grants";
import { assertProjectExecutable } from "@/lib/projectGate";
import { businessDay, fmtDate, todayISO } from "@/lib/format";
import { parseBody } from "@/lib/validation";
import {
  MATCH_OVERRIDE_MAX,
  MATCH_OVERRIDE_MIN,
  POSTED_VENDOR_BILL_STATUSES,
  SUPPLIER_INVOICE_NO_MAX,
  billableQty,
  billingState,
  evaluateMatch,
  headerValueCheck,
  matchBlockedMessage,
  rateCheck,
  supplierInvoiceKey,
  type BillMatch,
  type BillableGrnLine,
  type BillingState,
  type MatchLineInput,
} from "@/lib/vendorBill";
import { linesOf, r2, r3, recalcVendorBillStatus, resolveGstRate } from "./helpers";
import { poLineNetRate } from "@/lib/vendorBill";

type Tx = Prisma.TransactionClient;
const EPS = 0.0005;
const NOT_CANCELLED = { not: "CANCELLED" as VendorBillStatus };

/* ═════════════════════════ input ═════════════════════════ */

const optText = (max: number, label: string) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null ? null : String(v).trim() || null))
  .refine((v) => v === null || v.length <= max, `${label} must be at most ${max} characters`);
const optId = (label: string) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, `${label} is not valid`);
const optDay = (label: string) => z.union([z.string(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v.trim() === "" ? null : v.trim()))
  .refine((v) => v === null || (/^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v.slice(0, 10)))), `${label} must be a date (YYYY-MM-DD)`)
  .transform((v) => (v === null ? null : new Date(`${v.slice(0, 10)}T00:00:00.000Z`)));
const optFlag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => v === true || v === 1 || (typeof v === "string" && ["true", "on", "1", "yes"].includes(v.trim().toLowerCase())));

const billHeaderSchema = z.object({
  supplierInvoiceNo: optText(SUPPLIER_INVOICE_NO_MAX, "Supplier invoice number"),
  supplierInvoiceDate: optDay("Supplier invoice date"),
  isReverseCharge: optFlag,
  matchOverrideReason: optText(MATCH_OVERRIDE_MAX, "Override reason"),
  projectId: optId("Project"),
});
const postSchema = z.object({
  matchOverrideReason: optText(MATCH_OVERRIDE_MAX, "Override reason"),
  /** Only for a draft saved without one (bills cannot be edited); ignored when it repeats the bill's own number. */
  supplierInvoiceNo: optText(SUPPLIER_INVOICE_NO_MAX, "Supplier invoice number"),
  supplierInvoiceDate: optDay("Supplier invoice date"),
});
type PostInput = z.infer<typeof postSchema>;
const cancelSchema = z.object({ reason: optText(500, "Reason") });

type BillLineInput = {
  index: number;
  description: string;
  qty: number;
  /** null when the client sent no rate (a matched line then defaults to the GRN rate). */
  rate: number | null;
  /** null when the client sent no GST rate (a matched line then defaults to the GRN / item rate). */
  gstRate: number | null;
  grnLineId: number | null;
};

const given = (v: unknown) => v !== undefined && v !== null && v !== "";

const finiteIn = (v: unknown, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max;
};

function parseBillLines(body: Record<string, unknown>): BillLineInput[] {
  return linesOf(body).map((l, index) => {
    if (given(l.grnLineId)) {
      // Matched lines are validated strictly (free-text lines keep the round-1 "drop what is incomplete"
      // rule): a typo must not turn into a 0 rate or the default 18 % GST on a bill matched to a receipt.
      if (!posInt(l.grnLineId)) throw new HttpError(`Line ${index + 1}: the GRN line is not valid`, 422);
      if (!finiteIn(l.qty, 0, Number.MAX_SAFE_INTEGER)) throw new HttpError(`Line ${index + 1}: the quantity must be a number of 0 or more`, 422);
      if (given(l.rate) && !finiteIn(l.rate, 0, Number.MAX_SAFE_INTEGER)) throw new HttpError(`Line ${index + 1}: the rate must be a number of 0 or more`, 422);
      if (given(l.gstRate) && !finiteIn(l.gstRate, 0, 100)) throw new HttpError(`Line ${index + 1}: the GST rate must be between 0 and 100`, 422);
    }
    return {
      index,
      description: optionalStr(l.description) ?? "",
      qty: r3(num(l.qty)),
      rate: given(l.rate) ? r2(num(l.rate)) : null,
      gstRate: given(l.gstRate) ? resolveGstRate(l.gstRate, null, new Map()) : null,
      grnLineId: posInt(l.grnLineId),
    };
  });
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002";
}

/** The supplier invoice number as the header schema reads it (strings and numbers), for the P2002 fallback. */
function rawInvoiceNo(v: unknown): string {
  return typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
}

/** The supplier's invoice cannot be dated after the bill that books it (compared as IST calendar days). */
function assertInvoiceDateNotAfter(invoiceDate: Date | null, billDate: Date): void {
  if (invoiceDate && invoiceDate.toISOString().slice(0, 10) > todayISO(billDate)) {
    throw new HttpError(`The supplier invoice date (${fmtDate(invoiceDate)}) cannot be after the bill date (${fmtDate(billDate)})`, 422);
  }
}

/* ═════════════════════════ GRN line billing state ═════════════════════════ */

export type GrnLineBilling = {
  grnLineId: number;
  grnId: number;
  itemId: number;
  accepted: number;
  /** Quantity on non-cancelled purchase returns of the line (legacy lines without lineage by item). */
  returned: number;
  /** GrnLine.qtyBilled: claimed by posted bills. */
  billed: number;
  /** Quantity on other non-cancelled draft bills matched to the line. */
  onDrafts: number;
  /** accepted − returned − billed − onDrafts (never negative). */
  billable: number;
};

/**
 * Returned quantity per GRN line over non-cancelled purchase returns. Return lines without a GRN-line
 * lineage (legacy rows) are attributed to the GRN's lines of the same item in line order.
 */
async function returnedByGrnLine(db: DbClient, grnIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!grnIds.length) return out;
  const [grnLines, retLines] = await Promise.all([
    db.grnLine.findMany({ where: { grnId: { in: grnIds } }, orderBy: { id: "asc" }, select: { id: true, grnId: true, itemId: true, qtyAccepted: true } }),
    db.purchaseReturnLine.findMany({
      where: { purchaseReturn: { grnId: { in: grnIds }, status: { not: "CANCELLED" } } },
      select: { grnLineId: true, itemId: true, qty: true, purchaseReturn: { select: { grnId: true } } },
    }),
  ]);
  const known = new Set(grnLines.map((l) => l.id));
  const add = (id: number, qty: number) => out.set(id, r3((out.get(id) ?? 0) + qty));
  const orphans: typeof retLines = [];
  for (const r of retLines) {
    if (r.grnLineId && known.has(r.grnLineId)) add(r.grnLineId, Number(r.qty));
    else orphans.push(r);
  }
  for (const r of orphans) {
    const candidates = grnLines.filter((l) => l.grnId === r.purchaseReturn.grnId && l.itemId === r.itemId);
    let left = Number(r.qty);
    for (const [i, l] of candidates.entries()) {
      if (left <= EPS) break;
      const room = i === candidates.length - 1 ? left : Math.max(0, Number(l.qtyAccepted) - (out.get(l.id) ?? 0));
      const take = Math.min(left, room);
      if (take > 0) add(l.id, take);
      left = r3(left - take);
    }
  }
  return out;
}

/** Billing state of GRN lines (accepted, returned, billed, on other drafts, billable). */
export async function grnLineBilling(
  db: DbClient,
  grnLineIds: number[],
  opts: { excludeBillId?: number | null } = {},
): Promise<Map<number, GrnLineBilling>> {
  const ids = [...new Set(grnLineIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const out = new Map<number, GrnLineBilling>();
  if (!ids.length) return out;
  const lines = await db.grnLine.findMany({ where: { id: { in: ids } }, select: { id: true, grnId: true, itemId: true, qtyAccepted: true, qtyBilled: true } });
  const [returned, drafts] = await Promise.all([
    returnedByGrnLine(db, [...new Set(lines.map((l) => l.grnId))]),
    db.vendorBillLine.findMany({
      where: { grnLineId: { in: ids }, bill: { status: "DRAFT", ...(opts.excludeBillId ? { id: { not: opts.excludeBillId } } : {}) } },
      select: { grnLineId: true, qty: true },
    }),
  ]);
  const onDrafts = new Map<number, number>();
  for (const d of drafts) if (d.grnLineId) onDrafts.set(d.grnLineId, r3((onDrafts.get(d.grnLineId) ?? 0) + Number(d.qty)));
  for (const l of lines) {
    const row = {
      grnLineId: l.id,
      grnId: l.grnId,
      itemId: l.itemId,
      accepted: r3(Number(l.qtyAccepted)),
      returned: r3(returned.get(l.id) ?? 0),
      billed: r3(Number(l.qtyBilled)),
      onDrafts: r3(onDrafts.get(l.id) ?? 0),
    };
    out.set(l.id, { ...row, billable: billableQty(row) });
  }
  return out;
}

/** Gross accepted GRN value and the value still in GRN Clearing after unbilled returns (round-1 rule). */
export async function grnAcceptedValues(grnId: number, db: DbClient): Promise<{ gross: number; net: number }> {
  const grn = await db.gRN.findUnique({ where: { id: grnId }, include: { lines: true } });
  if (!grn || grn.status !== "ACCEPTED") return { gross: 0, net: 0 };
  const accepted = r2(grn.lines.reduce((s, l) => s + Number(l.qtyAccepted) * Number(l.rate ?? 0), 0));
  // Subtract any unbilled purchase returns that already debited GRN Clearing (2110) for this GRN.
  const returns = await db.purchaseReturn.findMany({ where: { grnId, status: "PROCESSED" }, select: { number: true } });
  if (!returns.length) return { gross: accepted, net: accepted };
  const narrations = returns.map((r) => `Purchase return ${r.number} processed`);
  const clearingLines = await db.journalLine.findMany({
    where: { debit: { gt: 0 }, account: { code: ACC.GrnClearing }, journalEntry: { status: "POSTED", narration: { in: narrations } } },
    select: { debit: true },
  });
  const alreadyCleared = r2(clearingLines.reduce((s, l) => s + Number(l.debit), 0));
  return { gross: accepted, net: r2(Math.max(0, accepted - alreadyCleared)) };
}

/** Live bills that bill a GRN line by line (not the header-only kind), excluding `exceptBillId`. */
async function liveMatchedBillOn(db: DbClient, grnIds: number[], exceptBillId?: number): Promise<{ number: string; grnNumber: string } | null> {
  if (!grnIds.length) return null;
  const line = await db.vendorBillLine.findFirst({
    where: {
      grnLine: { grnId: { in: grnIds } },
      bill: { status: NOT_CANCELLED, ...(exceptBillId ? { id: { not: exceptBillId } } : {}) },
    },
    orderBy: { id: "asc" },
    select: { bill: { select: { number: true } }, grnLine: { select: { grn: { select: { number: true } } } } },
  });
  return line && line.grnLine ? { number: line.bill.number, grnNumber: line.grnLine.grn.number } : null;
}

/** A live header-only bill on one of the GRNs, excluding `exceptBillId`. */
async function liveHeaderBillOn(db: DbClient, grnIds: number[], exceptBillId?: number): Promise<{ number: string; grnNumber: string } | null> {
  if (!grnIds.length) return null;
  const bill = await db.vendorBill.findFirst({
    where: { grnId: { in: grnIds }, status: NOT_CANCELLED, ...(exceptBillId ? { id: { not: exceptBillId } } : {}) },
    orderBy: { id: "asc" },
    select: { number: true, grn: { select: { number: true } } },
  });
  return bill ? { number: bill.number, grnNumber: bill.grn?.number ?? "the GRN" } : null;
}

/* ═════════════════════════ override ═════════════════════════ */

/** Managers (implicitly) and APPROVE_PO holders may override a three-way-match variance (DB-fresh). */
export async function canOverrideMatch(user: { id: number }, db: DbClient = prisma): Promise<boolean> {
  return hasGrant(user, "APPROVE_PO", db);
}

async function assertOverride(reason: string, user: { id: number }, db: DbClient): Promise<void> {
  if (reason.length < MATCH_OVERRIDE_MIN) {
    throw new HttpError(`Give an override reason of at least ${MATCH_OVERRIDE_MIN} characters`, 422);
  }
  if (!(await canOverrideMatch(user, db))) {
    throw new HttpError("Only a manager or a holder of the Approve purchase orders right can override the three-way match", 403);
  }
}

/** 409 of a blocked posting; carries the evaluated match for the client. */
export class MatchVarianceError extends HttpError {
  readonly match: BillMatch;
  constructor(match: BillMatch) {
    super(matchBlockedMessage(match), 409);
    this.name = "MatchVarianceError";
    this.match = match;
  }
}

/* ═════════════════════════ match of a stored bill ═════════════════════════ */

const BILL_INCLUDE = {
  grn: { select: { id: true, number: true, status: true } },
  lines: {
    orderBy: { id: "asc" },
    include: {
      grnLine: {
        select: {
          id: true, grnId: true, rate: true, gstRate: true,
          item: { select: { code: true, name: true } },
          grn: { select: { id: true, number: true, status: true, partyId: true } },
        },
      },
    },
  },
} satisfies Prisma.VendorBillInclude;
type BillRow = Prisma.VendorBillGetPayload<{ include: typeof BILL_INCLUDE }>;

function matchInputsOf(bill: BillRow): MatchLineInput[] {
  return bill.lines.flatMap((l, index) => {
    if (!l.grnLineId || !l.grnLine) return [];
    const poRate = l.poRate === null ? null : Number(l.poRate);
    const grnRate = l.grnLine.rate === null ? null : Number(l.grnLine.rate);
    return [{
      index,
      grnLineId: l.grnLineId,
      grnNumber: l.grnLine.grn.number,
      itemCode: l.grnLine.item.code,
      qty: Number(l.qty),
      billRate: Number(l.rate),
      refRate: poRate ?? grnRate,
      refSource: poRate !== null ? "PO" as const : grnRate !== null ? "GRN" as const : null,
      gstRate: l.gstRate === null ? null : Number(l.gstRate),
      grnGstRate: l.grnLine.gstRate === null ? null : Number(l.grnLine.gstRate),
    }];
  });
}

async function matchOfBill(db: DbClient, bill: BillRow, controls: { enforceThreeWayMatch: boolean; matchRateTolerancePct: number }): Promise<BillMatch> {
  const lines = matchInputsOf(bill);
  let header = null;
  if (!lines.length && bill.grnId && bill.grn) {
    const v = await grnAcceptedValues(bill.grnId, db);
    header = { grnId: bill.grnId, grnNumber: bill.grn.number, billValue: r2(Number(bill.subtotal)), grnGross: v.gross, grnNet: v.net };
  }
  return evaluateMatch({ lines, header, tolerancePct: controls.matchRateTolerancePct, enforced: controls.enforceThreeWayMatch });
}

/** The three-way match of a stored bill, with the override on record and whether `user` may override. */
export async function billMatch(id: number, user: SessionUser, db: DbClient = prisma) {
  const bill = await db.vendorBill.findUnique({ where: { id }, include: BILL_INCLUDE });
  if (!bill) throw new HttpError("Vendor bill not found", 404);
  const controls = await getControls(db);
  const match = await matchOfBill(db, bill, controls);
  const overrider = bill.matchOverrideById
    ? await db.user.findUnique({ where: { id: bill.matchOverrideById }, select: { id: true, name: true } })
    : null;
  return {
    id: bill.id,
    number: bill.number,
    status: bill.status,
    supplierInvoiceNo: bill.supplierInvoiceNo,
    match,
    override: bill.matchOverrideReason ? { reason: bill.matchOverrideReason, byId: bill.matchOverrideById, byName: overrider?.name ?? null } : null,
    canOverride: await canOverrideMatch(user, db),
  };
}

/* ═════════════════════════ POST /vendor-bills ═════════════════════════ */

export type CreateVendorBillResult = { id: number; number: string; match: BillMatch; warnings: string[] };

export async function createVendorBillTx(tx: Tx, body: Record<string, unknown>, user: SessionUser): Promise<CreateVendorBillResult> {
  const partyId = posInt(body.partyId);
  if (!partyId) throw new HttpError("Select a supplier for the vendor bill", 400);
  const date = dateOf(body.date);
  const header = parseBody(billHeaderSchema, body);
  const parsed = parseBillLines(body);
  if (parsed.some((l) => l.grnLineId && l.rate !== null && l.rate < 0)) throw new HttpError("Line rates cannot be negative", 422);
  const matchedIn = parsed.filter((l) => l.grnLineId && l.qty > 0);
  // Round-1 rule for free-text lines: description, qty > 0 and a non-negative rate, else dropped.
  const freeIn = parsed.filter((l) => !l.grnLineId && l.qty > 0 && (l.rate ?? 0) >= 0 && l.description !== "");
  if (!matchedIn.length && !freeIn.length) throw new HttpError("A vendor bill needs at least one line", 400);
  const grnId = posInt(body.grnId);
  if (grnId && matchedIn.length) {
    throw new HttpError("A bill matched to GRN lines links its GRNs line by line — leave the header GRN empty", 422);
  }
  assertInvoiceDateNotAfter(header.supplierInvoiceDate, date);
  const controls = await getControls(tx);

  const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, name: true, type: true, isActive: true } });
  if (!party || party.type === "CUSTOMER") throw new HttpError("Select a supplier for the vendor bill", 400);
  if (!party.isActive) throw new HttpError(`Supplier ${party.name} is inactive — reactivate it before booking its bill`, 422);

  // Header-only link (round 1): an accepted GRN of the supplier, one live bill per GRN.
  let headerGrn: { id: number; number: string } | null = null;
  if (grnId) {
    const grn = await tx.gRN.findUnique({ where: { id: grnId }, select: { id: true, number: true, partyId: true, status: true } });
    if (!grn) throw new HttpError("GRN not found", 404);
    if (grn.partyId !== partyId) throw new HttpError(`GRN ${grn.number} belongs to another supplier`, 400);
    if (grn.status !== "ACCEPTED") throw new HttpError("Vendor bill can only link to an accepted GRN", 409);
    const duplicate = await tx.vendorBill.findFirst({ where: { grnId, status: NOT_CANCELLED }, select: { number: true } });
    if (duplicate) throw new HttpError(`GRN ${grn.number} is already linked to vendor bill ${duplicate.number}`, 409);
    const matched = await liveMatchedBillOn(tx, [grnId]);
    if (matched) {
      throw new HttpError(`${grn.number} is already billed line by line on ${matched.number} — bill its remaining lines against the GRN lines, not the whole GRN`, 422);
    }
    headerGrn = { id: grn.id, number: grn.number };
  }

  // Line-matched lines: GRN line of an accepted GRN of the supplier, within the billable quantity.
  type PlannedMatched = BillLineInput & {
    grnLineId: number; itemId: number; grnId: number; grnNumber: string; itemCode: string;
    grnRate: number | null; poRate: number | null; grnGstRate: number | null; finalRate: number; finalGst: number; finalDescription: string;
  };
  const planned: PlannedMatched[] = [];
  if (matchedIn.length) {
    const ids = [...new Set(matchedIn.map((l) => l.grnLineId as number))];
    const grnLines = await tx.grnLine.findMany({
      where: { id: { in: ids } },
      select: {
        id: true, grnId: true, itemId: true, rate: true, gstRate: true,
        item: { select: { code: true, name: true, gstRate: true } },
        grn: { select: { id: true, number: true, partyId: true, status: true } },
        poLine: { select: { rate: true, qty: true, discountPct: true, amount: true } },
      },
    });
    const byId = new Map(grnLines.map((l) => [l.id, l]));
    for (const l of matchedIn) {
      const g = byId.get(l.grnLineId as number);
      const tag = `Line ${l.index + 1}`;
      if (!g) throw new HttpError(`${tag}: GRN line ${l.grnLineId} does not exist`, 422);
      if (g.grn.partyId !== partyId) throw new HttpError(`${tag}: ${g.grn.number} belongs to another supplier`, 422);
      if (g.grn.status !== "ACCEPTED") throw new HttpError(`${tag}: ${g.grn.number} is ${g.grn.status.toLowerCase()} — only accepted GRNs can be billed`, 422);
      const grnRate = g.rate === null ? null : r2(Number(g.rate));
      // Round 6: the PO line's net rate (after its discount and its share of the header discount).
      const poRate = g.poLine ? r2(poLineNetRate(g.poLine)) : null;
      const grnGstRate = g.gstRate === null ? null : Number(g.gstRate);
      planned.push({
        ...l,
        grnLineId: g.id,
        itemId: g.itemId,
        grnId: g.grnId,
        grnNumber: g.grn.number,
        itemCode: g.item.code,
        grnRate,
        poRate,
        grnGstRate,
        finalRate: l.rate ?? grnRate ?? poRate ?? 0,
        finalGst: l.gstRate ?? grnGstRate ?? Number(g.item.gstRate ?? 18),
        finalDescription: l.description || `${g.item.code} · ${g.item.name} (${g.grn.number})`,
      });
    }
    const matchedGrnIds = [...new Set(planned.map((p) => p.grnId))];
    const headerBill = await liveHeaderBillOn(tx, matchedGrnIds);
    if (headerBill) {
      throw new HttpError(`${headerBill.grnNumber} is already billed as a whole on ${headerBill.number} — cancel that bill to bill its lines separately`, 422);
    }
    const billing = await grnLineBilling(tx, ids);
    const requested = new Map<number, number>();
    for (const p of planned) requested.set(p.grnLineId, r3((requested.get(p.grnLineId) ?? 0) + p.qty));
    for (const [lineId, qty] of requested) {
      const b = billing.get(lineId);
      const p = planned.find((x) => x.grnLineId === lineId)!;
      if (!b || qty > b.billable + EPS) {
        throw new HttpError(
          `${p.itemCode} on ${p.grnNumber}: only ${b?.billable ?? 0} left to bill (accepted ${b?.accepted ?? 0}, returned ${b?.returned ?? 0}, ` +
            `billed ${b?.billed ?? 0}${b && b.onDrafts > 0 ? `, on draft bills ${b.onDrafts}` : ""}), requested ${qty}`,
          422,
        );
      }
    }
  }

  const docKey = header.supplierInvoiceNo ? supplierInvoiceKey(partyId, header.supplierInvoiceNo) : null;
  if (docKey) {
    const clash = await tx.vendorBill.findUnique({ where: { activeSupplierInvoiceKey: docKey }, select: { number: true } });
    if (clash) throw new HttpError(`Supplier invoice ${header.supplierInvoiceNo} is already on vendor bill ${clash.number}`, 409);
  }
  if (controls.enforceThreeWayMatch && planned.length && !header.supplierInvoiceNo) {
    throw new HttpError("Enter the supplier invoice number — company policy (three-way match) requires it on bills matched to GRN lines", 422);
  }
  if (header.projectId) await assertProjectExecutable(header.projectId, tx, "book a vendor bill to it");

  // Totals: Σ r2(qty × rate); GST = explicit header total, else Σ line GST. Reverse charge: no supplier GST.
  const allLines = [
    ...planned.map((p) => ({ index: p.index, description: p.finalDescription, qty: p.qty, rate: p.finalRate, gstRate: p.finalGst, grnLineId: p.grnLineId as number | null, itemId: p.itemId as number | null, poRate: p.poRate })),
    ...freeIn.map((l) => ({ index: l.index, description: l.description, qty: l.qty, rate: l.rate ?? 0, gstRate: l.gstRate ?? 18, grnLineId: null, itemId: null, poRate: null })),
  ].sort((a, b) => a.index - b.index);
  const subtotal = r2(allLines.reduce((s, l) => s + r2(l.qty * l.rate), 0));
  const explicitGst = given(body.gstTotal) ? r2(num(body.gstTotal)) : null;
  if (header.isReverseCharge && explicitGst !== null && explicitGst > 0) {
    throw new HttpError("A reverse-charge bill carries no GST from the supplier — you pay that tax under RCM, so leave the bill GST at 0", 422);
  }
  const gstTotal = header.isReverseCharge
    ? 0
    : explicitGst !== null && explicitGst >= 0
      ? explicitGst
      : r2(allLines.reduce((s, l) => s + (r2(l.qty * l.rate) * l.gstRate) / 100, 0));

  // Three-way match preview (blocking happens at post).
  let headerInput = null;
  if (headerGrn) {
    const v = await grnAcceptedValues(headerGrn.id, tx);
    headerInput = { grnId: headerGrn.id, grnNumber: headerGrn.number, billValue: subtotal, grnGross: v.gross, grnNet: v.net };
  }
  const match = evaluateMatch({
    lines: planned.map((p) => ({
      index: p.index, grnLineId: p.grnLineId, grnNumber: p.grnNumber, itemCode: p.itemCode, qty: p.qty, billRate: p.finalRate,
      refRate: p.poRate ?? p.grnRate, refSource: p.poRate !== null ? "PO" : p.grnRate !== null ? "GRN" : null,
      gstRate: p.finalGst, grnGstRate: p.grnGstRate,
    })),
    header: headerInput,
    tolerancePct: controls.matchRateTolerancePct,
    enforced: controls.enforceThreeWayMatch,
  });
  const warnings = [...match.warnings];
  let override: { reason: string; byId: number } | null = null;
  if (header.matchOverrideReason) {
    if (match.over) {
      await assertOverride(header.matchOverrideReason, user, tx);
      override = { reason: header.matchOverrideReason, byId: user.id };
    } else {
      warnings.push("No variance beyond the tolerance — the override reason was not needed and is not stored");
    }
  }
  if (match.over && !override) {
    warnings.push(...match.messages.map((m) => `${m}${controls.enforceThreeWayMatch ? " — posting needs a manager / Approve-PO override" : ""}`));
  }

  const number = await nextNumber("VB", tx);
  const created = await tx.vendorBill.create({
    data: {
      number,
      date,
      dueDate: optionalDate(body.dueDate),
      partyId,
      grnId: headerGrn?.id ?? null,
      status: "DRAFT",
      subtotal,
      gstTotal,
      total: r2(subtotal + gstTotal),
      notes: optionalStr(body.notes),
      supplierInvoiceNo: header.supplierInvoiceNo,
      supplierInvoiceDate: header.supplierInvoiceDate,
      activeSupplierInvoiceKey: docKey,
      isReverseCharge: header.isReverseCharge,
      matchOverrideReason: override?.reason ?? null,
      matchOverrideById: override?.byId ?? null,
      projectId: header.projectId,
      lines: {
        create: allLines.map((l) => ({
          description: l.description,
          qty: l.qty,
          rate: l.rate,
          amount: r2(l.qty * l.rate),
          gstRate: l.gstRate,
          itemId: l.itemId,
          grnLineId: l.grnLineId,
          poRate: l.poRate,
        })),
      },
    },
  });
  await audit(user.email, "CREATE", "VendorBill", created.id, tx, {
    userId: user.id,
    details: {
      kind: match.kind,
      grnId: headerGrn?.id ?? null,
      grns: [...new Set(planned.map((p) => p.grnNumber))],
      matchedLines: planned.length,
      supplierInvoiceNo: header.supplierInvoiceNo,
      isReverseCharge: header.isReverseCharge,
      projectId: header.projectId,
      subtotal,
      gstTotal,
      variances: match.messages,
      override: override?.reason ?? null,
    },
  });
  return { id: created.id, number, match, warnings };
}

export async function createVendorBill(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const partyId = posInt(body.partyId);
  const no = rawInvoiceNo(body.supplierInvoiceNo);
  const docKey = partyId && no ? supplierInvoiceKey(partyId, no) : null;
  try {
    const doc = await prisma.$transaction((tx) => createVendorBillTx(tx, body, user));
    return ok(doc);
  } catch (error) {
    if (docKey && isUniqueViolation(error)) {
      const clash = await prisma.vendorBill.findUnique({ where: { activeSupplierInvoiceKey: docKey }, select: { number: true } });
      if (clash) return bad(`Supplier invoice ${no} is already on vendor bill ${clash.number}`, 409);
    }
    throw error;
  }
}

/* ═════════════════════════ POST /vendor-bills/:id/post ═════════════════════════ */

type Claim = { grnLineId: number; qty: number };

/** Header-only bill: claim accepted − billed on every line of its GRN (guarded). */
async function claimHeaderGrnTx(tx: Tx, grnId: number): Promise<Claim[]> {
  const lines = await tx.grnLine.findMany({ where: { grnId }, orderBy: { id: "asc" }, select: { id: true, qtyAccepted: true, qtyBilled: true } });
  const claimed: Claim[] = [];
  for (const l of lines) {
    const accepted = r3(Number(l.qtyAccepted));
    const qty = r3(accepted - Number(l.qtyBilled));
    if (qty <= EPS) continue;
    const done = await tx.grnLine.updateMany({ where: { id: l.id, qtyBilled: l.qtyBilled }, data: { qtyBilled: accepted } });
    if (done.count !== 1) throw new HttpError("A line of the linked GRN was billed by another bill at the same moment — refresh and retry", 409);
    claimed.push({ grnLineId: l.id, qty });
  }
  return claimed;
}

/** Matched bill: claim each line's quantity within accepted − returned − billed (guarded). */
async function claimMatchedLinesTx(tx: Tx, bill: BillRow): Promise<Claim[]> {
  const requested = new Map<number, number>();
  for (const l of bill.lines) if (l.grnLineId) requested.set(l.grnLineId, r3((requested.get(l.grnLineId) ?? 0) + Number(l.qty)));
  const billing = await grnLineBilling(tx, [...requested.keys()], { excludeBillId: bill.id });
  const claimed: Claim[] = [];
  for (const [lineId, qty] of requested) {
    const b = billing.get(lineId);
    const line = bill.lines.find((l) => l.grnLineId === lineId)?.grnLine;
    const label = line ? `${line.item.code} on ${line.grn.number}` : `GRN line ${lineId}`;
    if (!b) throw new HttpError(`${label} no longer exists`, 409);
    const free = Math.max(0, r3(b.accepted - b.returned - b.billed));
    if (qty > free + EPS) {
      throw new HttpError(`${label} has only ${free} left to bill (accepted ${b.accepted}, returned ${b.returned}, billed ${b.billed}) — this bill has ${qty}`, 409);
    }
    const raw = await tx.grnLine.findUnique({ where: { id: lineId }, select: { qtyBilled: true } });
    if (!raw) throw new HttpError(`${label} no longer exists`, 409);
    const done = await tx.grnLine.updateMany({ where: { id: lineId, qtyBilled: raw.qtyBilled }, data: { qtyBilled: r3(Number(raw.qtyBilled) + qty) } });
    if (done.count !== 1) throw new HttpError(`${label} was billed by another bill at the same moment — refresh and retry`, 409);
    claimed.push({ grnLineId: lineId, qty });
  }
  return claimed;
}

/**
 * A supplier invoice number given with the posting of a draft that has none: validated like create
 * (date not after the bill, unique per supplier while live). A different number than the one already on
 * the bill is refused (cancel and re-book to change it); repeating the bill's own number is a no-op.
 */
async function invoiceGivenAtPost(
  tx: Tx,
  vb: { id: number; partyId: number; date: Date; supplierInvoiceNo: string | null },
  input: PostInput,
): Promise<{ no: string; date: Date | null; key: string } | null> {
  if (!input.supplierInvoiceNo) {
    if (input.supplierInvoiceDate && !vb.supplierInvoiceNo) throw new HttpError("Give the supplier invoice number together with its date", 422);
    return null;
  }
  if (vb.supplierInvoiceNo) {
    if (supplierInvoiceKey(vb.partyId, input.supplierInvoiceNo) === supplierInvoiceKey(vb.partyId, vb.supplierInvoiceNo)) return null;
    throw new HttpError(`This bill already carries supplier invoice ${vb.supplierInvoiceNo} — cancel it and book the bill again to change the number`, 409);
  }
  assertInvoiceDateNotAfter(input.supplierInvoiceDate, vb.date);
  const key = supplierInvoiceKey(vb.partyId, input.supplierInvoiceNo);
  const clash = await tx.vendorBill.findUnique({ where: { activeSupplierInvoiceKey: key }, select: { id: true, number: true } });
  if (clash && clash.id !== vb.id) throw new HttpError(`Supplier invoice ${input.supplierInvoiceNo} is already on vendor bill ${clash.number}`, 409);
  return { no: input.supplierInvoiceNo, date: input.supplierInvoiceDate, key };
}

export async function postVendorBillTx(tx: Tx, id: number, body: Record<string, unknown>, user: SessionUser): Promise<{ id: number; claimed: Claim[] }> {
  const input = parseBody(postSchema, body);
  const vb = await tx.vendorBill.findUnique({ where: { id }, include: BILL_INCLUDE });
  if (!vb) throw new HttpError("Vendor bill not found", 404);
  if (vb.status !== "DRAFT") throw new HttpError("Only draft vendor bills can be posted", 409);
  await assertBooksOpen(vb.date, tx);
  const matched = vb.lines.filter((l) => l.grnLineId && l.grnLine);
  const isMatched = matched.length > 0;
  if (vb.grnId) {
    const other = await tx.vendorBill.findFirst({
      where: { grnId: vb.grnId, id: { not: vb.id }, status: { in: POSTED_VENDOR_BILL_STATUSES } },
      select: { number: true },
    });
    if (other) throw new HttpError(`Linked GRN is already billed by ${other.number}`, 409);
  }
  // Every linked GRN must still be accepted (a GRN cancelled or rejected after the draft was saved).
  const linked = new Map<number, { number: string; status: string }>();
  if (vb.grn) linked.set(vb.grn.id, { number: vb.grn.number, status: vb.grn.status });
  for (const l of matched) linked.set(l.grnLine!.grn.id, { number: l.grnLine!.grn.number, status: l.grnLine!.grn.status });
  for (const g of linked.values()) {
    if (g.status !== "ACCEPTED") {
      throw new HttpError(`${g.number} is ${g.status.toLowerCase()} — this bill can no longer be posted against it; cancel the bill`, 409);
    }
  }
  // A GRN is billed header-only or line by line, never both (re-checked: two drafts may race).
  if (isMatched) {
    const headerBill = await liveHeaderBillOn(tx, [...linked.keys()], vb.id);
    if (headerBill) throw new HttpError(`${headerBill.grnNumber} is billed as a whole on ${headerBill.number} — this line-matched bill cannot be posted`, 409);
  } else if (vb.grnId) {
    const lineBill = await liveMatchedBillOn(tx, [vb.grnId], vb.id);
    if (lineBill) throw new HttpError(`${lineBill.grnNumber} is billed line by line on ${lineBill.number} — this header-only bill cannot be posted`, 409);
  }

  const controls = await getControls(tx);
  // Bills cannot be edited, so a draft saved without the supplier invoice number (for instance before
  // enforceThreeWayMatch was switched on) may receive it with the posting; the duplicate guard applies.
  const invoice = await invoiceGivenAtPost(tx, vb, input);
  if (controls.enforceThreeWayMatch && isMatched && !vb.supplierInvoiceNo && !invoice) {
    throw new HttpError("Enter the supplier invoice number — company policy (three-way match) requires it on bills matched to GRN lines; give it with the posting", 422);
  }
  const match = await matchOfBill(tx, vb, controls);
  let override: { reason: string; byId: number; fresh: boolean } | null = null;
  if (controls.enforceThreeWayMatch && match.over) {
    if (input.matchOverrideReason) {
      await assertOverride(input.matchOverrideReason, user, tx);
      override = { reason: input.matchOverrideReason, byId: user.id, fresh: true };
    } else if (vb.matchOverrideReason && vb.matchOverrideById && (await canOverrideMatch({ id: vb.matchOverrideById }, tx))) {
      override = { reason: vb.matchOverrideReason, byId: vb.matchOverrideById, fresh: false };
    } else {
      throw new MatchVarianceError(match);
    }
  }

  const claim = await tx.vendorBill.updateMany({
    where: { id, status: "DRAFT" },
    data: {
      status: "POSTED",
      ...(override?.fresh ? { matchOverrideReason: override.reason, matchOverrideById: override.byId } : {}),
      ...(invoice ? { supplierInvoiceNo: invoice.no, supplierInvoiceDate: invoice.date, activeSupplierInvoiceKey: invoice.key } : {}),
    },
  });
  if (claim.count !== 1) throw new HttpError("Vendor bill already posted", 409);

  let claimed: Claim[] = [];
  let grnSubtotal: number | null = null;
  if (isMatched) {
    claimed = await claimMatchedLinesTx(tx, vb);
    grnSubtotal = r2(matched.reduce((s, l) => s + r2(Number(l.qty) * Number(l.grnLine!.rate ?? 0)), 0));
    await autoJournalVendorBill(
      { number: vb.number, date: dateOf(vb.date), subtotal: r2(Number(vb.subtotal)), gstTotal: r2(Number(vb.gstTotal)), total: r2(Number(vb.total)), grnSubtotal },
      tx,
    );
  } else {
    if (vb.grnId) claimed = await claimHeaderGrnTx(tx, vb.grnId);
    // Round-1 posting of header-only and direct bills, unchanged.
    const grnValues = vb.grnId ? await grnAcceptedValues(vb.grnId, tx) : null;
    grnSubtotal = grnValues ? grnValues.net : null;
    await autoJournalVendorBill(
      { number: vb.number, date: dateOf(vb.date), subtotal: r2(Number(vb.subtotal)), gstTotal: r2(Number(vb.gstTotal)), total: r2(Number(vb.total)), grnSubtotal },
      tx,
    );
    if (vb.grnId) {
      const priorReturns = await tx.purchaseReturn.findMany({ where: { grnId: vb.grnId, vendorBillId: null, status: "PROCESSED" } });
      // A vendor that bills the gross accepted value is owed less by the returns
      // processed before billing (reconcile them). A vendor that already billed net
      // of those returns must not be deducted a second time: link only.
      const billSubtotal = r2(Number(vb.subtotal));
      const billedGross = !grnValues || priorReturns.length === 0
        || Math.abs(billSubtotal - grnValues.gross) <= Math.abs(billSubtotal - grnValues.net);
      for (const ret of priorReturns) {
        if (!billedGross) {
          await tx.purchaseReturn.update({ where: { id: ret.id }, data: { vendorBillId: vb.id, billedNet: true } });
          continue;
        }
        await tx.purchaseReturn.update({ where: { id: ret.id }, data: { vendorBillId: vb.id } });
        const tax = r2(Number(ret.cgst) + Number(ret.sgst) + Number(ret.igst));
        await postJournal(dateOf(vb.date), `Purchase return ${ret.number} billed reconciliation`, [
          { accountCode: ACC.Creditors, debit: r2(Number(ret.total)) },
          ...(Number(ret.subtotal) > 0 ? [{ accountCode: ACC.Purchases, credit: r2(Number(ret.subtotal)) }] : []),
          ...(tax > 0 ? [{ accountCode: ACC.InputGST, credit: tax }] : []),
        ], tx);
      }
      await recalcVendorBillStatus(vb.id, tx);
    }
  }
  await audit(user.email, "POST", "VendorBill", id, tx, {
    userId: user.id,
    details: {
      kind: match.kind,
      grns: [...linked.values()].map((g) => g.number),
      claimed,
      grnSubtotal,
      variances: match.messages,
      override: override ? { reason: override.reason, byId: override.byId } : null,
      ...(invoice ? { supplierInvoiceNo: invoice.no, supplierInvoiceNoGivenAtPost: true } : {}),
    },
  });
  return { id, claimed };
}

export async function postVendorBill(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  try {
    await prisma.$transaction((tx) => postVendorBillTx(tx, id, body, user));
  } catch (error) {
    if (error instanceof MatchVarianceError) {
      return NextResponse.json({ error: error.message, code: "MATCH_VARIANCE", match: error.match }, { status: 409 });
    }
    const no = rawInvoiceNo(body.supplierInvoiceNo);
    if (no && isUniqueViolation(error)) {
      // Two postings raced for the same supplier invoice number (the pre-check passed for both).
      const bill = await prisma.vendorBill.findUnique({ where: { id }, select: { partyId: true } });
      const clash = bill ? await prisma.vendorBill.findUnique({ where: { activeSupplierInvoiceKey: supplierInvoiceKey(bill.partyId, no) }, select: { number: true } }) : null;
      if (clash) return bad(`Supplier invoice ${no} is already on vendor bill ${clash.number}`, 409);
    }
    throw error;
  }
  return ok({ id });
}

/* ═════════════════════════ POST /vendor-bills/:id/cancel ═════════════════════════ */

/** Release a matched bill's claims (guarded decrements). */
async function releaseMatchedLinesTx(tx: Tx, bill: BillRow): Promise<Claim[]> {
  const requested = new Map<number, number>();
  for (const l of bill.lines) if (l.grnLineId) requested.set(l.grnLineId, r3((requested.get(l.grnLineId) ?? 0) + Number(l.qty)));
  const released: Claim[] = [];
  for (const [lineId, qty] of requested) {
    const line = await tx.grnLine.findUnique({ where: { id: lineId }, select: { qtyBilled: true } });
    if (!line) continue;
    const next = Math.max(0, r3(Number(line.qtyBilled) - qty));
    const done = await tx.grnLine.updateMany({ where: { id: lineId, qtyBilled: line.qtyBilled }, data: { qtyBilled: next } });
    if (done.count !== 1) throw new HttpError("A GRN line of the bill changed while cancelling — refresh and retry", 409);
    released.push({ grnLineId: lineId, qty: r3(Number(line.qtyBilled) - next) });
  }
  return released;
}

/** Release a header-only bill's claims: each line keeps only what other posted matched bills hold. */
async function releaseHeaderGrnTx(tx: Tx, billId: number, grnId: number): Promise<Claim[]> {
  const lines = await tx.grnLine.findMany({ where: { grnId }, orderBy: { id: "asc" }, select: { id: true, qtyBilled: true } });
  if (!lines.length) return [];
  const held = await tx.vendorBillLine.findMany({
    where: { grnLineId: { in: lines.map((l) => l.id) }, bill: { id: { not: billId }, status: { in: POSTED_VENDOR_BILL_STATUSES } } },
    select: { grnLineId: true, qty: true },
  });
  const keep = new Map<number, number>();
  for (const h of held) if (h.grnLineId) keep.set(h.grnLineId, r3((keep.get(h.grnLineId) ?? 0) + Number(h.qty)));
  const released: Claim[] = [];
  for (const l of lines) {
    const current = r3(Number(l.qtyBilled));
    const target = Math.min(current, keep.get(l.id) ?? 0);
    if (current - target <= EPS) continue;
    const done = await tx.grnLine.updateMany({ where: { id: l.id, qtyBilled: l.qtyBilled }, data: { qtyBilled: target } });
    if (done.count !== 1) throw new HttpError("A line of the linked GRN changed while cancelling — refresh and retry", 409);
    released.push({ grnLineId: l.id, qty: r3(current - target) });
  }
  return released;
}

/** Reverse the bill's posting journal exactly (mirror of the original, linked by reversalOfId). */
async function reverseBillJournalTx(tx: Tx, vb: BillRow, reason: string | null): Promise<string | null> {
  const day = businessDay();
  const narration = `Vendor bill ${vb.number} cancelled (reversal)`;
  const original = await tx.journalEntry.findFirst({
    where: { status: "POSTED", narration: `Vendor bill ${vb.number} posted` },
    orderBy: { id: "asc" },
    include: { lines: { include: { account: { select: { code: true } } } }, reversedBy: { select: { number: true } } },
  });
  if (original?.reversedBy) return original.reversedBy.number;
  if (original) {
    const entry = await postJournal(day, narration, original.lines.map((l) => ({
      accountCode: l.account.code, debit: Number(l.credit), credit: Number(l.debit), notes: l.notes ?? undefined,
    })), tx);
    await tx.journalEntry.update({
      where: { id: entry.id },
      data: { reversalOfId: original.id, reverseReason: `Vendor bill ${vb.number} cancelled${reason ? `: ${reason}` : ""}`.slice(0, 500) },
    });
    return entry.number;
  }
  // No original entry on record (legacy data): recompute the round-1 way.
  const matched = vb.lines.filter((l) => l.grnLineId && l.grnLine);
  const grnSubtotal = matched.length
    ? r2(matched.reduce((s, l) => s + r2(Number(l.qty) * Number(l.grnLine!.rate ?? 0)), 0))
    : vb.grnId ? (await grnAcceptedValues(vb.grnId, tx)).net : null;
  const entry = await autoJournalVendorBillCancel(
    { number: vb.number, date: day, subtotal: r2(Number(vb.subtotal)), gstTotal: r2(Number(vb.gstTotal)), total: r2(Number(vb.total)), grnSubtotal },
    tx,
  );
  return entry.number;
}

export async function cancelVendorBillTx(tx: Tx, id: number, body: Record<string, unknown>, user: SessionUser): Promise<{ id: number; released: Claim[]; journal: string | null }> {
  const { reason } = parseBody(cancelSchema, body);
  const vb = await tx.vendorBill.findUnique({ where: { id }, include: BILL_INCLUDE });
  if (!vb) throw new HttpError("Vendor bill not found", 404);
  if (vb.status === "CANCELLED") throw new HttpError("Vendor bill is already cancelled", 409);
  if (Number(vb.amountPaid) > 0) throw new HttpError("Cannot cancel a bill that has recorded payments", 409);
  const linkedReturns = await tx.purchaseReturn.count({
    where: { status: { not: "CANCELLED" }, ...(vb.grnId ? { grnId: vb.grnId } : { vendorBillId: vb.id }) },
  });
  if (linkedReturns || Number(vb.amountReturned) > 0) {
    throw new HttpError("Cannot cancel a bill with linked purchase returns; reverse the returns first", 409);
  }
  const wasPosted = POSTED_VENDOR_BILL_STATUSES.includes(vb.status);
  if (wasPosted) await assertBooksOpen(businessDay(), tx);
  const claim = await tx.vendorBill.updateMany({
    where: { id, status: vb.status },
    data: { status: "CANCELLED", activeSupplierInvoiceKey: null },
  });
  if (claim.count !== 1) throw new HttpError("Vendor bill changed concurrently", 409);
  let released: Claim[] = [];
  let journal: string | null = null;
  if (wasPosted) {
    const isMatched = vb.lines.some((l) => l.grnLineId);
    released = isMatched ? await releaseMatchedLinesTx(tx, vb) : vb.grnId ? await releaseHeaderGrnTx(tx, vb.id, vb.grnId) : [];
    journal = await reverseBillJournalTx(tx, vb, reason);
  }
  await audit(user.email, "CANCEL", "VendorBill", id, tx, {
    userId: user.id,
    details: { from: vb.status, reason, released, journal, supplierInvoiceNo: vb.supplierInvoiceNo },
  });
  return { id, released, journal };
}

export async function cancelVendorBill(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  await prisma.$transaction((tx) => cancelVendorBillTx(tx, id, body, user));
  return ok({ id });
}

/* ═════════════════════════ GET /vendor-bills/billable-lines ═════════════════════════ */

/**
 * GRN lines of a supplier (or one GRN) still open for line-matched billing: accepted GRNs without a
 * live header-only bill, billable quantity > 0. Newest GRN first.
 */
export async function billableGrnLines(db: DbClient, filter: { partyId?: number | null; grnId?: number | null }): Promise<BillableGrnLine[]> {
  if (!filter.partyId && !filter.grnId) return [];
  const lines = await db.grnLine.findMany({
    where: {
      qtyAccepted: { gt: 0 },
      // Fully billed lines are dropped in the query, so the cap below never hides an older open line.
      qtyBilled: { lt: prisma.grnLine.fields.qtyAccepted },
      grn: {
        status: "ACCEPTED",
        ...(filter.partyId ? { partyId: filter.partyId } : {}),
        ...(filter.grnId ? { id: filter.grnId } : {}),
        vendorBills: { none: { status: NOT_CANCELLED } },
      },
    },
    orderBy: [{ grnId: "desc" }, { id: "asc" }],
    take: 500,
    select: {
      id: true, grnId: true, rate: true, gstRate: true,
      grn: { select: { number: true, date: true, partyId: true } },
      item: { select: { id: true, code: true, name: true, gstRate: true, uom: { select: { code: true } } } },
      poLine: { select: { rate: true, qty: true, discountPct: true, amount: true, po: { select: { number: true } } } },
    },
  });
  const billing = await grnLineBilling(db, lines.map((l) => l.id));
  const out: BillableGrnLine[] = [];
  for (const l of lines) {
    const b = billing.get(l.id);
    if (!b || b.billable <= EPS) continue;
    // Same reference as createVendorBillTx / matchInputsOf: PO rate, else the GRN rate when the line has one.
    const poRate = l.poLine ? r2(poLineNetRate(l.poLine)) : null;
    const knownGrnRate = l.rate === null ? null : r2(Number(l.rate));
    out.push({
      grnLineId: l.id,
      grnId: l.grnId,
      grnNumber: l.grn.number,
      grnDate: l.grn.date.toISOString().slice(0, 10),
      partyId: l.grn.partyId,
      itemId: l.item.id,
      itemCode: l.item.code,
      itemName: l.item.name,
      uom: l.item.uom?.code ?? null,
      accepted: b.accepted,
      returned: b.returned,
      billed: b.billed,
      onDrafts: b.onDrafts,
      billable: b.billable,
      grnRate: knownGrnRate ?? 0,
      poRate,
      poNumber: l.poLine?.po.number ?? null,
      refRate: poRate ?? knownGrnRate,
      refSource: poRate !== null ? "PO" : knownGrnRate !== null ? "GRN" : null,
      gstRate: l.gstRate !== null ? Number(l.gstRate) : Number(l.item.gstRate ?? 18),
    });
  }
  return out;
}

export async function billableLinesApi(params: URLSearchParams): Promise<Response> {
  const partyId = posInt(params.get("partyId"));
  const grnId = posInt(params.get("grnId"));
  if (!partyId && !grnId) return bad("Give partyId or grnId", 400);
  return ok({ lines: await billableGrnLines(prisma, { partyId, grnId }) });
}

/** GRNs a header-only bill can still link: accepted, no live bill of either kind. */
export async function headerBillableGrns(db: DbClient, opts: { partyId?: number | null; take?: number } = {}) {
  const grns = await db.gRN.findMany({
    where: {
      status: "ACCEPTED",
      ...(opts.partyId ? { partyId: opts.partyId } : {}),
      vendorBills: { none: { status: NOT_CANCELLED } },
      lines: { none: { vendorBillLines: { some: { bill: { status: NOT_CANCELLED } } } } },
    },
    orderBy: { id: "desc" },
    take: opts.take ?? 100,
    select: { id: true, number: true, date: true, partyId: true, party: { select: { name: true } } },
  });
  const out = [];
  for (const g of grns) {
    const v = await grnAcceptedValues(g.id, db);
    out.push({ id: g.id, number: g.number, date: g.date.toISOString().slice(0, 10), partyId: g.partyId, partyName: g.party.name, gross: v.gross, net: v.net });
  }
  return out;
}

/* ═════════════════════════ GET /reports/three-way-match ═════════════════════════ */

export type ThreeWayMatchRow = {
  grnLineId: number;
  grnId: number;
  grnNumber: string;
  grnDate: string;
  partyId: number;
  partyName: string;
  poId: number | null;
  poNumber: string | null;
  itemCode: string;
  itemName: string;
  uom: string | null;
  poQty: number | null;
  poRate: number | null;
  grnRate: number;
  received: number;
  accepted: number;
  rejected: number;
  returned: number;
  billed: number;
  onDrafts: number;
  unbilled: number;
  acceptedValue: number;
  unbilledValue: number;
  /** Σ amount of posted bill lines matched to this GRN line (null for header-only billing). */
  billedValue: number | null;
  /** Average rate of those bill lines. */
  billRate: number | null;
  /** Highest rate among them: the variance and rateOver are judged on it. */
  maxBillRate: number | null;
  refRate: number | null;
  rateVariancePct: number | null;
  rateOver: boolean;
  rateUnder: boolean;
  billedBy: "LINES" | "HEADER" | null;
  bills: { id: number; number: string; status: string }[];
  state: BillingState;
};

export type HeaderBillRow = {
  billId: number;
  billNumber: string;
  status: string;
  date: string;
  partyName: string;
  grnId: number;
  grnNumber: string;
  billValue: number;
  grnGross: number;
  grnNet: number;
  base: number;
  basis: "NET" | "GROSS";
  variance: number;
  variancePct: number | null;
  over: boolean;
  under: boolean;
  overrideReason: string | null;
};

export type ThreeWayMatchReport = {
  from: string | null;
  to: string | null;
  partyId: number | null;
  open: boolean;
  tolerancePct: number;
  enforced: boolean;
  truncated: boolean;
  rows: ThreeWayMatchRow[];
  headerBills: HeaderBillRow[];
  totals: {
    lines: number;
    acceptedValue: number;
    billedValue: number;
    unbilledValue: number;
    unbilledLines: number;
    varianceLines: number;
    headerVariances: number;
    onDraftLines: number;
  };
};

const REPORT_CAP = 2000;
const dayStart = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const isoDay = (v: string | null | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);

/**
 * Three-way match register: every accepted GRN line in the period (GRN date) with the PO quantity and
 * rate, the accepted, returned and billed quantities, the matched bill rate and its variance against the
 * PO rate, and what is accepted but not billed yet; plus header-only bills with their value variance.
 * `open` keeps only lines with something unbilled or a rate beyond tolerance (and, without `from`,
 * looks back over every period).
 */
export async function threeWayMatchReport(
  db: DbClient,
  filters: { from?: string | null; to?: string | null; partyId?: number | null; open?: boolean } = {},
): Promise<ThreeWayMatchReport> {
  const controls = await getControls(db);
  const open = Boolean(filters.open);
  let from = isoDay(filters.from);
  const to = isoDay(filters.to) ?? (filters.from || open ? null : todayISO());
  if (!from && !open && !filters.to) from = fyRange(fyOf(new Date(), controls.fyStartMonth), controls.fyStartMonth).from.toISOString().slice(0, 10);
  const dateWhere = from || to
    ? { date: { ...(from ? { gte: dayStart(from) } : {}), ...(to ? { lt: new Date(dayStart(to).getTime() + 86_400_000) } : {}) } }
    : {};
  const lines = await db.grnLine.findMany({
    where: { qtyAccepted: { gt: 0 }, grn: { status: "ACCEPTED", ...(filters.partyId ? { partyId: filters.partyId } : {}), ...dateWhere } },
    orderBy: [{ grn: { date: "desc" } }, { grnId: "desc" }, { id: "asc" }],
    take: REPORT_CAP + 1,
    select: {
      id: true, grnId: true, qty: true, qtyAccepted: true, qtyRejected: true, qtyBilled: true, rate: true,
      grn: { select: { number: true, date: true, partyId: true, party: { select: { name: true } }, po: { select: { id: true, number: true } } } },
      item: { select: { code: true, name: true, uom: { select: { code: true } } } },
      poLine: { select: { qty: true, rate: true, discountPct: true, amount: true } },
      vendorBillLines: {
        where: { bill: { status: NOT_CANCELLED } },
        select: { qty: true, rate: true, amount: true, bill: { select: { id: true, number: true, status: true } } },
      },
    },
  });
  const truncated = lines.length > REPORT_CAP;
  const used = truncated ? lines.slice(0, REPORT_CAP) : lines;
  const grnIds = [...new Set(used.map((l) => l.grnId))];
  const [returned, headerBillsRaw] = await Promise.all([
    returnedByGrnLine(db, grnIds),
    grnIds.length
      ? db.vendorBill.findMany({
        where: { grnId: { in: grnIds }, status: NOT_CANCELLED },
        orderBy: { id: "asc" },
        select: { id: true, number: true, status: true, date: true, grnId: true, subtotal: true, matchOverrideReason: true, party: { select: { name: true } }, grn: { select: { number: true } } },
      })
      : Promise.resolve([]),
  ]);
  const headerByGrn = new Map<number, typeof headerBillsRaw>();
  for (const b of headerBillsRaw) if (b.grnId) headerByGrn.set(b.grnId, [...(headerByGrn.get(b.grnId) ?? []), b]);
  const tol = controls.matchRateTolerancePct;
  const posted = (s: string) => (POSTED_VENDOR_BILL_STATUSES as string[]).includes(s);

  let rows: ThreeWayMatchRow[] = used.map((l) => {
    const accepted = r3(Number(l.qtyAccepted));
    const ret = r3(returned.get(l.id) ?? 0);
    const billed = r3(Number(l.qtyBilled));
    const grnRate = r2(Number(l.rate ?? 0));
    const header = headerByGrn.get(l.grnId) ?? [];
    const postedLines = l.vendorBillLines.filter((v) => posted(v.bill.status));
    const draftLines = l.vendorBillLines.filter((v) => v.bill.status === "DRAFT");
    const postedQty = r3(postedLines.reduce((s, v) => s + Number(v.qty), 0));
    const postedValue = r2(postedLines.reduce((s, v) => s + Number(v.amount), 0));
    const billRate = postedQty > EPS ? r2(postedValue / postedQty) : null;
    const poRate = l.poLine ? r2(poLineNetRate(l.poLine)) : null;
    const refRate = poRate ?? (l.rate === null ? null : grnRate);
    // Judge each posted bill line on its own rate (an average would hide one over-priced bill).
    const maxBillRate = postedLines.length ? Math.max(...postedLines.map((v) => r2(Number(v.rate)))) : null;
    const minBillRate = postedLines.length ? Math.min(...postedLines.map((v) => r2(Number(v.rate)))) : null;
    const check = maxBillRate === null ? null : rateCheck(maxBillRate, refRate, tol);
    const low = minBillRate === null ? null : rateCheck(minBillRate, refRate, tol);
    const billedBy: ThreeWayMatchRow["billedBy"] = l.vendorBillLines.length ? "LINES" : header.length ? "HEADER" : null;
    // A posted header-only bill settles the whole GRN; one still in draft leaves it unbilled.
    const headerPosted = header.some((b) => posted(b.status));
    const unbilled = headerPosted ? 0 : Math.max(0, r3(accepted - ret - billed));
    const bills = new Map<number, { id: number; number: string; status: string }>();
    for (const v of l.vendorBillLines) bills.set(v.bill.id, v.bill);
    for (const b of header) bills.set(b.id, { id: b.id, number: b.number, status: b.status });
    return {
      grnLineId: l.id,
      grnId: l.grnId,
      grnNumber: l.grn.number,
      grnDate: l.grn.date.toISOString().slice(0, 10),
      partyId: l.grn.partyId,
      partyName: l.grn.party.name,
      poId: l.grn.po?.id ?? null,
      poNumber: l.grn.po?.number ?? null,
      itemCode: l.item.code,
      itemName: l.item.name,
      uom: l.item.uom?.code ?? null,
      poQty: l.poLine ? r3(Number(l.poLine.qty)) : null,
      poRate,
      grnRate,
      received: r3(Number(l.qty)),
      accepted,
      rejected: r3(Number(l.qtyRejected)),
      returned: ret,
      billed,
      onDrafts: r3(draftLines.reduce((s, v) => s + Number(v.qty), 0)),
      unbilled,
      acceptedValue: r2(accepted * grnRate),
      unbilledValue: r2(unbilled * grnRate),
      billedValue: billedBy === "LINES" ? postedValue : null,
      billRate,
      maxBillRate,
      refRate,
      rateVariancePct: check?.variancePct ?? null,
      rateOver: check?.over ?? false,
      rateUnder: low?.under ?? false,
      billedBy,
      bills: [...bills.values()],
      state: headerPosted ? "BILLED" : billingState({ accepted, returned: ret, billed }),
    };
  });

  const headerBills: HeaderBillRow[] = [];
  for (const b of headerBillsRaw) {
    if (!b.grnId) continue;
    const v = await grnAcceptedValues(b.grnId, db);
    const check = headerValueCheck(r2(Number(b.subtotal)), v.gross, v.net, tol);
    headerBills.push({
      billId: b.id, billNumber: b.number, status: b.status, date: b.date.toISOString().slice(0, 10), partyName: b.party.name,
      grnId: b.grnId, grnNumber: b.grn?.number ?? "", billValue: check.billValue, grnGross: check.grnGross, grnNet: check.grnNet,
      base: check.base, basis: check.basis, variance: check.variance, variancePct: check.variancePct, over: check.over, under: check.under,
      overrideReason: b.matchOverrideReason,
    });
  }

  let shownHeader = headerBills;
  if (open) {
    rows = rows.filter((r) => r.unbilled > EPS || r.rateOver);
    shownHeader = headerBills.filter((h) => h.over);
  }
  const postedHeaderValue = shownHeader.filter((h) => posted(h.status)).reduce((s, h) => s + h.billValue, 0);
  return {
    from,
    to,
    partyId: filters.partyId ?? null,
    open,
    tolerancePct: tol,
    enforced: controls.enforceThreeWayMatch,
    truncated,
    rows,
    headerBills: shownHeader,
    totals: {
      lines: rows.length,
      acceptedValue: r2(rows.reduce((s, r) => s + r.acceptedValue, 0)),
      billedValue: r2(rows.reduce((s, r) => s + (r.billedValue ?? 0), 0) + postedHeaderValue),
      unbilledValue: r2(rows.reduce((s, r) => s + r.unbilledValue, 0)),
      unbilledLines: rows.filter((r) => r.unbilled > EPS).length,
      varianceLines: rows.filter((r) => r.rateOver).length,
      headerVariances: shownHeader.filter((h) => h.over).length,
      onDraftLines: rows.filter((r) => r.onDrafts > EPS).length,
    },
  };
}

export async function threeWayMatchApi(params: URLSearchParams): Promise<Response> {
  const from = params.get("from");
  const to = params.get("to");
  if ((from && !isoDay(from)) || (to && !isoDay(to))) return bad("from / to must be dates (YYYY-MM-DD)", 400);
  if (from && to && from > to) return bad("from must be on or before to", 400);
  const partyRaw = params.get("partyId");
  const partyId = posInt(partyRaw);
  if (partyRaw && !partyId) return bad("partyId is not valid", 400);
  return ok(await threeWayMatchReport(prisma, { from, to, partyId, open: params.get("open") === "1" }));
}
