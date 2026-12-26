import type { VendorBillStatus } from "@prisma/client";
import { fmtMoney } from "./format";

/**
 * Round 6: the "PO rate" of the three-way match is the PO line's net rate — after the line discount and
 * its share of the header discount (lib/purchaseOrder.ts), the same rate a GRN defaults to.
 */
export { poLineNetRate } from "./purchaseOrder";

/*
 * Vendor-bill statuses, outstanding and the three-way match (PO ↔ GRN ↔ bill) arithmetic.
 * Pure and client-safe (no Prisma client, no server imports): the bill form previews the same
 * match the server enforces (src/server/api/apMatch.ts, round 3 · B3 apMatch).
 */

export const POSTED_VENDOR_BILL_STATUSES: VendorBillStatus[] = [
  "POSTED", "PARTIALLY_PAID", "PAID", "PARTIALLY_RETURNED", "RETURNED",
];
export const OPEN_VENDOR_BILL_STATUSES: VendorBillStatus[] = [
  "POSTED", "PARTIALLY_PAID", "PARTIALLY_RETURNED",
];
/** Bills that are alive (draft or posted): they hold GRN quantities and the supplier invoice number. */
export const LIVE_VENDOR_BILL_STATUSES: VendorBillStatus[] = ["DRAFT", ...POSTED_VENDOR_BILL_STATUSES];

export function vendorBillOutstanding(bill: {
  total: number | string | { toString(): string };
  amountPaid: number | string | { toString(): string };
  amountReturned: number | string | { toString(): string };
}): number {
  return Math.max(0, Math.round((Number(bill.total) - Number(bill.amountPaid) - Number(bill.amountReturned)) * 100) / 100);
}

/* ───────── supplier invoice number ───────── */

export const SUPPLIER_INVOICE_NO_MAX = 60;
/** Shortest accepted three-way-match override reason (ReasonDialog's default minLength). */
export const MATCH_OVERRIDE_MIN = 3;
export const MATCH_OVERRIDE_MAX = 500;

/**
 * Key of the supplier-invoice duplicate guard while the bill is live: "partyId|UPPER(invoiceNo)"
 * (the same normalisation as the GRN supplier-document key). Cleared when the bill is cancelled.
 */
export function supplierInvoiceKey(partyId: number, invoiceNo: string): string {
  return `${partyId}|${invoiceNo.trim().toUpperCase()}`;
}

/* ───────── quantities ───────── */

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const EPS = 0.0005;

/** What is still billable on a GRN line: accepted − returned − already billed (− held on other draft bills). */
export function billableQty(l: { accepted: number; returned: number; billed: number; onDrafts?: number }): number {
  return Math.max(0, r3(l.accepted - l.returned - l.billed - (l.onDrafts ?? 0)));
}

export type BillingState = "UNBILLED" | "PARTLY_BILLED" | "BILLED" | "NOTHING_TO_BILL";

export const BILLING_STATE_LABELS: Record<BillingState, string> = {
  UNBILLED: "Unbilled",
  PARTLY_BILLED: "Partly billed",
  BILLED: "Billed",
  NOTHING_TO_BILL: "Nothing to bill",
};

/**
 * Billing state of a GRN line. Billed above accepted − returned is still BILLED: a header-only bill
 * claims every accepted unit (its returns are reconciled on the bill), and goods can be returned
 * after they were billed (a debit-note case, not over-billing — the caps prevent that).
 */
export function billingState(l: { accepted: number; returned: number; billed: number }): BillingState {
  const kept = r3(l.accepted - l.returned);
  if (l.billed <= EPS) return kept > EPS ? "UNBILLED" : "NOTHING_TO_BILL";
  return l.billed >= kept - EPS ? "BILLED" : "PARTLY_BILLED";
}

/** A GRN line that can still be billed (GET /vendor-bills/billable-lines, the bill form). */
export type BillableGrnLine = {
  grnLineId: number;
  grnId: number;
  grnNumber: string;
  /** GRN date, YYYY-MM-DD. */
  grnDate: string;
  partyId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  accepted: number;
  returned: number;
  billed: number;
  onDrafts: number;
  billable: number;
  /** Rate the GRN valued the receipt at (GRN Clearing is credited at this rate). */
  grnRate: number;
  /** PO line net rate (after discounts), when the receipt is against a PO line. */
  poRate: number | null;
  poNumber: string | null;
  /**
   * The rate the three-way match compares the bill rate with, exactly as posting does: the PO rate,
   * else the GRN line rate; null when the receipt carries no rate at all (nothing to compare).
   */
  refRate: number | null;
  refSource: "PO" | "GRN" | null;
  /** GST rate snapshot of the GRN line, else the item's GST rate. */
  gstRate: number;
};

