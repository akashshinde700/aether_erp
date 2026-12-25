/**
 * Proforma invoices: the pure rules shared by the API (src/server/api/proforma.ts), the form and
 * the pages. Client-safe (no Prisma): money maths, the status machine, validity and advances.
 *
 * A proforma is a priced, GST-computed offer sent before the sale (advance request, customer
 * approval, LC paperwork). It posts nothing: no stock, no journal, no GST liability. Its header
 * GST is computed exactly like the tax invoice it becomes (src/lib/tax.ts computeTaxTotals on the
 * line taxable values), so converting it produces an invoice with the same totals.
 */
import { fmtDate } from "@/lib/format";

export const PROFORMA_STATUSES = ["DRAFT", "SENT", "ACCEPTED", "CONVERTED", "CANCELLED"] as const;
export type ProformaStatusKey = (typeof PROFORMA_STATUSES)[number];
/** EXPIRED is derived: a draft or sent proforma whose validity date has passed. */
export type ProformaDisplayStatus = ProformaStatusKey | "EXPIRED";

export const PROFORMA_STATUS_LABELS: Record<ProformaDisplayStatus, string> = {
  DRAFT: "Draft",
  SENT: "Sent",
  ACCEPTED: "Accepted",
  CONVERTED: "Converted",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
};

export const PROFORMA_STEPS = [
  { key: "DRAFT", label: "Draft" },
  { key: "SENT", label: "Sent to customer" },
  { key: "ACCEPTED", label: "Accepted" },
  { key: "CONVERTED", label: "Tax invoice" },
] as const;

export const DEFAULT_VALIDITY_DAYS = 15;
export const MAX_VALIDITY_DAYS = 366;
export const MAX_LINES = 200;
export const CANCEL_REASON_MIN = 3;
/** Statuses whose header and lines may still change. */
export const EDITABLE_STATUSES: readonly ProformaStatusKey[] = ["DRAFT", "SENT"];

export const DEFAULT_TERMS = [
  "1. Prices are as stated above; GST is charged as shown.",
  "2. The order is confirmed on receipt of the advance requested above.",
  "3. Delivery within the agreed lead time from the date the advance is received.",
  "4. This proforma is not a tax invoice; the tax invoice is issued at the time of supply.",
].join("\n");

export function defaultPaymentInstructions(companyName: string | null | undefined): string {
  const payee = companyName?.trim() || "the company";
  return `Pay by NEFT / RTGS / IMPS / UPI in favour of ${payee}. Please quote the proforma number as the payment reference.`;
}

export const r2 = (n: number) => Math.round(n * 100) / 100;
export const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** Discount percentages keep 4 decimals (a quotation discount spread over the lines). */
export const r4 = (n: number) => Math.round(n * 10000) / 10000;

/**
 * A rate in whole paise (at most 2 decimals). The tax invoice a proforma becomes stores its line
 * rates to the paisa, so a finer proforma rate could not be carried over.
 */
export function isPaisaRate(n: number): boolean {
  return Number.isFinite(n) && Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
}

const finite = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/* ───────── dates ───────── */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Calendar day (YYYY-MM-DD) of a stored date-only value (UTC midnight of the IST day), or "". */
export function isoDay(d: Date | string | null | undefined): string {
  if (!d) return "";
  if (typeof d === "string" && ISO_DAY.test(d)) return d;
  const dt = typeof d === "string" ? new Date(d) : d;
  return Number.isNaN(dt.getTime()) ? "" : dt.toISOString().slice(0, 10);
}

export function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `fromISO` to `toISO` (negative when `toISO` is earlier). */
export function daysBetweenISO(fromISO: string, toISO: string): number {
  return Math.round((Date.parse(`${toISO}T00:00:00.000Z`) - Date.parse(`${fromISO}T00:00:00.000Z`)) / 86_400_000);
}

/* ───────── status machine ───────── */

export type ProformaState = {
  status: string;
  validUntil: Date | string | null;
  invoiceId?: number | null;
  /** Status of the linked tax invoice, when it is known. */
  invoiceStatus?: string | null;
  /**
   * Advances recorded against the proforma, of any status: even a cancelled advance keeps the
   * proforma from being deleted (its history would lose the document it was received against).
   */
  advanceCount?: number;
};

