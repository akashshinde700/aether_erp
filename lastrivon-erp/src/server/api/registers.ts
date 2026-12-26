/**
 * Round 6 · masters: sales and purchase registers.
 *
 *   GET /registers/sales?from&to&group=customer|item|salesperson|month|hsn[&format=csv]     reports read
 *   GET /registers/purchase?from&to&group=vendor|item|hsn|month[&format=csv]               reports read
 *   (pages: /reports/sales-register, /reports/purchase-register; routes in ext/registers.ts)
 *
 * Sales register — posted invoices dated in the period (DRAFT and CANCELLED, or any invoice with
 * cancelledAt, are left out), net of the customer credit notes and plus the customer debit notes dated
 * in the period: the same notes GSTR-1 reports (gst-tally isCustomerOutwardNote). A processed sales
 * return raises such a credit note, so returns are counted once, through their note.
 *   - Invoice lines get their share of the header discount and of the stored CGST / SGST / IGST
 *     (gst-tally invoiceLineSplit, the GSTR-1 split); taxable value the lines do not explain (freight,
 *     packing and other header charges) is one "Freight & other charges" row of the invoice.
 *   - A note is spread over the lines of its source: a sales return's lines (with their quantities),
 *     else the referenced invoice's lines (value only), by taxable share; a note without a source is one
 *     "Unallocated notes" row. Notes keep the salesperson of their source invoice.
 *   - total = taxable + CGST + SGST + IGST (round-off is reported once, in the summary).
 * Purchase register — vendor bills POSTED / PARTIALLY_PAID / PAID / PARTIALLY_RETURNED / RETURNED dated
 * in the period. Bills store one GST total: it is spread over the lines by taxable × GST rate (by
 * taxable when no line has a rate) and split CGST + SGST for a supplier in the company's state (or
 * without a state), IGST otherwise. Reverse-charge bills are flagged (rcmTaxable / rcmBills).
 */
import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import { HttpError, ok } from "@/lib/api";
import { csvCell } from "@/lib/csv";
import { todayISO } from "@/lib/format";
import { invoiceLineSplit, isCustomerOutwardNote, isIsoDateOnly } from "@/lib/gst-tally";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";

export const SALES_GROUPS = ["customer", "item", "salesperson", "month", "hsn"] as const;
export type SalesGroup = (typeof SALES_GROUPS)[number];
export const PURCHASE_GROUPS = ["vendor", "item", "hsn", "month"] as const;
export type PurchaseGroup = (typeof PURCHASE_GROUPS)[number];
export const GROUP_LABELS: Record<SalesGroup | PurchaseGroup, string> = {
  customer: "Customer", vendor: "Vendor", item: "Item", salesperson: "Salesperson", month: "Month", hsn: "HSN",
};
export const POSTED_BILL_STATUSES = ["POSTED", "PARTIALLY_PAID", "PAID", "PARTIALLY_RETURNED", "RETURNED"] as const;

const DAY_MS = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const istStart = (day: string) => new Date(`${day}T00:00:00.000+05:30`);
const monthOf = (d: Date) => todayISO(d).slice(0, 7);
const CHARGES = "Freight & other charges";
const UNALLOCATED = "Unallocated notes";

export type RegisterRow = {
  key: string;
  label: string;
  /** Secondary text: GSTIN, item name, … */
  sub: string;
  /** Distinct documents (invoices / bills) in the group; notes are counted in `notes`. */
  docs: number;
  notes: number;
  qty: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  /** Purchase register: taxable value of reverse-charge bills, and how many of them. */
  rcmTaxable?: number;
  rcmBills?: number;
};

export type RegisterSummary = {
  docs: number; notes: number; qty: number; taxable: number; cgst: number; sgst: number; igst: number; total: number;
  /** Sales: invoiced before notes, credit notes (positive figure) and debit notes; round-off of the invoices. */
  invoicedTaxable?: number; creditTaxable?: number; debitTaxable?: number; roundOff?: number;
  rcmTaxable?: number; rcmBills?: number;
};

