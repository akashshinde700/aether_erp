import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, bad, errorResponse, ok } from "@/lib/api";
import { can } from "@/lib/permissions";
import { buildCsv } from "@/lib/csv";
import { istDayOf } from "@/lib/controlsMeta";
import { DEFAULT_BANK_CODE, DEFAULT_CASH_CODE, VOUCHER_TYPE_LABELS, parseVoucherType, type VoucherType } from "@/lib/banking";
import { journalOrigin, type JournalOrigin } from "./books";
import { istDayEnd, istDayStart, resolvePeriod, type ReportPeriod } from "./reports";

/**
 * Round 6 · Day book (GET /reports/day-book?from&to&type&format=json|csv, page /reports/day-book):
 * every POSTED journal of the period in date order with its lines, its voucher type and a link to
 * the document that posted it. The origin comes from journalOrigin (books.ts: reversal, advance /
 * TDS document, manual journal, system journal); a system journal's document is read from its
 * narration (the fixed narrations lib/journal and the document flows post), no schema change.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const MAX_ENTRIES = 3000;

type DocKind =
  | "payment" | "invoice" | "bill" | "grn" | "salesReturn" | "purchaseReturn" | "dispatch" | "deliveryChallan"
  | "stockEntry" | "production" | "advance" | "quality";

type Rule = { re: RegExp; type: VoucherType | ((m: RegExpExecArray) => VoucherType); doc?: DocKind; group?: number; href?: string; label?: string };

/** Narrations of system journals → voucher type and source document (first match wins). */
const RULES: Rule[] = [
  { re: /^Payment (\S+) \((receipt|payment)\)/, type: (m) => (m[2] === "receipt" ? "RECEIPT" : "PAYMENT"), doc: "payment" },
  { re: /^Receipt (\S+) /, type: "RECEIPT", doc: "payment" },
  { re: /^Sales invoice (\S+) /, type: "SALES", doc: "invoice" },
  { re: /^Vendor bill (\S+) /, type: "PURCHASE", doc: "bill" },
  { re: /^Goods receipt (\S+) /, type: "PURCHASE", doc: "grn" },
  { re: /^Sales return (\S+) /, type: "SALES", doc: "salesReturn" },
  { re: /^Purchase return (\S+) /, type: "PURCHASE", doc: "purchaseReturn" },
  { re: /^Dispatch (\S+) /, type: "STOCK", doc: "dispatch" },
  { re: /^Delivery challan (\S+) /, type: "STOCK", doc: "deliveryChallan" },
  { re: /^Stock entry (\S+) /, type: "STOCK", doc: "stockEntry" },
  { re: /^Production (\S+) /, type: "STOCK", doc: "production" },
  { re: /^Final inspection (\S+):/, type: "STOCK", doc: "quality" },
  { re: /^Stock revaluation /, type: "STOCK", href: "/settings/books/valuation", label: "Stock revaluation" },
  { re: /^Expense (\S+) /, type: "EXPENSE", href: "/expenses", group: 1 },
  { re: /^(?:Credit|Debit) note (\S+) /, type: "NOTE", href: "/credit-notes", group: 1 },
  { re: /^Advance (\S+) /, type: "ADVANCE", doc: "advance" },
  { re: /^(?:Reversal of )?TDS challan (\S+)/, type: "TDS", href: "/tds/challans", group: 1 },
  { re: /\bTDS\b/, type: "TDS", href: "/tds", label: "TDS register" },
  { re: /^Opening balance (\S+) · /, type: "OPENING", href: "/settings/bank-accounts", group: 1 },
];

const DOC_HREF: Record<DocKind, string> = {
  payment: "/payments/", invoice: "/invoices/", bill: "/vendor-bills/", grn: "/grn/", salesReturn: "/sales-returns/",
  purchaseReturn: "/purchase-returns/", dispatch: "/dispatch/", deliveryChallan: "/delivery-challans/", stockEntry: "/stock-entries/",
  production: "/production/", advance: "/advances/", quality: "/quality/",
};

/** Module a reader needs to open a source document (the link is plain text otherwise). */
const DOC_MODULE: Record<DocKind, string> = {
  payment: "payments", invoice: "invoices", bill: "vendor-bills", grn: "grn", salesReturn: "sales-returns",
  purchaseReturn: "purchase-returns", dispatch: "dispatch", deliveryChallan: "delivery-challans", stockEntry: "stock-entries",
  production: "production", advance: "advances", quality: "quality",
};