/** Offer validity applies to drafts and sent proformas; an accepted one is a firm price. */
export function isProformaExpired(p: Pick<ProformaState, "status" | "validUntil">, today: string): boolean {
  if (p.status !== "DRAFT" && p.status !== "SENT") return false;
  const until = isoDay(p.validUntil);
  return Boolean(until) && until < today;
}

export function displayStatus(p: Pick<ProformaState, "status" | "validUntil">, today: string): ProformaDisplayStatus {
  if (isProformaExpired(p, today)) return "EXPIRED";
  return (PROFORMA_STATUSES as readonly string[]).includes(p.status) ? (p.status as ProformaStatusKey) : "DRAFT";
}

/** A converted proforma whose tax invoice was deleted or cancelled can be converted (or cancelled) again. */
export function invoiceLinkBroken(p: ProformaState): boolean {
  return p.status === "CONVERTED" && (!p.invoiceId || p.invoiceStatus === "CANCELLED");
}

export type ProformaAction = "edit" | "send" | "accept" | "convert" | "cancel" | "delete";

/**
 * Why `action` is not allowed on the proforma right now, or null when it is. The API answers with
 * this message (409) and the pages use it to show only the allowed actions.
 */
export function actionBlocker(action: ProformaAction, p: ProformaState, today: string): string | null {
  const status = p.status;
  const label = (PROFORMA_STATUS_LABELS as Record<string, string>)[status]?.toLowerCase() ?? status.toLowerCase();
  const expired = isProformaExpired(p, today);
  const until = fmtDate(p.validUntil);
  switch (action) {
    case "edit":
      return EDITABLE_STATUSES.includes(status as ProformaStatusKey)
        ? null
        : `Only a draft or sent proforma can be edited — this one is ${label}`;
    case "send":
      if (status !== "DRAFT") return `Only a draft proforma can be marked as sent — this one is ${label}`;
      if (expired) return `The validity ended on ${until} — edit the proforma and extend “Valid until” before sending it`;
      return null;
    case "accept":
      if (status === "DRAFT") return "Mark the proforma as sent before recording the customer's acceptance";
      if (status !== "SENT") return `Only a sent proforma can be accepted — this one is ${label}`;
      if (expired) return `This proforma expired on ${until} — edit it to extend the validity, then record the acceptance`;
      return null;
    case "convert":
      if (status === "ACCEPTED") return p.invoiceId ? "This proforma is already linked to a tax invoice" : null;
      if (invoiceLinkBroken(p)) return null;
      if (status === "DRAFT" || status === "SENT") return "Record the customer's acceptance before converting the proforma into a tax invoice";
      if (status === "CONVERTED") return "This proforma has already been converted into a tax invoice";
      return "A cancelled proforma cannot be converted";
    case "cancel":
      if (status === "DRAFT" || status === "SENT" || status === "ACCEPTED" || invoiceLinkBroken(p)) return null;
      if (status === "CONVERTED") return "A converted proforma cannot be cancelled — its tax invoice is the live document now";
      return "This proforma is already cancelled";
    case "delete":
      if (status !== "DRAFT") return `Only a draft can be deleted — cancel this ${label} proforma instead so the record is kept`;
      if ((p.advanceCount ?? 0) > 0) return "Advances are recorded against this proforma — cancel it instead of deleting it";
      return null;
  }
}

/* ───────── GST and totals ───────── */

/** Supply type from the place of supply (party state when not chosen) vs the company's state. */
export function isInterState(placeOfSupply: number | null | undefined, companyState: number): boolean {
  return (placeOfSupply ?? companyState) !== companyState;
}

/**
 * The tax invoice takes its CGST+SGST / IGST split from the customer's state (src/lib/tax.ts
 * computeTotals). A place of supply on the other side of that line would give the proforma a
 * different GST split than the invoice it converts into, so it is refused.
 */