/* ───────── three-way match ───────── */

export type RateCheck = {
  billRate: number;
  /** PO rate (or the GRN rate for receipts without a PO line); null = nothing to compare with. */
  refRate: number | null;
  /** (bill − reference) / reference × 100, rounded to 2 decimals; null when the reference is 0 or unknown. */
  variancePct: number | null;
  /** Bill rate above the reference by more than the tolerance (blocking under enforceThreeWayMatch). */
  over: boolean;
  /** Bill rate below the reference (informational: in the company's favour). */
  under: boolean;
};

/**
 * Line rate check. Company.matchRateTolerancePct is the allowed bill-rate excess over the PO rate,
 * so only a higher bill rate beyond the tolerance blocks; a lower one is a warning.
 */
export function rateCheck(billRate: number, refRate: number | null | undefined, tolerancePct: number): RateCheck {
  const tol = Math.max(0, Number(tolerancePct) || 0);
  if (refRate === null || refRate === undefined || !Number.isFinite(refRate)) {
    return { billRate, refRate: null, variancePct: null, over: false, under: false };
  }
  if (refRate <= 0) return { billRate, refRate, variancePct: null, over: billRate > 0.005, under: false };
  const variancePct = r2(((billRate - refRate) / refRate) * 100);
  return {
    billRate,
    refRate,
    variancePct,
    over: billRate > refRate * (1 + tol / 100) + 0.005,
    under: billRate < refRate - 0.005,
  };
}

export type ValueCheck = {
  billValue: number;
  grnGross: number;
  grnNet: number;
  /** The GRN value compared with: the net accepted value, or the gross one when the vendor billed before netting returns. */
  base: number;
  basis: "NET" | "GROSS";
  variance: number;
  variancePct: number | null;
  over: boolean;
  under: boolean;
  /** The GRN carries no value (rate-less legacy receipt): nothing to match against. */
  noValue: boolean;
};

/**
 * Header-only bill check: bill subtotal against the GRN accepted value. With purchase returns processed
 * before billing the vendor may bill net of them or gross (the posting then reconciles the returns), so
 * the closer of the two values is the base, exactly as vendor-bill posting decides "billed gross".
 */
export function headerValueCheck(billValue: number, grnGross: number, grnNet: number, tolerancePct: number): ValueCheck {
  const tol = Math.max(0, Number(tolerancePct) || 0);
  const gross = r2(grnGross);
  const net = r2(grnNet);
  const billedGross = Math.abs(billValue - gross) <= Math.abs(billValue - net);
  const base = gross !== net && billedGross ? gross : net;
  const basis: "NET" | "GROSS" = gross !== net && billedGross ? "GROSS" : "NET";
  const variance = r2(billValue - base);
  if (base <= 0) {
    return { billValue, grnGross: gross, grnNet: net, base, basis, variance, variancePct: null, over: false, under: false, noValue: true };
  }
  return {
    billValue,
    grnGross: gross,
    grnNet: net,
    base,
    basis,
    variance,
    variancePct: r2((variance / base) * 100),
    over: billValue > base * (1 + tol / 100) + 0.005,
    under: billValue < base - 0.005,
    noValue: false,
  };
}

export type MatchLineInput = {
  /** Position on the bill (0-based), for messages. */
  index: number;
  grnLineId: number;
  grnNumber: string;
  itemCode: string;
  qty: number;
  billRate: number;
  /** PO line net-rate snapshot (VendorBillLine.poRate), else the GRN line rate. */
  refRate: number | null;
  refSource: "PO" | "GRN" | null;
  gstRate?: number | null;
  /** GST rate captured on the GRN line, when known. */
  grnGstRate?: number | null;
};

export type MatchLineResult = MatchLineInput & RateCheck & { gstMismatch: boolean };

export type MatchHeaderInput = { grnId: number; grnNumber: string; billValue: number; grnGross: number; grnNet: number };
export type MatchHeaderResult = MatchHeaderInput & ValueCheck;

