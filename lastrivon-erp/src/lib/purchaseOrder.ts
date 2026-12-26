/**
 * Round 6 · purchase-order arithmetic. Pure and client-safe (no database or server imports): the API
 * (src/server/api/purchaseFlow.ts), PurchaseOrderForm, the PO detail / print pages, the GRN rate
 * default (grnFlow.ts) and the vendor-bill three-way match (apMatch.ts, lib/vendorBill.ts) share it.
 *
 *   gross         = qty × rate                                             (r2)
 *   line net      = qty × rate × (1 − discountPct / 100)                   (r2)
 *   header share  = the header discount spread over the line nets pro rata, the rounding residual on
 *                   the last positive line — the same approach as lib/tax.ts computeTaxTotals (sales)
 *   taxable       = line net − header share         (stored as PurchaseOrderLine.amount)
 *   net rate      = taxable ÷ qty                   (GRN default rate, three-way-match PO rate)
 *   charges       = freight and P&F, each with its own GST rate; never discounted
 *   GST           = Σ taxable × GST % + freight × freight GST % + P&F × P&F GST %, rounded once;
 *                   intra-state → CGST = half (r2), SGST = the rest; inter-state → IGST
 *   total         = taxable + freight + P&F + GST
 *
 * Intra-state: the supplier's state equals the delivery state (the ship-to state when one is given,
 * else the company's). A PO without discounts or charges keeps the round-1 numbers exactly.
 */

/** GST rates offered for PO lines and charges (the form's dropdown; an item's own master rate is added to it). */
export const PO_GST_RATES = [0, 5, 12, 18, 28] as const;
/** Default GST rate of freight and P&F (PurchaseOrder.freightGstRate / pnfGstRate). */
export const DEFAULT_CHARGE_GST_RATE = 18;

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const EPS = 0.0005;

/** One of PO_GST_RATES (charges must use one; lines may also keep their item's master rate). */
export function isStandardPoGstRate(rate: number): boolean {
  return (PO_GST_RATES as readonly number[]).some((r) => Math.abs(r - rate) < 1e-9);
}

export type PoCalcLine = { qty: number; rate: number; discountPct?: number | null; gstRate: number };

export type PoCalcInput = {
  lines: PoCalcLine[];
  /** Header discount (₹), deducted before GST and spread over the lines. */
  discount?: number | null;
  freight?: number | null;
  freightGstRate?: number | null;
  pnf?: number | null;
  pnfGstRate?: number | null;
  intraState: boolean;
};

export type PoCalcLineResult = {
  /** qty × rate. */
  gross: number;
  /** gross − net (the line discount in ₹). */
  lineDiscount: number;
  /** After the line discount. */
  net: number;
  /** This line's share of the header discount. */
  headerShare: number;
  /** net − header share: the GST base (PurchaseOrderLine.amount). */
  taxable: number;
  /** taxable × GST % (unrounded total is rounded once at the PO level). */
  gst: number;
  /** taxable ÷ qty: the per-unit rate a GRN values the receipt at. */
  netRate: number;
};

export type PoTotals = {
  lines: PoCalcLineResult[];
  /** Σ gross (before any discount): PurchaseOrder.subtotal. */
  subtotal: number;
  /** Σ line discounts (₹). */
  lineDiscount: number;
  /** The header discount actually applied (0 … Σ line nets): PurchaseOrder.discount. */
  discount: number;
  /** Σ taxable. */
  taxable: number;
  freight: number;
  freightGstRate: number;
  pnf: number;
  pnfGstRate: number;
  cgst: number;
  sgst: number;
  igst: number;
  /** cgst + sgst + igst: PurchaseOrder.gstTotal. */
  gstTotal: number;
  total: number;
};

const nonNeg = (v: number | null | undefined) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
const pct = (v: number | null | undefined) => Math.min(100, nonNeg(v));

/** Net line amount after the line discount: qty × rate × (1 − d/100), rounded to paise. */
export function lineNetAmount(qty: number, rate: number, discountPct = 0): number {
  const d = pct(discountPct);
  return d > 0 ? r2(qty * rate * (1 - d / 100)) : r2(qty * rate);
}