export type Register<G extends string> = { from: string; to: string; group: G; rows: RegisterRow[]; summary: RegisterSummary };

/** One signed contribution to a register group. */
type Piece = {
  key: string; label: string; sub: string; docKey: string | null; noteKey: string | null;
  qty: number; taxable: number; cgst: number; sgst: number; igst: number; rcm?: boolean;
};

export function parsePeriod(rawFrom: string | null | undefined, rawTo: string | null | undefined): { from: string; to: string } {
  const today = todayISO();
  const to = rawTo && rawTo.trim() ? rawTo.trim() : today;
  const from = rawFrom && rawFrom.trim() ? rawFrom.trim() : `${to.slice(0, 8)}01`;
  if (!isIsoDateOnly(from) || !isIsoDateOnly(to)) throw new HttpError("from and to must be valid YYYY-MM-DD dates", 400);
  if (from > to) throw new HttpError("The from date is after the to date", 400);
  return { from, to };
}

function period(from: string, to: string): Prisma.DateTimeFilter {
  return { gte: istStart(from), lt: new Date(istStart(to).getTime() + DAY_MS) };
}

function aggregate(pieces: Piece[]): RegisterRow[] {
  const rows = new Map<string, RegisterRow & { docSet: Set<string>; noteSet: Set<string>; rcmSet: Set<string> }>();
  for (const p of pieces) {
    const row = rows.get(p.key) ?? {
      key: p.key, label: p.label, sub: p.sub, docs: 0, notes: 0, qty: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0,
      docSet: new Set<string>(), noteSet: new Set<string>(), rcmSet: new Set<string>(),
    };
    if (p.docKey) row.docSet.add(p.docKey);
    if (p.noteKey) row.noteSet.add(p.noteKey);
    row.qty = r3(row.qty + p.qty);
    row.taxable = r2(row.taxable + p.taxable);
    row.cgst = r2(row.cgst + p.cgst);
    row.sgst = r2(row.sgst + p.sgst);
    row.igst = r2(row.igst + p.igst);
    if (p.rcm !== undefined) {
      row.rcmTaxable = r2((row.rcmTaxable ?? 0) + (p.rcm ? p.taxable : 0));
      if (p.rcm && p.docKey) row.rcmSet.add(p.docKey);
    }
    rows.set(p.key, row);
  }
  return [...rows.values()].map(({ docSet, noteSet, rcmSet, ...row }) => ({
    ...row,
    docs: docSet.size,
    notes: noteSet.size,
    total: r2(row.taxable + row.cgst + row.sgst + row.igst),
    ...(row.rcmTaxable !== undefined ? { rcmBills: rcmSet.size } : {}),
  }));
}

function sortRows(rows: RegisterRow[], group: string): RegisterRow[] {
  return group === "month"
    ? rows.sort((a, b) => a.key.localeCompare(b.key))
    : rows.sort((a, b) => b.taxable - a.taxable || a.label.localeCompare(b.label, "en-IN", { numeric: true }));
}

function summarize(rows: RegisterRow[], docs: number, notes: number): RegisterSummary {
  const sum = (k: "qty" | "taxable" | "cgst" | "sgst" | "igst") => rows.reduce((s, r) => s + r[k], 0);
  const taxable = r2(sum("taxable"));
  const cgst = r2(sum("cgst"));
  const sgst = r2(sum("sgst"));
  const igst = r2(sum("igst"));
  return { docs, notes, qty: r3(sum("qty")), taxable, cgst, sgst, igst, total: r2(taxable + cgst + sgst + igst) };
}

/** Spread `target` over `weights` in proportion (residual on the last weighted share). */
function spread(target: number, weights: number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (!(total > 0)) return weights.map((_, i) => (i === weights.length - 1 ? r2(target) : 0));
  const last = weights.reduce((idx, w, i) => (w > 0 ? i : idx), -1);
  let rem = r2(target);
  return weights.map((w, i) => {
    if (i === last) return r2(rem);
    const v = r2((target * w) / total);
    rem = r2(rem - v);
    return v;
  });
}