export type BillMatch = {
  /** LINES = matched to GRN lines, HEADER = header-only GRN link, DIRECT = no GRN (services, expenses). */
  kind: "LINES" | "HEADER" | "DIRECT";
  /** Company.enforceThreeWayMatch: variances beyond tolerance block posting. */
  enforced: boolean;
  tolerancePct: number;
  lines: MatchLineResult[];
  header: MatchHeaderResult | null;
  /** Some variance exceeds the tolerance (posting is blocked when enforced, unless overridden). */
  over: boolean;
  /** The variances beyond tolerance, in words. */
  messages: string[];
  /** Non-blocking notes: billed below the PO rate or GRN value, GST rate differs from the GRN, … */
  warnings: string[];
};

const pctText = (n: number | null) => (n === null ? "" : `${Math.abs(n).toFixed(2).replace(/\.00$/, "")}%`);

/** Evaluate the three-way match of a bill (pure; the server and the bill form share it). */
export function evaluateMatch(input: {
  lines: MatchLineInput[];
  header: MatchHeaderInput | null;
  tolerancePct: number;
  enforced: boolean;
}): BillMatch {
  const tol = Math.max(0, Number(input.tolerancePct) || 0);
  const messages: string[] = [];
  const warnings: string[] = [];
  const lines: MatchLineResult[] = input.lines.map((l) => {
    const check = rateCheck(l.billRate, l.refRate, tol);
    const gstMismatch = l.gstRate !== undefined && l.gstRate !== null && l.grnGstRate !== undefined && l.grnGstRate !== null
      && Math.abs(Number(l.gstRate) - Number(l.grnGstRate)) > 0.001;
    const tag = `Line ${l.index + 1} (${l.itemCode}, ${l.grnNumber})`;
    const ref = l.refSource === "GRN" ? "GRN" : "PO";
    if (check.over) {
      messages.push(check.variancePct === null
        ? `${tag}: billed at ${fmtMoney(l.billRate)} against a ${ref} rate of ${fmtMoney(check.refRate ?? 0)}`
        : `${tag}: bill rate ${fmtMoney(l.billRate)} is ${pctText(check.variancePct)} above the ${ref} rate ${fmtMoney(check.refRate ?? 0)} (tolerance ${tol}%)`);
    } else if (check.under) {
      warnings.push(`${tag}: bill rate ${fmtMoney(l.billRate)} is ${pctText(check.variancePct)} below the ${ref} rate ${fmtMoney(check.refRate ?? 0)}`);
    }
    if (gstMismatch) warnings.push(`${tag}: GST ${Number(l.gstRate)}% differs from the ${Number(l.grnGstRate)}% on the GRN`);
    return { ...l, ...check, gstMismatch };
  });
  let header: MatchHeaderResult | null = null;
  if (input.header) {
    const h = input.header;
    const check = headerValueCheck(h.billValue, h.grnGross, h.grnNet, tol);
    header = { ...h, ...check };
    const basisText = check.basis === "GROSS" ? "gross accepted value (before returns)" : "accepted value";
    if (check.noValue) {
      warnings.push(`${h.grnNumber} carries no rates, so the bill cannot be matched to its value`);
    } else if (check.over) {
      messages.push(`Bill value ${fmtMoney(h.billValue)} is ${pctText(check.variancePct)} above the ${h.grnNumber} ${basisText} ${fmtMoney(check.base)} (tolerance ${tol}%)`);
    } else if (check.under) {
      warnings.push(`Bill value ${fmtMoney(h.billValue)} is ${fmtMoney(Math.abs(check.variance))} below the ${h.grnNumber} ${basisText} ${fmtMoney(check.base)}; posting clears the GRN in full and credits the difference to purchases`);
    }
  }
  const kind: BillMatch["kind"] = lines.length ? "LINES" : header ? "HEADER" : "DIRECT";
  return { kind, enforced: input.enforced, tolerancePct: tol, lines, header, over: messages.length > 0, messages, warnings };
}

/** The sentence a blocked posting returns (409, code MATCH_VARIANCE). */
export function matchBlockedMessage(match: BillMatch): string {
  return `Three-way match failed: ${match.messages.join("; ")}. A manager or a holder of the Approve purchase orders right can post it with an override reason.`;
}