async function idsByNumber(db: DbClient, kind: DocKind, numbers: string[]): Promise<Map<string, number>> {
  if (!numbers.length) return new Map();
  const where = { number: { in: numbers } };
  const select = { id: true, number: true } as const;
  let rows: { id: number; number: string }[] = [];
  switch (kind) {
    case "payment": rows = await db.payment.findMany({ where, select }); break;
    case "invoice": rows = await db.salesInvoice.findMany({ where, select }); break;
    case "bill": rows = await db.vendorBill.findMany({ where, select }); break;
    case "grn": rows = await db.gRN.findMany({ where, select }); break;
    case "salesReturn": rows = await db.salesReturn.findMany({ where, select }); break;
    case "purchaseReturn": rows = await db.purchaseReturn.findMany({ where, select }); break;
    case "dispatch": rows = await db.dispatchChallan.findMany({ where, select }); break;
    case "deliveryChallan": rows = await db.deliveryChallan.findMany({ where, select }); break;
    case "stockEntry": rows = await db.stockEntry.findMany({ where, select }); break;
    case "production": rows = await db.productionBatch.findMany({ where, select }); break;
    case "advance": rows = await db.partyAdvance.findMany({ where, select }); break;
    case "quality": rows = await db.qualityCheck.findMany({ where, select }); break;
  }
  return new Map(rows.map((r) => [r.number, r.id]));
}

export type DayBookLine = { accountId: number; code: string; name: string; debit: number; credit: number; notes: string | null };

export type DayBookRow = {
  id: number;
  number: string;
  /** IST business day, YYYY-MM-DD. */
  day: string;
  narration: string | null;
  type: VoucherType;
  typeLabel: string;
  origin: JournalOrigin["kind"];
  /** The document that posted the journal (href null when there is no page or the reader cannot open it). */
  source: { label: string; href: string | null } | null;
  lines: DayBookLine[];
  total: number;
};

export type DayBook = {
  period: ReportPeriod;
  type: VoucherType | null;
  rows: DayBookRow[];
  totals: { count: number; debit: number; credit: number };
  /** Voucher counts per type over the whole period (before the type filter). */
  byType: Partial<Record<VoucherType, number>>;
};

type Classified = { type: VoucherType; doc?: { kind: DocKind; number: string }; href?: string; label?: string };

function classify(narration: string | null): Classified | null {
  const n = (narration ?? "").trim();
  for (const rule of RULES) {
    const m = rule.re.exec(n);
    if (!m) continue;
    const type = typeof rule.type === "function" ? rule.type(m) : rule.type;
    if (rule.doc) return { type, doc: { kind: rule.doc, number: m[1].replace(/[,:;.]+$/, "") } };
    const label = rule.label ?? (rule.group ? m[rule.group] : undefined);
    return { type, href: rule.href, label };
  }
  return null;
}

/**
 * The day book of `period`: POSTED journals in date order with their lines, voucher type and
 * source document. `type` keeps one voucher type; `role` (optional) hides links the reader cannot open.
 */