/** The PO totals (see the file header). */
export function computePoTotals(input: PoCalcInput): PoTotals {
  const base = input.lines.map((l) => {
    const qty = r3(nonNeg(l.qty));
    const rate = r2(nonNeg(l.rate));
    const d = pct(l.discountPct);
    const gross = r2(qty * rate);
    const net = d > 0 ? r2(qty * rate * (1 - d / 100)) : gross;
    return { qty, rate, d, gross, net, gstRate: nonNeg(l.gstRate) };
  });
  const subtotal = r2(base.reduce((s, l) => s + l.gross, 0));
  const netSum = r2(base.reduce((s, l) => s + l.net, 0));
  const discount = r2(Math.min(nonNeg(input.discount), Math.max(netSum, 0)));
  const lastPositive = base.reduce((idx, l, i) => (l.net > 0 ? i : idx), -1);

  let remaining = discount;
  let taxSum = 0;
  const lines: PoCalcLineResult[] = base.map((l, i) => {
    let share = 0;
    if (netSum > 0 && discount > 0 && l.net > 0) {
      share = i === lastPositive ? r2(remaining) : r2((l.net / netSum) * discount);
      remaining = r2(remaining - share);
    }
    const taxable = r2(Math.max(0, l.net - share));
    const gst = (taxable * l.gstRate) / 100;
    taxSum += gst;
    let netRate: number;
    if (share === 0) netRate = l.d > 0 ? r4(l.rate * (1 - l.d / 100)) : l.rate;
    else netRate = l.qty > EPS ? r4(taxable / l.qty) : 0;
    return { gross: l.gross, lineDiscount: r2(l.gross - l.net), net: l.net, headerShare: share, taxable, gst: r2(gst), netRate };
  });

  const freight = r2(nonNeg(input.freight));
  const pnf = r2(nonNeg(input.pnf));
  const freightGstRate = input.freightGstRate === null || input.freightGstRate === undefined ? DEFAULT_CHARGE_GST_RATE : nonNeg(input.freightGstRate);
  const pnfGstRate = input.pnfGstRate === null || input.pnfGstRate === undefined ? DEFAULT_CHARGE_GST_RATE : nonNeg(input.pnfGstRate);
  taxSum += (freight * freightGstRate) / 100 + (pnf * pnfGstRate) / 100;

  const gstTotal = r2(taxSum);
  const cgst = input.intraState ? r2(gstTotal / 2) : 0;
  const sgst = input.intraState ? r2(gstTotal - cgst) : 0;
  const igst = input.intraState ? 0 : gstTotal;
  const taxable = r2(lines.reduce((s, l) => s + l.taxable, 0));
  return {
    lines,
    subtotal,
    lineDiscount: r2(subtotal - netSum),
    discount,
    taxable,
    freight,
    freightGstRate,
    pnf,
    pnfGstRate,
    cgst,
    sgst,
    igst,
    gstTotal,
    total: r2(taxable + freight + pnf + gstTotal),
  };
}

/** CGST + SGST when the supplier and the delivery place are in the same state (null states count as the company's). */
export function poIntraState(supplierState: number | null | undefined, shipToState: number | null | undefined, companyState: number): boolean {
  return (supplierState ?? companyState) === (shipToState ?? companyState);
}

type DecimalLike = number | string | { toString(): string } | null | undefined;

/**
 * Net rate per unit of a stored PO line: PurchaseOrderLine.amount (the taxable value, after the line
 * discount and its share of the header discount) ÷ qty. A line without discounts (or a legacy line
 * whose amount was never stored) returns its rate unchanged, so round-1..5 receipts value exactly as before.
 */
export function poLineNetRate(line: { qty: DecimalLike; rate: DecimalLike; discountPct?: DecimalLike; amount?: DecimalLike }): number {
  const qty = Number(line.qty ?? 0);
  const rate = Number(line.rate ?? 0);
  const d = pct(Number(line.discountPct ?? 0));
  const afterLine = d > 0 ? r4(rate * (1 - d / 100)) : rate;
  const amount = Number(line.amount ?? 0);
  if (!(qty > EPS) || !Number.isFinite(amount)) return afterLine;
  const lineNet = lineNetAmount(qty, rate, d);
  // No header share (or an amount never stored): the per-unit rate after the line discount.
  if (Math.abs(amount - lineNet) < 0.005 || (amount <= 0 && lineNet > 0)) return afterLine;
  return r4(amount / qty);
}

/** Receipt status of an approved PO from its lines (the rule grnFlow uses after a GRN is accepted). */
export function poReceiptStatus(lines: { qty: DecimalLike; qtyReceived: DecimalLike }[]): "APPROVED" | "PARTIALLY_RECEIVED" | "RECEIVED" {
  if (lines.length && lines.every((l) => Number(l.qtyReceived ?? 0) >= Number(l.qty ?? 0) - EPS)) return "RECEIVED";
  return lines.some((l) => Number(l.qtyReceived ?? 0) > 0) ? "PARTIALLY_RECEIVED" : "APPROVED";
}