/* ───────────────────────── sales register ───────────────────────── */

type SalesLineCtx = {
  itemId: number | null; itemCode: string; itemName: string; hsn: string | null;
  qty: number; txval: number; camt: number; samt: number; iamt: number;
};

const ITEM_SELECT = { select: { id: true, code: true, name: true, hsnCode: true, uom: { select: { code: true } } } } as const;

function salesKey(group: SalesGroup, ctx: {
  party: { id: number; name: string; gstin: string | null }; salesperson: { id: number; name: string } | null; date: Date; line: SalesLineCtx | null;
}): { key: string; label: string; sub: string } {
  switch (group) {
    case "customer":
      return { key: `p${ctx.party.id}`, label: ctx.party.name, sub: ctx.party.gstin ?? "Unregistered" };
    case "salesperson":
      return ctx.salesperson ? { key: `u${ctx.salesperson.id}`, label: ctx.salesperson.name, sub: "" } : { key: "u0", label: "Unassigned", sub: "" };
    case "month": {
      const m = monthOf(ctx.date);
      return { key: m, label: m, sub: "" };
    }
    case "hsn": {
      if (!ctx.line) return { key: "h:unallocated", label: UNALLOCATED, sub: "" };
      if (ctx.line.itemId === null) return { key: "h:charges", label: CHARGES, sub: "" };
      const h = ctx.line.hsn ?? "";
      return { key: `h:${h}`, label: h || "No HSN", sub: "" };
    }
    case "item":
    default:
      if (!ctx.line) return { key: "i:unallocated", label: UNALLOCATED, sub: "" };
      if (ctx.line.itemId === null) return { key: "i:charges", label: CHARGES, sub: "" };
      return { key: `i${ctx.line.itemId}`, label: ctx.line.itemCode, sub: ctx.line.itemName };
  }
}

type InvoiceForSplit = {
  subtotal: Prisma.Decimal; discount: Prisma.Decimal; cgst: Prisma.Decimal; sgst: Prisma.Decimal; igst: Prisma.Decimal;
  total: Prisma.Decimal; roundOff: Prisma.Decimal;
  lines: { itemId: number; qty: Prisma.Decimal; amount: Prisma.Decimal; gstRate: Prisma.Decimal; hsnCode?: string | null;
    item: { id: number; code: string; name: string; hsnCode: string | null; uom: { code: string } | null } }[];
};

/** Line split of an invoice (or a sales return), plus the header-charges remainder as an item-less line. */
function invoiceLines(inv: InvoiceForSplit, withCharges: boolean): SalesLineCtx[] {
  const split = invoiceLineSplit(inv);
  const out: SalesLineCtx[] = inv.lines.map((l, i) => ({
    itemId: l.item.id, itemCode: l.item.code, itemName: l.item.name, hsn: l.hsnCode ?? l.item.hsnCode ?? null,
    qty: r3(Number(l.qty)), txval: split[i]?.txval ?? 0, camt: split[i]?.camt ?? 0, samt: split[i]?.samt ?? 0, iamt: split[i]?.iamt ?? 0,
  }));
  if (withCharges) {
    const tax = r2(Number(inv.cgst) + Number(inv.sgst) + Number(inv.igst));
    const taxable = r2(Number(inv.total) - tax - Number(inv.roundOff));
    const explained = r2(out.reduce((s, l) => s + l.txval, 0));
    const rest = r2(taxable - explained);
    const camt = r2(Number(inv.cgst) - out.reduce((s, l) => s + l.camt, 0));
    const samt = r2(Number(inv.sgst) - out.reduce((s, l) => s + l.samt, 0));
    const iamt = r2(Number(inv.igst) - out.reduce((s, l) => s + l.iamt, 0));
    if (Math.abs(rest) >= 0.01 || Math.abs(camt) >= 0.01 || Math.abs(samt) >= 0.01 || Math.abs(iamt) >= 0.01) {
      out.push({ itemId: null, itemCode: "", itemName: CHARGES, hsn: null, qty: 0, txval: rest, camt, samt, iamt });
    }
  }
  return out;
}