export function taxZoneError(
  placeOfSupply: number | null | undefined,
  partyState: number | null | undefined,
  companyState: number,
  stateLabel: (code: number | null | undefined) => string = (c) => (c ? String(c).padStart(2, "0") : "-"),
): string | null {
  const invoiceInter = isInterState(partyState ?? null, companyState);
  const proformaInter = isInterState(placeOfSupply ?? partyState ?? null, companyState);
  if (invoiceInter === proformaInter) return null;
  const home = stateLabel(companyState);
  return invoiceInter
    ? `The customer is registered outside ${home}, so its tax invoice is an inter-state supply (IGST) — the place of supply cannot be ${home}`
    : `The customer is registered in ${home}, so its tax invoice charges CGST + SGST — choose ${home} as the place of supply, or bill the customer's registration in the other state`;
}

export type CalcLine = { qty: number | string; rate: number | string; discountPct?: number | string | null; gstRate: number | string };
export type CalcLineResult = {
  gross: number; discount: number; taxableValue: number; gstRate: number;
  cgst: number; sgst: number; igst: number; lineTotal: number;
};
export type ProformaTotals = {
  lines: CalcLineResult[];
  /** Σ qty × rate, before discount. */
  subtotal: number;
  discountTotal: number;
  /** subtotal − discountTotal = Σ line taxable values. */
  taxable: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  taxTotal: number;
  roundOff: number;
  total: number;
};

/**
 * Split a rounded header amount over the lines so the line values add up to it exactly
 * (largest-remainder rounding of the unrounded per-line amounts).
 */
function allocate(raw: number[], total: number): number[] {
  const cents = raw.map((v) => Math.round(v * 100));
  let diff = Math.round(total * 100) - cents.reduce((s, c) => s + c, 0);
  if (diff !== 0 && cents.length) {
    const step = diff > 0 ? 1 : -1;
    // Lines whose rounding moved furthest away from the needed direction take the cents first.
    const order = raw
      .map((v, i) => ({ i, err: v * 100 - cents[i], weight: Math.abs(v) }))
      .filter((o) => o.weight > 0)
      .sort((a, b) => (step > 0 ? b.err - a.err : a.err - b.err) || b.weight - a.weight);
    const pool = order.length ? order : raw.map((_, i) => ({ i, err: 0, weight: 0 }));
    for (let k = 0; diff !== 0 && k < pool.length * 4; k++) {
      cents[pool[k % pool.length].i] += step;
      diff -= step;
    }
  }
  return cents.map((c) => c / 100);
}

/**
 * Line and header amounts of a proforma.
 *  - line: gross = qty × rate, discount = gross × discount %, taxable = gross − discount (each to the paisa);
 *  - header GST: exactly lib/tax.ts computeTaxTotals over the line taxable values (what the tax invoice
 *    computes), intra-state as CGST + SGST halves, inter-state as IGST;
 *  - the line GST amounts are that header split, allocated so they add up to it;
 *  - round off: to the nearest rupee when `roundToRupee`, else none.
 */
