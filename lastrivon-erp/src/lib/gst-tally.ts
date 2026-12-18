import { isIP } from "node:net";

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
  item?: { code?: string | null; name?: string | null; hsnCode?: string | null; uom?: { code?: string | null } | null } | null;
};

export type SplittableInvoice = {
  subtotal: number | string | { toString(): string };
  discount: number | string | { toString(): string };
  cgst: number | string | { toString(): string };
  sgst: number | string | { toString(): string };
  igst: number | string | { toString(): string };
  lines: SplittableInvoiceLine[];
};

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
  const headerCgst = r2(Number(inv.cgst));
  const headerSgst = r2(Number(inv.sgst));
  const headerIgst = r2(Number(inv.igst));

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
      hsn: l.item?.hsnCode ?? null,
      qty: Number(l.qty),
      uqc: l.item?.uom?.code ?? "NA",
      itemCode: l.item?.code ?? "",
    };
  });
}

/** Supplier-side reference types that must never enter outward GSTR-1 / GSTR-3B. */
export const SUPPLIER_NOTE_REF_TYPES = ["JOBWORK", "VENDOR_BILL", "PURCHASE_RETURN", "GRN"] as const;

export function isCustomerOutwardCreditNote(note: {
  kind: string;
  status: string;
  refType: string;
  party: { type: string };
}): boolean {
  if (note.kind !== "CREDIT" || note.status !== "POSTED") return false;
  if ((SUPPLIER_NOTE_REF_TYPES as readonly string[]).includes(note.refType)) return false;
  return note.party.type === "CUSTOMER" || (note.party.type === "BOTH" && (note.refType === "INVOICE" || note.refType === "SALES_RETURN"));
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