export async function salesRegister(opts: { from: string; to: string; group: SalesGroup }, db: DbClient = prisma): Promise<Register<SalesGroup>> {
  const { from, to, group } = opts;
  const range = period(from, to);
  const invoices = await db.salesInvoice.findMany({
    where: { date: range, status: { in: POSTED_INVOICE_STATUSES }, cancelledAt: null },
    orderBy: { id: "asc" },
    include: {
      party: { select: { id: true, name: true, gstin: true } },
      salesperson: { select: { id: true, name: true } },
      lines: { orderBy: { id: "asc" }, include: { item: ITEM_SELECT } },
    },
  });
  const rawNotes = await db.creditDebitNote.findMany({
    where: { status: "POSTED", date: range },
    orderBy: { id: "asc" },
    include: { party: { select: { id: true, name: true, gstin: true, type: true } } },
  });
  const notes = rawNotes.filter((n) => isCustomerOutwardNote(n));
  const invoiceIds = [...new Set(notes.filter((n) => n.refType === "INVOICE" && n.refId).map((n) => n.refId as number))];
  const returnIds = [...new Set(notes.filter((n) => n.refType === "SALES_RETURN" && n.refId).map((n) => n.refId as number))];
  const srcInvoices = invoiceIds.length
    ? await db.salesInvoice.findMany({
      where: { id: { in: invoiceIds } },
      include: { salesperson: { select: { id: true, name: true } }, lines: { orderBy: { id: "asc" }, include: { item: ITEM_SELECT } } },
    })
    : [];
  const srcReturns = returnIds.length
    ? await db.salesReturn.findMany({
      where: { id: { in: returnIds } },
      include: {
        invoice: { select: { salesperson: { select: { id: true, name: true } } } },
        lines: { orderBy: { id: "asc" }, include: { item: ITEM_SELECT } },
      },
    })
    : [];
  const invById = new Map(srcInvoices.map((i) => [i.id, i]));
  const retById = new Map(srcReturns.map((r) => [r.id, r]));

  const pieces: Piece[] = [];
  let invoicedTaxable = 0;
  let roundOff = 0;
  for (const inv of invoices) {
    roundOff = r2(roundOff + Number(inv.roundOff));
    for (const line of invoiceLines(inv, true)) {
      invoicedTaxable = r2(invoicedTaxable + line.txval);
      pieces.push({
        ...salesKey(group, { party: inv.party, salesperson: inv.salesperson, date: inv.date, line }),
        docKey: `inv${inv.id}`, noteKey: null, qty: line.qty, taxable: line.txval, cgst: line.camt, sgst: line.samt, igst: line.iamt,
      });
    }
  }
  let creditTaxable = 0;
  let debitTaxable = 0;
  for (const n of notes) {
    const sign = n.kind === "DEBIT" ? 1 : -1;
    const hasBreakdown = Number(n.subtotal) !== 0 || Number(n.cgst) !== 0 || Number(n.sgst) !== 0 || Number(n.igst) !== 0;
    const target = {
      txval: r2(hasBreakdown ? Number(n.subtotal) : Number(n.amount)),
      camt: hasBreakdown ? r2(Number(n.cgst)) : 0, samt: hasBreakdown ? r2(Number(n.sgst)) : 0, iamt: hasBreakdown ? r2(Number(n.igst)) : 0,
    };
    if (sign < 0) creditTaxable = r2(creditTaxable + target.txval);
    else debitTaxable = r2(debitTaxable + target.txval);
    const ret = n.refType === "SALES_RETURN" && n.refId ? retById.get(n.refId) : undefined;
    const inv = n.refType === "INVOICE" && n.refId ? invById.get(n.refId) : undefined;
    const source: SalesLineCtx[] = ret ? invoiceLines(ret, false) : inv ? invoiceLines(inv, true) : [];
    const salesperson = ret?.invoice.salesperson ?? inv?.salesperson ?? null;
    const usable = source.filter((l) => l.txval > 0);
    if (!usable.length) {
      pieces.push({
        ...salesKey(group, { party: n.party, salesperson, date: n.date, line: null }),
        docKey: null, noteKey: `n${n.id}`, qty: 0,
        taxable: sign * target.txval, cgst: sign * target.camt, sgst: sign * target.samt, igst: sign * target.iamt,
      });
      continue;
    }
    const weights = usable.map((l) => l.txval);
    const tx = spread(target.txval, weights);
    const c = spread(target.camt, weights);
    const s = spread(target.samt, weights);
    const ig = spread(target.iamt, weights);
    // A sales return's note carries the returned quantities; an invoice note is value-only.
    const retTotal = ret ? r2(usable.reduce((sum, l) => sum + l.txval, 0)) : 0;
    usable.forEach((line, i) => {
      const qty = ret && retTotal > 0 ? r3(line.qty * Math.min(1, target.txval / retTotal)) : 0;
      pieces.push({
        ...salesKey(group, { party: n.party, salesperson, date: n.date, line }),
        docKey: null, noteKey: `n${n.id}`, qty: sign * qty,
        taxable: sign * tx[i], cgst: sign * c[i], sgst: sign * s[i], igst: sign * ig[i],
      });
    });
  }
  const rows = sortRows(aggregate(pieces), group);
  return {
    from, to, group, rows,
    summary: { ...summarize(rows, invoices.length, notes.length), invoicedTaxable, creditTaxable, debitTaxable, roundOff },
  };
}