export function computeProformaTotals(lines: CalcLine[], interState: boolean, roundToRupee = true): ProformaTotals {
  const rows = lines.map((l) => {
    // Quantities to 3 decimals, as stored (the form preview then matches the saved proforma).
    const qty = r3(finite(l.qty));
    const rate = finite(l.rate);
    const pct = clamp(finite(l.discountPct ?? 0), 0, 100);
    const gstRate = clamp(finite(l.gstRate), 0, 100);
    const gross = r2(qty * rate);
    const discount = r2((gross * pct) / 100);
    const taxableValue = r2(gross - discount);
    return { gross, discount, taxableValue, gstRate };
  });
  const subtotal = r2(rows.reduce((s, l) => s + l.gross, 0));
  const discountTotal = r2(rows.reduce((s, l) => s + l.discount, 0));
  // Same summation order and operations as computeTaxTotals(…, discount = 0).
  const taxable = r2(rows.reduce((s, l) => s + Number(l.taxableValue || 0), 0));
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  const rawHalf: number[] = [];
  const rawIgst: number[] = [];
  for (const l of rows) {
    const base = Math.max(0, l.taxableValue);
    const tax = (base * l.gstRate) / 100;
    if (!interState) {
      cgst += tax / 2;
      sgst += tax / 2;
      rawHalf.push(tax / 2);
      rawIgst.push(0);
    } else {
      igst += tax;
      rawHalf.push(0);
      rawIgst.push(tax);
    }
  }
  const cgstTotal = r2(cgst);
  const sgstTotal = r2(sgst);
  const igstTotal = r2(igst);
  const lineCgst = interState ? rows.map(() => 0) : allocate(rawHalf, cgstTotal);
  const lineSgst = interState ? rows.map(() => 0) : allocate(rawHalf, sgstTotal);
  const lineIgst = interState ? allocate(rawIgst, igstTotal) : rows.map(() => 0);
  const rawTotal = r2(taxable + cgstTotal + sgstTotal + igstTotal);
  const roundOff = roundToRupee ? r2(Math.round(rawTotal) - rawTotal) : 0;
  const total = r2(rawTotal + roundOff);
  return {
    lines: rows.map((l, i) => ({
      gross: l.gross,
      discount: l.discount,
      taxableValue: l.taxableValue,
      gstRate: l.gstRate,
      cgst: lineCgst[i],
      sgst: lineSgst[i],
      igst: lineIgst[i],
      lineTotal: r2(l.taxableValue + lineCgst[i] + lineSgst[i] + lineIgst[i]),
    })),
    subtotal,
    discountTotal,
    taxable,
    cgstTotal,
    sgstTotal,
    igstTotal,
    taxTotal: r2(cgstTotal + sgstTotal + igstTotal),
    roundOff,
    total,
  };
}

/** Percentage that spreads a header discount evenly over the lines (quotation / sales-order prefill). */
export function headerDiscountPct(discount: number, gross: number): number {
  if (!(discount > 0) || !(gross > 0)) return 0;
  return clamp(r4((discount / gross) * 100), 0, 100);
}

/* ───────── advances ───────── */

/** Requested advance in rupees: a percentage of the total wins over a fixed amount. */
export function advanceRequestedAmount(total: number, pct: number | null | undefined, amount: number | null | undefined): number | null {
  if (pct !== null && pct !== undefined && Number.isFinite(pct) && pct > 0) return r2((total * pct) / 100);
  if (amount !== null && amount !== undefined && Number.isFinite(amount) && amount > 0) return r2(amount);
  return null;
}

/** GST rate-wise summary (print and detail): taxable and tax per rate. */
export function taxByRate(lines: { gstRate: number; taxableValue: number; cgst: number; sgst: number; igst: number }[]) {
  const map = new Map<number, { rate: number; taxable: number; cgst: number; sgst: number; igst: number }>();
  for (const l of lines) {
    const g = map.get(l.gstRate) ?? { rate: l.gstRate, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
    g.taxable = r2(g.taxable + l.taxableValue);
    g.cgst = r2(g.cgst + l.cgst);
    g.sgst = r2(g.sgst + l.sgst);
    g.igst = r2(g.igst + l.igst);
    map.set(l.gstRate, g);
  }
  return [...map.values()].sort((a, b) => a.rate - b.rate);
}

/** HSN-wise summary (print): quantity, taxable and tax per HSN / SAC code. */
export function taxByHsn(lines: { hsnCode: string | null; qty: number; gstRate: number; taxableValue: number; cgst: number; sgst: number; igst: number }[]) {
  const map = new Map<string, { hsn: string; qty: number; gstRate: number; taxable: number; tax: number }>();
  for (const l of lines) {
    const hsn = l.hsnCode || "-";
    const key = `${hsn}|${l.gstRate}`;
    const g = map.get(key) ?? { hsn, qty: 0, gstRate: l.gstRate, taxable: 0, tax: 0 };
    g.qty = r3(g.qty + l.qty);
    g.taxable = r2(g.taxable + l.taxableValue);
    g.tax = r2(g.tax + l.cgst + l.sgst + l.igst);
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => a.hsn.localeCompare(b.hsn) || a.gstRate - b.gstRate);
}