export async function dayBookData(
  db: DbClient,
  period: ReportPeriod,
  type: VoucherType | null = null,
  role?: string,
): Promise<DayBook> {
  const where = { status: "POSTED" as const, date: { gte: istDayStart(period.from), lt: istDayEnd(period.to) } };
  const count = await db.journalEntry.count({ where });
  if (count > MAX_ENTRIES) throw new HttpError(`The period has ${count} journals: choose a shorter period (at most ${MAX_ENTRIES})`, 422);
  const [entries, cashBank] = await Promise.all([
    db.journalEntry.findMany({
      where,
      orderBy: [{ date: "asc" }, { id: "asc" }],
      select: {
        id: true, number: true, date: true, narration: true, reversalOfId: true, totalDebit: true,
        reversalOf: { select: { id: true, number: true } },
        lines: { orderBy: { id: "asc" }, select: { accountId: true, debit: true, credit: true, notes: true, account: { select: { code: true, name: true } } } },
      },
    }),
    db.account.findMany({ where: { OR: [{ isBank: true }, { isCash: true }, { code: { in: [DEFAULT_BANK_CODE, DEFAULT_CASH_CODE] } }] }, select: { id: true } }),
  ]);
  const liquid = new Set(cashBank.map((a) => a.id));

  const staged: { e: (typeof entries)[number]; origin: JournalOrigin; c: Classified }[] = [];
  for (const e of entries) {
    const origin = await journalOrigin(e, db);
    let c: Classified;
    if (origin.kind === "MANUAL") {
      const contra = e.lines.length >= 2 && e.lines.every((l) => liquid.has(l.accountId));
      c = { type: contra ? "CONTRA" : "JOURNAL" };
    } else if (origin.kind === "REVERSAL") {
      c = { type: "JOURNAL", label: e.reversalOf ? `Reversal of ${e.reversalOf.number}` : "Reversal", href: e.reversalOf ? `/journals/${e.reversalOf.id}` : undefined };
    } else {
      const fromNarration = classify(e.narration);
      if (origin.kind === "LINKED") {
        c = fromNarration && fromNarration.doc
          ? fromNarration
          : { type: /TDS/.test(origin.what) ? "TDS" : "ADVANCE", href: origin.href ?? undefined, label: origin.what };
      } else {
        c = fromNarration ?? { type: "OTHER" };
      }
    }
    staged.push({ e, origin, c });
  }

  // Resolve document numbers to ids, one query per document kind.
  const wanted = new Map<DocKind, Set<string>>();
  for (const s of staged) {
    if (!s.c.doc) continue;
    const set = wanted.get(s.c.doc.kind) ?? new Set<string>();
    set.add(s.c.doc.number);
    wanted.set(s.c.doc.kind, set);
  }
  const ids = new Map<DocKind, Map<string, number>>();
  for (const [kind, numbers] of wanted) ids.set(kind, await idsByNumber(db, kind, [...numbers]));
  const canOpen = (module: string) => !role || can(role, module, "read");

  const byType: Partial<Record<VoucherType, number>> = {};
  const rows: DayBookRow[] = [];
  for (const { e, origin, c } of staged) {
    byType[c.type] = (byType[c.type] ?? 0) + 1;
    if (type && c.type !== type) continue;
    let source: DayBookRow["source"] = null;
    if (c.doc) {
      const id = ids.get(c.doc.kind)?.get(c.doc.number);
      source = { label: c.doc.number, href: id && canOpen(DOC_MODULE[c.doc.kind]) ? `${DOC_HREF[c.doc.kind]}${id}` : null };
    } else if (origin.kind === "MANUAL") {
      source = { label: "Manual journal", href: canOpen("journals") ? `/journals/${e.id}` : null };
    } else if (c.href || c.label) {
      source = { label: c.label ?? VOUCHER_TYPE_LABELS[c.type], href: c.href ?? null };
    }
    const lines = e.lines.map((l) => ({
      accountId: l.accountId, code: l.account.code, name: l.account.name, debit: r2(Number(l.debit)), credit: r2(Number(l.credit)), notes: l.notes,
    }));
    rows.push({
      id: e.id, number: e.number, day: istDayOf(e.date) ?? "", narration: e.narration,
      type: c.type, typeLabel: VOUCHER_TYPE_LABELS[c.type], origin: origin.kind, source, lines,
      total: r2(lines.reduce((s, l) => s + l.debit, 0)),
    });
  }
  const debit = r2(rows.reduce((s, r) => s + r.lines.reduce((t, l) => t + l.debit, 0), 0));
  const credit = r2(rows.reduce((s, r) => s + r.lines.reduce((t, l) => t + l.credit, 0), 0));
  return { period, type, rows, totals: { count: rows.length, debit, credit }, byType };
}

export function dayBookCsv(book: DayBook): string {
  const out: unknown[][] = [];
  for (const r of book.rows) {
    for (const l of r.lines) {
      out.push([r.day, r.number, r.typeLabel, r.source?.label ?? "", r.narration ?? "", l.code, l.name, l.debit || "", l.credit || "", l.notes ?? ""]);
    }
  }
  out.push(["", "", "", "", `Total (${book.totals.count} vouchers)`, "", "", book.totals.debit, book.totals.credit, ""]);
  return buildCsv(["Date", "Voucher", "Type", "Source", "Narration", "Account code", "Account", "Debit", "Credit", "Line notes"], out);
}

/** GET /reports/day-book?from&to&type&format=json|csv (reports:read). */
export async function dayBook(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  try {
    const sp = req.nextUrl.searchParams;
    const format = (sp.get("format") ?? "json").trim().toLowerCase();
    if (format !== "json" && format !== "csv") return bad("Format must be json or csv", 400);
    const rawType = sp.get("type")?.trim() ?? "";
    const type = rawType ? parseVoucherType(rawType) : null;
    if (rawType && !type) return bad(`Unknown voucher type ${rawType}`, 400);
    const period = await resolvePeriod({ from: sp.get("from"), to: sp.get("to") }, prisma, "month");
    const book = await dayBookData(prisma, period, type, user.role);
    if (format === "csv") {
      return new NextResponse(`\uFEFF${dayBookCsv(book)}`, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="day-book-${type ? `${type.toLowerCase()}-` : ""}${period.from}-to-${period.to}.csv"`,
        },
      });
    }
    return ok(book);
  } catch (err) {
    return errorResponse(err);
  }
}