/* ───────────────────────── purchase register ───────────────────────── */

export async function purchaseRegister(opts: { from: string; to: string; group: PurchaseGroup }, db: DbClient = prisma): Promise<Register<PurchaseGroup>> {
  const { from, to, group } = opts;
  const company = await db.company.findFirst({ select: { stateCode: true } });
  const companyState = company?.stateCode ?? 27;
  const bills = await db.vendorBill.findMany({
    where: { date: period(from, to), status: { in: [...POSTED_BILL_STATUSES] } },
    orderBy: { id: "asc" },
    include: {
      party: { select: { id: true, name: true, gstin: true, stateCode: true } },
      lines: { orderBy: { id: "asc" }, include: { item: ITEM_SELECT } },
    },
  });
  const pieces: Piece[] = [];
  for (const b of bills) {
    const intra = (b.party.stateCode ?? companyState) === companyState;
    const lines = b.lines.map((l) => ({
      itemId: l.item?.id ?? null, itemCode: l.item?.code ?? "", itemName: l.item?.name ?? l.description, hsn: l.item?.hsnCode ?? null,
      qty: r3(Number(l.qty)), txval: r2(Number(l.amount)), rate: l.gstRate === null ? null : Number(l.gstRate),
    }));
    const rest = r2(Number(b.subtotal) - lines.reduce((s, l) => s + l.txval, 0));
    if (Math.abs(rest) >= 0.01) lines.push({ itemId: null, itemCode: "", itemName: CHARGES, hsn: null, qty: 0, txval: rest, rate: null });
    const rated = lines.some((l) => l.rate !== null && l.rate > 0);
    const taxes = spread(r2(Number(b.gstTotal)), lines.map((l) => (rated ? Math.max(0, l.txval) * Math.max(0, l.rate ?? 0) : Math.max(0, l.txval))));
    lines.forEach((l, i) => {
      const tax = taxes[i] ?? 0;
      const cgst = intra ? r2(tax / 2) : 0;
      const sgst = intra ? r2(tax - cgst) : 0;
      const igst = intra ? 0 : tax;
      let k: { key: string; label: string; sub: string };
      switch (group) {
        case "vendor": k = { key: `p${b.party.id}`, label: b.party.name, sub: b.party.gstin ?? "Unregistered" }; break;
        case "month": { const m = monthOf(b.date); k = { key: m, label: m, sub: "" }; break; }
        case "hsn": k = l.itemId === null && l.itemName === CHARGES ? { key: "h:charges", label: CHARGES, sub: "" } : { key: `h:${l.hsn ?? ""}`, label: l.hsn || "No HSN", sub: "" }; break;
        case "item":
        default:
          k = l.itemId !== null ? { key: `i${l.itemId}`, label: l.itemCode, sub: l.itemName }
            : l.itemName === CHARGES ? { key: "i:charges", label: CHARGES, sub: "" } : { key: "i:none", label: "Lines without an item", sub: "Services, expenses and free-text lines" };
      }
      pieces.push({ ...k, docKey: `vb${b.id}`, noteKey: null, qty: l.qty, taxable: l.txval, cgst, sgst, igst, rcm: b.isReverseCharge });
    });
  }
  const rows = sortRows(aggregate(pieces), group);
  const summary = summarize(rows, bills.length, 0);
  summary.rcmTaxable = r2(rows.reduce((s, r) => s + (r.rcmTaxable ?? 0), 0));
  summary.rcmBills = bills.filter((b) => b.isReverseCharge).length;
  return { from, to, group, rows, summary };
}

