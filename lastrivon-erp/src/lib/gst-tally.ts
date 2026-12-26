import { isIP } from "node:net";
import { FREIGHT_SAC, PACKING_SAC, chargeTax, storedTaxMode } from "./salesPricing";

/**
 * Pure GST & Tally helpers shared by API report routes and unit tests.
 */
export const r2 = (x: number) => Math.round(x * 100) / 100;
export const r3 = (x: number) => Math.round(x * 1000) / 1000;

export const xmlEscape = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

export const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function isIsoDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const ddmmyyyy = (d: Date) =>
  `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;

export const tally8 = (d: Date) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;

export function periodBounds(period: string | null): { start: Date; end: Date; fp: string } {
  const s = String(period ?? "").trim();
  let mm = 0;
  let yy = 0;
  let m = /^(\d{2})(\d{4})$/.exec(s);
  if (m) {
    mm = +m[1];
    yy = +m[2];
  } else {
    m = /^(\d{4})-(\d{2})$/.exec(s);
    if (m) {
      yy = +m[1];
      mm = +m[2];
    }
  }
  if (mm < 1 || mm > 12) {
    const now = new Date();
    mm = now.getMonth() + 1;
    yy = now.getFullYear();
  }
  return {
    start: new Date(yy, mm - 1, 1),
    end: new Date(yy, mm, 0, 23, 59, 59, 999),
    fp: `${String(mm).padStart(2, "0")}${yy}`,
  };
}

export type SplittableInvoiceLine = {
  amount: number | string | { toString(): string };
  gstRate: number | string | { toString(): string };
  qty: number | string | { toString(): string };
  rate?: number | string | { toString(): string };
  description?: string;
  /** Round 6: HSN / UOM as printed when the invoice was made (preferred over the item master). */
  hsnCode?: string | null;
  uom?: string | null;
  item?: { code?: string | null; name?: string | null; hsnCode?: string | null; uom?: { code?: string | null } | null } | null;
};

export type SplittableInvoice = {
  subtotal: number | string | { toString(): string };
  discount: number | string | { toString(): string };
  cgst: number | string | { toString(): string };
  sgst: number | string | { toString(): string };
  igst: number | string | { toString(): string };
  lines: SplittableInvoiceLine[];
  /** Round 6: invoice freight / packing charges (their GST is inside cgst / sgst / igst). */
  freight?: number | string | { toString(): string } | null;
  freightGstRate?: number | string | { toString(): string } | null;
  packing?: number | string | { toString(): string } | null;
  packingGstRate?: number | string | { toString(): string } | null;
  supplyType?: string | null;
};

/**
 * Round 6: the freight / packing rows of an invoice (SAC 9965 / 9985), taxed exactly as
 * computeDocTotals taxed them (lib/salesPricing chargeTax, in the mode the header shows).
 * Empty for documents without charges (every pre-round-6 row).
 */
export function invoiceChargeSplit(inv: SplittableInvoice, firstNum = inv.lines.length + 1): SplitLine[] {
  const mode = storedTaxMode({ supplyType: inv.supplyType ?? null, cgst: inv.cgst, sgst: inv.sgst, igst: inv.igst });
  const rows: SplitLine[] = [];
  const add = (amount: unknown, rate: unknown, hsn: string, itemCode: string) => {
    const txval = r2(Math.max(0, Number(amount ?? 0) || 0));
    if (txval <= 0) return;
    const rt = Number(rate ?? 18);
    const tax = chargeTax(txval, rt, mode);
    rows.push({ num: firstNum + rows.length, rt, txval, camt: tax.cgst, samt: tax.sgst, iamt: tax.igst, csamt: 0, hsn, qty: 0, uqc: "NA", itemCode });
  };
  add(inv.freight, inv.freightGstRate, FREIGHT_SAC, "FREIGHT");
  add(inv.packing, inv.packingGstRate, PACKING_SAC, "PACKING");
  return rows;
}

export type SplitLine = {
  num: number;
  rt: number;
  txval: number;
  camt: number;
  samt: number;
  iamt: number;
  csamt: number;
  hsn: string | null;
  qty: number;
  uqc: string;
  itemCode: string;
};

/**
 * Allocate header discount and stored CGST/SGST/IGST accurately across lines:
 * - Discount is pro-rated by gross line amount / subtotal (NOT / taxable).
 * - Taxes are weighted by each line's `txval * gstRate` so mixed-rate invoices
 *   (e.g. 12% + 18%) receive accurate per-rate GST amounts, with rounding
 *   residual placed on the last taxable line so line sums equal header totals.
 */
export function invoiceLineSplit(inv: SplittableInvoice): SplitLine[] {
  const subtotal = r2(Number(inv.subtotal));
  const discount = r2(Number(inv.discount));
  const taxableTotal = r2(Math.max(0, subtotal - discount));
  // Round 6: the header GST also carries the freight / packing GST — only the rest belongs to the lines.
  const charges = invoiceChargeSplit(inv);
  const headerCgst = r2(Number(inv.cgst) - charges.reduce((s, c) => s + c.camt, 0));
  const headerSgst = r2(Number(inv.sgst) - charges.reduce((s, c) => s + c.samt, 0));
  const headerIgst = r2(Number(inv.igst) - charges.reduce((s, c) => s + c.iamt, 0));

  const lines = inv.lines;
  if (!lines.length) return [];

  const lastAmtIdx = lines.reduce((idx, l, i) => (Number(l.amount) > 0 ? i : idx), lines.length - 1);
  let remTaxable = taxableTotal;
  const txvals: number[] = lines.map((l, i) => {
    if (subtotal <= 0) return 0;
    const gross = Number(l.amount);
    if (i === lastAmtIdx) return r2(Math.max(0, remTaxable));
    const v = r2((gross / subtotal) * taxableTotal);
    remTaxable = r2(remTaxable - v);
    return Math.max(0, v);
  });

  const weights = lines.map((l, i) => txvals[i] * Math.max(0, Number(l.gstRate)));
  const totalWeight = weights.reduce((s, w) => s + w, 0);
  const lastTaxIdx = weights.reduce((idx, w, i) => (w > 0 ? i : idx), -1);

  let remC = headerCgst;
  let remS = headerSgst;
  let remI = headerIgst;

  return lines.map((l, i) => {
    let camt = 0;
    let samt = 0;
    let iamt = 0;
    if (totalWeight > 0 && weights[i] > 0) {
      if (i === lastTaxIdx) {
        camt = r2(remC);
        samt = r2(remS);
        iamt = r2(remI);
      } else {
        const w = weights[i] / totalWeight;
        camt = r2(headerCgst * w);
        samt = r2(headerSgst * w);
        iamt = r2(headerIgst * w);
        remC = r2(remC - camt);
        remS = r2(remS - samt);
        remI = r2(remI - iamt);
      }
    }
    return {
      num: i + 1,
      rt: Number(l.gstRate),
      txval: txvals[i],
      camt,
      samt,
      iamt,
      csamt: 0,
      hsn: l.hsnCode || l.item?.hsnCode || null,
      qty: Number(l.qty),
      uqc: l.uom || l.item?.uom?.code || "NA",
      itemCode: l.item?.code ?? "",
    };
  });
}

/** Supplier-side reference types that must never enter outward GSTR-1 / GSTR-3B. */
export const SUPPLIER_NOTE_REF_TYPES = ["JOBWORK", "VENDOR_BILL", "PURCHASE_RETURN", "GRN"] as const;

type OutwardNoteLike = {
  kind: string;
  status: string;
  refType: string;
  /** Ledger side stored at creation (CUSTOMER | SUPPLIER); null on legacy rows. */
  side?: string | null;
  party: { type: string };
};

/** A POSTED credit OR debit note that adjusts an outward (customer) supply. */
export function isCustomerOutwardNote(note: OutwardNoteLike): boolean {
  if (note.status !== "POSTED") return false;
  if (note.kind !== "CREDIT" && note.kind !== "DEBIT") return false;
  if ((SUPPLIER_NOTE_REF_TYPES as readonly string[]).includes(note.refType)) return false;
  if (note.side) return note.side === "CUSTOMER";
  return note.party.type === "CUSTOMER" || (note.party.type === "BOTH" && (note.refType === "INVOICE" || note.refType === "SALES_RETURN"));
}

export function isCustomerOutwardCreditNote(note: OutwardNoteLike): boolean {
  return note.kind === "CREDIT" && isCustomerOutwardNote(note);
}

/**
 * B2CL (GSTR-1 Table 5): inter-state supplies to unregistered persons where the
 * invoice value exceeds ₹1,00,000. The limit was ₹2,50,000 until Notification
 * No. 12/2024-Central Tax (10 Jul 2024, effective 1 Aug 2024) lowered it.
 */
export const B2CL_INVOICE_THRESHOLD = 100000;

export function isB2clInvoice(
  invoice: { total: number | string | { toString(): string }; party: { gstin?: string | null; stateCode?: number | null } },
  companyStateCode: number,
): boolean {
  if (invoice.party.gstin) return false;
  const pos = invoice.party.stateCode ?? companyStateCode;
  return pos !== companyStateCode && Number(invoice.total) > B2CL_INVOICE_THRESHOLD;
}

export type NoteRateSplit = { rt: number; hsn: string | null; uqc: string; qty: number; txval: number; camt: number; samt: number; iamt: number };

/** GST rates notified in India (%), lowest first. Round 6: the item form offers exactly these. */
export const STANDARD_GST_RATES: readonly number[] = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];

/** True when `rate` (%) is one of STANDARD_GST_RATES (to 2 decimals). */
export function isStandardGstRate(rate: number): boolean {
  return STANDARD_GST_RATES.some((r) => Math.abs(r - rate) < 0.005);
}

function inferRate(txval: number, tax: number): number {
  if (txval <= 0) return 0;
  const raw = (tax / txval) * 100;
  const nearest = STANDARD_GST_RATES.reduce((best, rate) => (Math.abs(rate - raw) < Math.abs(best - raw) ? rate : best), 0);
  return Math.abs(nearest - raw) <= 0.5 ? nearest : r2(raw);
}

/**
 * Rate-wise (and HSN-wise) split of a credit/debit note from its stored taxable
 * value and CGST/SGST/IGST. When the source document's line split is known the
 * note is apportioned over the source's (HSN, rate) groups (taxable value by
 * taxable share, each tax by that tax's share); otherwise it is one row at the
 * rate implied by its own tax ÷ taxable value. `exactQty` carries quantities
 * (sales-return lines), else quantity is 0 (value-only adjustment).
 */
export function noteRateSplit(
  note: { amount: number | string | { toString(): string }; subtotal: number | string | { toString(): string }; cgst: number | string | { toString(): string }; sgst: number | string | { toString(): string }; igst: number | string | { toString(): string } },
  source?: SplitLine[] | null,
  exactQty = false,
): NoteRateSplit[] {
  const subtotal = r2(Number(note.subtotal));
  const cgst = r2(Number(note.cgst));
  const sgst = r2(Number(note.sgst));
  const igst = r2(Number(note.igst));
  const hasBreakdown = subtotal !== 0 || cgst !== 0 || sgst !== 0 || igst !== 0;
  const txval = hasBreakdown ? subtotal : r2(Number(note.amount));
  const groups = new Map<string, NoteRateSplit>();
  for (const line of source ?? []) {
    const key = `${line.hsn ?? ""}|${line.rt}|${line.uqc}`;
    const row = groups.get(key) ?? { rt: line.rt, hsn: line.hsn, uqc: line.uqc, qty: 0, txval: 0, camt: 0, samt: 0, iamt: 0 };
    row.qty = r3(row.qty + line.qty);
    row.txval = r2(row.txval + line.txval);
    row.camt = r2(row.camt + line.camt);
    row.samt = r2(row.samt + line.samt);
    row.iamt = r2(row.iamt + line.iamt);
    groups.set(key, row);
  }
  const rows = [...groups.values()];
  const base = {
    txval: r2(rows.reduce((s, row) => s + row.txval, 0)),
    camt: r2(rows.reduce((s, row) => s + row.camt, 0)),
    samt: r2(rows.reduce((s, row) => s + row.samt, 0)),
    iamt: r2(rows.reduce((s, row) => s + row.iamt, 0)),
  };
  if (!rows.length || base.txval <= 0) {
    return [{ rt: inferRate(txval, cgst + sgst + igst), hsn: null, uqc: "NA", qty: 0, txval, camt: hasBreakdown ? cgst : 0, samt: hasBreakdown ? sgst : 0, iamt: hasBreakdown ? igst : 0 }];
  }
  const target = { txval, camt: hasBreakdown ? cgst : 0, samt: hasBreakdown ? sgst : 0, iamt: hasBreakdown ? igst : 0 };
  const remaining = { ...target };
  const qtyRatio = exactQty ? txval / base.txval : 0;
  return rows.map((row, index) => {
    const last = index === rows.length - 1;
    const share = (key: "txval" | "camt" | "samt" | "iamt") => {
      if (last) return r2(remaining[key]);
      const weight = base[key] > 0 ? row[key] / base[key] : row.txval / base.txval;
      const value = r2(target[key] * weight);
      remaining[key] = r2(remaining[key] - value);
      return value;
    };
    return { rt: row.rt, hsn: row.hsn, uqc: row.uqc, qty: r3(row.qty * qtyRatio), txval: share("txval"), camt: share("camt"), samt: share("samt"), iamt: share("iamt") };
  });
}

/** Returns the canonical Tally stock item name (matches both masters and vouchers). */
export function tallyStockItemName(item: { code?: string | null; name?: string | null } | null | undefined, fallback?: string): string {
  return item?.code || item?.name || fallback || "UNKNOWN";
}

function isPrivateIpv4(h: string): boolean {
  const [a, b] = h.split(".").map(Number);
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

export function isPrivateTallyHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (isIP(h) === 4) return isPrivateIpv4(h);
  if (isIP(h) === 6) {
    if (h === "::1" || h.startsWith("fc") || h.startsWith("fd")) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped && isIP(mapped[1]) === 4) return isPrivateIpv4(mapped[1]);
  }
  return false;
}