/* ───────────────────────── CSV + API responses ───────────────────────── */

export function registerCsv(reg: Register<string>, kind: "sales" | "purchase"): string {
  const groupLabel = GROUP_LABELS[reg.group as SalesGroup] ?? reg.group;
  const head = [groupLabel, "Details", kind === "sales" ? "Invoices" : "Bills", ...(kind === "sales" ? ["Notes"] : []), "Qty", "Taxable", "CGST", "SGST", "IGST", "Total",
    ...(kind === "purchase" ? ["RCM taxable", "RCM bills"] : [])];
  const lines = [head.map(csvCell).join(",")];
  const money = (n: number) => n.toFixed(2);
  for (const r of reg.rows) {
    lines.push([r.label, r.sub, r.docs, ...(kind === "sales" ? [r.notes] : []), r.qty, money(r.taxable), money(r.cgst), money(r.sgst), money(r.igst), money(r.total),
      ...(kind === "purchase" ? [money(r.rcmTaxable ?? 0), r.rcmBills ?? 0] : [])].map(csvCell).join(","));
  }
  const s = reg.summary;
  lines.push(["Total", "", s.docs, ...(kind === "sales" ? [s.notes] : []), s.qty, money(s.taxable), money(s.cgst), money(s.sgst), money(s.igst), money(s.total),
    ...(kind === "purchase" ? [money(s.rcmTaxable ?? 0), s.rcmBills ?? 0] : [])].map(csvCell).join(","));
  return "\uFEFF" + lines.join("\r\n");
}

function csvResponse(csv: string, filename: string): Response {
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${filename}"`, "cache-control": "no-store" },
  });
}

export function salesGroupOf(raw: string | null | undefined): SalesGroup {
  return (SALES_GROUPS as readonly string[]).includes(raw ?? "") ? (raw as SalesGroup) : "customer";
}
export function purchaseGroupOf(raw: string | null | undefined): PurchaseGroup {
  return (PURCHASE_GROUPS as readonly string[]).includes(raw ?? "") ? (raw as PurchaseGroup) : "vendor";
}

export async function registerResponse(kind: "sales" | "purchase", sp: URLSearchParams): Promise<Response> {
  const { from, to } = parsePeriod(sp.get("from"), sp.get("to"));
  const reg = kind === "sales"
    ? await salesRegister({ from, to, group: salesGroupOf(sp.get("group")) })
    : await purchaseRegister({ from, to, group: purchaseGroupOf(sp.get("group")) });
  if (sp.get("format") === "csv") return csvResponse(registerCsv(reg, kind), `${kind}-register-${reg.group}-${from}-to-${to}.csv`);
  return ok(reg);
}
