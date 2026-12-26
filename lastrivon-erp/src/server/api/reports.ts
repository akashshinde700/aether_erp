import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type { AccountType, Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { audit, bad, HttpError, ok } from "@/lib/api";
import { stockByItem } from "@/lib/stock";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { POSTED_VENDOR_BILL_STATUSES } from "@/lib/vendorBill";
import { AGING_BUCKETS, AGING_KIND_LABELS, NOT_DUE_LABEL, istDay, loadLedgerAging, type LedgerAging, type LedgerAgingRow } from "@/lib/aging";
import { noteLedgerSide } from "@/lib/partyLedger";
import { atpSummary } from "@/lib/reservations";
import { OPEN_MR_STATUSES } from "@/lib/materialRequirements";
import { scoreVendor, type VendorRisk } from "@/lib/vendorScore";
import { fyOf, fyRange, getControls } from "@/lib/controls";
import { todayISO } from "@/lib/format";
import { buildCsv } from "@/lib/csv";
import { isExportSupply, isLutSupply, lineGross } from "@/lib/salesPricing";
import {
  ddmmyyyy,
  invoiceChargeSplit,
  invoiceLineSplit,
  isB2clInvoice,
  isCustomerOutwardNote,
  isIsoDateOnly,
  noteRateSplit,
  type NoteRateSplit,
  isPrivateTallyHost,
  periodBounds,
  r2,
  r3,
  tally8,
  tallyStockItemName,
  xmlEscape,
  ymd,
} from "@/lib/gst-tally";

const MAX_TALLY_XML_BYTES = 5 * 1024 * 1024;
const MAX_TALLY_ROWS = 500;
const MAX_TALLY_VOUCHER_DAYS = 92;

const TALLY_LEDGERS = {
  sales: "Sales Account",
  cgst: "Output CGST",
  sgst: "Output SGST",
  igst: "Output IGST",
  round: "Round Off",
  // Round 6: invoice freight / packing charges (GL 4150).
  freight: "Freight & Packing Recovered",
};

function xmlResponse(xml: string, filename: string): NextResponse {
  if (Buffer.byteLength(xml, "utf8") > MAX_TALLY_XML_BYTES) {
    return bad("Tally XML exceeds the 5 MB safety limit; split the export into smaller ranges", 413);
  }
  return new NextResponse(xml, {
    status: 200,
    headers: {
      "content-type": "text/xml; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
    },
  });
}

async function periodInvoices(start: Date, end: Date) {
  return prisma.salesInvoice.findMany({
    where: {
      date: { gte: start, lte: end },
      status: { in: POSTED_INVOICE_STATUSES },
    },
    include: { party: true, lines: { include: { item: { include: { uom: true } } } } },
    orderBy: { number: "asc" },
  });
}

// ── Shared query parsing, IST day bounds and CSV responses ─────────────────────

const DAY_MS = 86_400_000;
const isoDay = (label: string) =>
  z.string().trim().refine(isIsoDateOnly, { message: `${label} must be a valid YYYY-MM-DD date` });
const formatParam = z.enum(["json", "csv"], { message: "Format must be json or csv" }).default("json");

/** Query string → plain object (blank values dropped), validated; a bad value is a 400 carrying the zod messages. */
function parseQuery<S extends z.ZodType>(schema: S, sp: URLSearchParams): z.infer<S> {
  const raw: Record<string, string> = {};
  for (const [k, v] of sp.entries()) if (v.trim() !== "") raw[k] = v;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(parsed.error.issues.map((i) => i.message).join("; "), 400);
  return parsed.data;
}

/** Runs a report handler, turning an HttpError into its JSON error response. */
async function guard(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof HttpError) return bad(e.message, e.status);
    throw e;
  }
}

function denyReports(user: SessionUser): Response | null {
  return can(user.role, "reports", "read") ? null : bad(`Your role (${user.role}) cannot read reports`, 403);
}

/** The instant the IST business day `day` (YYYY-MM-DD) starts. */
export function istDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000+05:30`);
}

/** The instant after the IST business day `day` ends (use with `lt`). */
export function istDayEnd(day: string): Date {
  return new Date(istDayStart(day).getTime() + DAY_MS);
}

function csvResponse(csv: string, filename: string): NextResponse {
  return new NextResponse(`\uFEFF${csv}`, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
    },
  });
}

// ── General ledger ─────────────────────────────────────────────────────────────

const GL_DEFAULT_PAGE_SIZE = 200;

const glQuery = z.object({
  accountId: z.coerce.number().int().positive({ message: "accountId must be a positive whole number" }).optional(),
  from: isoDay("from").optional(),
  to: isoDay("to").optional(),
  page: z.coerce.number().int().min(1, { message: "page must be 1 or more" }).max(1_000_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(1000, { message: "pageSize can be at most 1000" }).optional(),
  format: formatParam,
});

export type GlRow = {
  id: number;
  journalId: number;
  /** Journal date as stored. */
  date: Date;
  /** IST business day of the journal (YYYY-MM-DD). */
  day: string;
  number: string;
  narration: string | null;
  accountId: number;
  account: string;
  notes: string | null;
  debit: number;
  credit: number;
  /** Running balance (Dr − Cr), starting from the opening balance brought forward. */
  balance: number;
};

export type GeneralLedger = {
  account: { id: number; code: string; name: string; type: string } | null;
  from: string | null;
  to: string | null;
  /**
   * Balance (Dr − Cr) of the account(s) before `from`; 0 without `from`. For one income or
   * expense account only the entries since its financial year's start (`openingSince`) count.
   */
  opening: number;
  /** First IST day the opening counts from; null when it counts every earlier entry. */
  openingSince: string | null;
  closing: number;
  /** Totals over the whole filtered range, not only the page. */
  totalDebit: number;
  totalCredit: number;
  count: number;
  /** The page served (a page past the end is served as the last page); null when not paged. */
  page: number | null;
  pageSize: number | null;
  pages: number;
  rows: GlRow[];
};

export type GeneralLedgerOptions = { accountId?: number; from?: string; to?: string; page?: number; pageSize?: number };

/**
 * POSTED journal lines (one account or all) between IST days `from` and `to`, oldest first, with the
 * opening balance brought forward and a running balance. With `page`, only that page of rows is
 * returned (the running balance still counts every earlier row); without it, every row.
 */
export async function generalLedgerData(db: DbClient, opts: GeneralLedgerOptions = {}): Promise<GeneralLedger> {
  if (opts.from && !isIsoDateOnly(opts.from)) throw new HttpError("from must be a valid YYYY-MM-DD date", 400);
  if (opts.to && !isIsoDateOnly(opts.to)) throw new HttpError("to must be a valid YYYY-MM-DD date", 400);
  if (opts.from && opts.to && opts.from > opts.to) throw new HttpError("from must be on or before to", 422);
  const account = opts.accountId
    ? await db.account.findUnique({ where: { id: opts.accountId }, select: { id: true, code: true, name: true, type: true } })
    : null;
  if (opts.accountId && !account) throw new HttpError("Account not found", 404);

  const accountWhere: Prisma.JournalLineWhereInput = opts.accountId ? { accountId: opts.accountId } : {};
  let opening = 0;
  let openingSince: string | null = null;
  if (opts.from) {
    // Income and expense accounts start every financial year at nil, as in the trial balance:
    // their opening counts only this financial year's entries before `from`.
    if (account && isPlType(account.type)) {
      const { fyStartMonth } = await getControls(db);
      openingSince = fyDays(fyOf(opts.from, fyStartMonth), fyStartMonth).from;
    }
    const agg = await db.journalLine.aggregate({
      where: {
        ...accountWhere,
        journalEntry: { status: "POSTED", date: { ...(openingSince ? { gte: istDayStart(openingSince) } : {}), lt: istDayStart(opts.from) } },
      },
      _sum: { debit: true, credit: true },
    });
    opening = r2(Number(agg._sum.debit ?? 0) - Number(agg._sum.credit ?? 0));
  }
  const where: Prisma.JournalLineWhereInput = {
    ...accountWhere,
    journalEntry: {
      status: "POSTED",
      date: { ...(opts.from ? { gte: istDayStart(opts.from) } : {}), ...(opts.to ? { lt: istDayEnd(opts.to) } : {}) },
    },
  };
  const orderBy: Prisma.JournalLineOrderByWithRelationInput[] = [{ journalEntry: { date: "asc" } }, { journalEntryId: "asc" }, { id: "asc" }];
  const amounts = await db.journalLine.findMany({ where, orderBy, select: { debit: true, credit: true } });
  let totalDebit = 0;
  let totalCredit = 0;
  for (const a of amounts) {
    totalDebit += Number(a.debit);
    totalCredit += Number(a.credit);
  }
  totalDebit = r2(totalDebit);
  totalCredit = r2(totalCredit);

  const count = amounts.length;
  const pageSize = opts.page ? (opts.pageSize ?? GL_DEFAULT_PAGE_SIZE) : null;
  const pages = pageSize ? Math.max(1, Math.ceil(count / pageSize)) : 1;
  // A page past the end shows the last page rather than an empty one.
  const page = opts.page ? Math.min(opts.page, pages) : null;
  const skip = page && pageSize ? (page - 1) * pageSize : 0;
  let balance = opening;
  for (const a of amounts.slice(0, skip)) balance = r2(balance + Number(a.debit) - Number(a.credit));

  const lines = await db.journalLine.findMany({
    where,
    orderBy,
    ...(pageSize ? { skip, take: pageSize } : {}),
    select: {
      id: true, debit: true, credit: true, notes: true, accountId: true,
      account: { select: { code: true, name: true } },
      journalEntry: { select: { id: true, number: true, date: true, narration: true } },
    },
  });
  const rows: GlRow[] = lines.map((r) => {
    const debit = r2(Number(r.debit));
    const credit = r2(Number(r.credit));
    balance = r2(balance + debit - credit);
    return {
      id: r.id,
      journalId: r.journalEntry.id,
      date: r.journalEntry.date,
      day: istDay(r.journalEntry.date) ?? "",
      number: r.journalEntry.number,
      narration: r.journalEntry.narration,
      accountId: r.accountId,
      account: `${r.account.code} · ${r.account.name}`,
      notes: r.notes,
      debit,
      credit,
      balance,
    };
  });
  return {
    account: account ? { id: account.id, code: account.code, name: account.name, type: account.type } : null,
    from: opts.from ?? null,
    to: opts.to ?? null,
    opening,
    openingSince,
    closing: r2(opening + totalDebit - totalCredit),
    totalDebit,
    totalCredit,
    count,
    page,
    pageSize,
    pages,
    rows,
  };
}

/** GET /reports/general-ledger?accountId&from&to&page&pageSize&format=json|csv */
export async function generalLedger(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(glQuery, req.nextUrl.searchParams);
    const gl = await generalLedgerData(prisma, q);
    if (q.format === "csv") {
      const rows: unknown[][] = [];
      if (gl.from) rows.push([gl.from, "", gl.account ? `${gl.account.code} · ${gl.account.name}` : "All accounts", "Opening balance brought forward", "", "", gl.opening]);
      for (const r of gl.rows) rows.push([r.day, r.number, r.account, r.narration ?? r.notes ?? "", r.debit, r.credit, r.balance]);
      rows.push(["", "", "", "Total", gl.totalDebit, gl.totalCredit, gl.closing]);
      const name = gl.account ? gl.account.code : "all";
      return csvResponse(
        buildCsv(["Date", "Voucher", "Account", "Narration", "Debit", "Credit", "Balance"], rows),
        `general-ledger-${name}-${gl.from ?? "start"}-to-${gl.to ?? todayISO()}.csv`,
      );
    }
    return ok(gl);
  });
}

type B2bInvoiceEntry = {
  inum: string;
  idt: string;
  val: number;
  pos: number;
  rchrg: boolean;
  inv_typ: string;
  itms: { num: number; itm_det: { rt: number; txval: number; camt: number; samt: number; iamt: number; csamt: number; hsn: string } }[];
};

type NoteItem = { num: number; itm_det: { rt: number; txval: number; camt: number; samt: number; iamt: number; csamt: number } };

/** POSTED customer-side credit AND debit notes in the period, with their source documents for rate-wise splits. */
async function periodOutwardNotes(start: Date, end: Date) {
  const raw = await prisma.creditDebitNote.findMany({
    where: { status: "POSTED", date: { gte: start, lte: end } },
    include: { party: true },
    orderBy: { number: "asc" },
  });
  const notes = raw.filter((n) => isCustomerOutwardNote(n));
  const invoiceIds = [...new Set(notes.filter((n) => n.refType === "INVOICE" && n.refId).map((n) => n.refId as number))];
  const returnIds = [...new Set(notes.filter((n) => n.refType === "SALES_RETURN" && n.refId).map((n) => n.refId as number))];
  const [sourceInvoices, sourceReturns] = await Promise.all([
    invoiceIds.length
      ? prisma.salesInvoice.findMany({ where: { id: { in: invoiceIds } }, include: { party: true, lines: { include: { item: { include: { uom: true } } } } } })
      : Promise.resolve([]),
    returnIds.length
      ? prisma.salesReturn.findMany({
        where: { id: { in: returnIds } },
        include: { invoice: { include: { party: true } }, lines: { include: { item: { include: { uom: true } } } } },
      })
      : Promise.resolve([]),
  ]);
  const invoiceById = new Map(sourceInvoices.map((inv) => [inv.id, inv]));
  const returnById = new Map(sourceReturns.map((ret) => [ret.id, ret]));
  return notes.map((note) => {
    const sign = note.kind === "DEBIT" ? 1 : -1;
    const sourceInvoice = note.refType === "INVOICE" && note.refId ? invoiceById.get(note.refId) : undefined;
    const sourceReturn = note.refType === "SALES_RETURN" && note.refId ? returnById.get(note.refId) : undefined;
    const split = sourceReturn
      ? noteRateSplit(note, invoiceLineSplit(sourceReturn), true)
      : noteRateSplit(note, sourceInvoice ? invoiceLineSplit(sourceInvoice) : null);
    const originalInvoice = sourceInvoice ?? sourceReturn?.invoice ?? null;
    return { note, sign, split, originalInvoice, sourced: Boolean(sourceInvoice || sourceReturn) };
  });
}

function noteItems(split: NoteRateSplit[]): NoteItem[] {
  return split.map((row, index) => ({
    num: index + 1,
    itm_det: { rt: row.rt, txval: row.txval, camt: row.camt, samt: row.samt, iamt: row.iamt, csamt: 0 },
  }));
}

export async function gstr1(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const { start, end, fp } = periodBounds(req.nextUrl.searchParams.get("period"));
  const company = await prisma.company.findFirst();
  if (!company?.gstin) return bad("Set the company GSTIN on the Settings screen before exporting GST returns", 400);

  const [invoices, notes, cancelled] = await Promise.all([
    periodInvoices(start, end),
    // Supplier/jobwork notes are excluded; customer credit AND debit notes are included.
    periodOutwardNotes(start, end),
    prisma.salesInvoice.count({ where: { date: { gte: start, lte: end }, status: "CANCELLED" } }),
  ]);

  const warnings: string[] = [];
  const b2bMap = new Map<string, B2bInvoiceEntry[]>();
  const b2clMap = new Map<number, { inum: string; idt: string; val: number; itms: { num: number; itm_det: { rt: number; txval: number; iamt: number; csamt: number } }[] }[]>();
  const b2csMap = new Map<string, { pos: number; ty: string; rt: number; txval: number; camt: number; samt: number; iamt: number }>();
  const hsnMap = new Map<string, { hsn: string; uqc: string; rt: number; qty: number; txval: number; camt: number; samt: number; iamt: number }>();

  const addHsn = (row: { hsn: string | null; uqc: string; rt: number; qty: number; txval: number; camt: number; samt: number; iamt: number }, sign = 1) => {
    const hsnKey = `${row.hsn ?? ""}|${row.rt}`;
    const hsnRow = hsnMap.get(hsnKey) ?? { hsn: row.hsn ?? "", uqc: row.uqc, rt: row.rt, qty: 0, txval: 0, camt: 0, samt: 0, iamt: 0 };
    hsnRow.qty = r3(hsnRow.qty + sign * row.qty);
    hsnRow.txval = r2(hsnRow.txval + sign * row.txval);
    hsnRow.camt = r2(hsnRow.camt + sign * row.camt);
    hsnRow.samt = r2(hsnRow.samt + sign * row.samt);
    hsnRow.iamt = r2(hsnRow.iamt + sign * row.iamt);
    hsnMap.set(hsnKey, hsnRow);
  };
  const addB2cs = (pos: number, row: { rt: number; txval: number; camt: number; samt: number; iamt: number }, sign = 1) => {
    const key = `${pos}|${row.rt}`;
    const b2cs = b2csMap.get(key) ?? { pos, ty: "OE", rt: row.rt, txval: 0, camt: 0, samt: 0, iamt: 0 };
    b2cs.txval = r2(b2cs.txval + sign * row.txval);
    b2cs.camt = r2(b2cs.camt + sign * row.camt);
    b2cs.samt = r2(b2cs.samt + sign * row.samt);
    b2cs.iamt = r2(b2cs.iamt + sign * row.iamt);
    b2csMap.set(key, b2cs);
  };

  // Round 6: exports (6A), by export type: with payment of IGST (WPAY) or under LUT (WOPAY).
  const expMap = new Map<"WPAY" | "WOPAY", { inum: string; idt: string; val: number; itms: { rt: number; txval: number; iamt: number; csamt: number }[] }[]>();

  for (const inv of invoices) {
    // Round 6: freight / packing are reported as their own SAC rows (9965 / 9985) at their GST rate.
    const items = [...invoiceLineSplit(inv), ...invoiceChargeSplit(inv)];
    // Round 6: the invoice's place of supply, else the customer's state.
    const pos = inv.placeOfSupplyStateCode ?? inv.party.stateCode ?? company.stateCode;
    const supplyType = inv.supplyType ?? "B2B";

    for (const it of items) {
      if (!it.hsn) {
        warnings.push(`${it.itemCode || `line ${it.num}`} (${inv.number}): no HSN code on item master — grouped under blank HSN`);
      }
      addHsn(it);
    }

    if (isExportSupply(supplyType)) {
      const expTyp = isLutSupply(supplyType) ? "WOPAY" : "WPAY";
      const arr = expMap.get(expTyp) ?? [];
      arr.push({
        inum: inv.number,
        idt: ymd(new Date(inv.date)),
        val: r2(Number(inv.total)),
        itms: items.map((it) => ({ rt: it.rt, txval: it.txval, iamt: it.iamt, csamt: 0 })),
      });
      expMap.set(expTyp, arr);
    } else if (inv.party.gstin) {
      // SEZ supplies (with / without payment) and deemed exports are B2B rows of their own invoice type.
      const invTyp = supplyType === "SEZWP" ? "SEWP" : supplyType === "SEZWOP" ? "SEWOP" : supplyType === "DEXP" ? "DE" : "R";
      const arr = b2bMap.get(inv.party.gstin) ?? [];
      arr.push({
        inum: inv.number,
        idt: ymd(new Date(inv.date)),
        val: r2(Number(inv.total)),
        pos,
        rchrg: false,
        inv_typ: invTyp,
        itms: items.map((it) => ({
          num: it.num,
          itm_det: { rt: it.rt, txval: it.txval, camt: it.camt, samt: it.samt, iamt: it.iamt, csamt: 0, hsn: it.hsn ?? "" },
        })),
      });
      b2bMap.set(inv.party.gstin, arr);
    } else if (isB2clInvoice({ total: inv.total, party: { gstin: inv.party.gstin, stateCode: pos } }, company.stateCode)) {
      // Large inter-state B2C invoices are reported invoice-wise (B2CL), not in B2CS.
      const arr = b2clMap.get(pos) ?? [];
      arr.push({
        inum: inv.number,
        idt: ymd(new Date(inv.date)),
        val: r2(Number(inv.total)),
        itms: items.map((it) => ({ num: it.num, itm_det: { rt: it.rt, txval: it.txval, iamt: it.iamt, csamt: 0 } })),
      });
      b2clMap.set(pos, arr);
    } else {
      // Group unregistered B2CS outward supplies by (POS, GST rate)
      for (const it of items) addB2cs(pos, it);
    }
  }

  const cdnr: {
    ctin: string; typ: "C" | "D"; nt_num: string; nt_dt: string; val: number; pos: number; itms: NoteItem[];
  }[] = [];
  const cdnur: { typ: "B2CL"; ntty: "C" | "D"; nt_num: string; nt_dt: string; val: number; pos: number; itms: NoteItem[] }[] = [];
  for (const { note, sign, split, originalInvoice, sourced } of notes) {
    const pos = note.party.stateCode ?? company.stateCode;
    const typ = note.kind === "DEBIT" ? "D" : "C";
    // HSN summary (Table 12) is reported net of credit/debit notes.
    for (const row of split) addHsn(row, sign);
    if (!sourced) {
      warnings.push(`${note.number}: no source invoice/return — netted in the HSN summary under blank HSN at the rate implied by its tax split`);
    }
    if (note.party.gstin) {
      cdnr.push({
        ctin: note.party.gstin, typ, nt_num: note.number, nt_dt: ymd(new Date(note.date)),
        val: r2(Number(note.amount)), pos, itms: noteItems(split),
      });
    } else if (originalInvoice && isB2clInvoice(originalInvoice, company.stateCode)) {
      cdnur.push({
        typ: "B2CL", ntty: typ, nt_num: note.number, nt_dt: ymd(new Date(note.date)),
        val: r2(Number(note.amount)), pos, itms: noteItems(split),
      });
    } else {
      // Notes to unregistered buyers are netted into B2CS for the same POS and rate.
      for (const row of split) addB2cs(pos, row, sign);
    }
  }

  const numbers = invoices.map((i) => i.number);
  const filing = {
    gstin: company.gstin,
    fp,
    b2b: [...b2bMap.entries()].map(([ctin, inv]) => ({ ctin, inv })),
    b2cl: [...b2clMap.entries()].map(([pos, inv]) => ({ pos, inv })),
    b2cs: [...b2csMap.values()].filter((r) => r.txval !== 0 || r.camt !== 0 || r.samt !== 0 || r.iamt !== 0),
    exp: [...expMap.entries()].map(([exp_typ, inv]) => ({ exp_typ, inv })),
    cdnr,
    cdnur,
    hsn: [...hsnMap.values()],
    doc_issue:
      invoices.length || cancelled
        ? {
            doc_typ: "Invoice",
            doc_num: `${numbers[0] ?? "—"} to ${numbers[numbers.length - 1] ?? "—"}`,
            from: numbers[0] ?? "—",
            to: numbers[numbers.length - 1] ?? "—",
            total: invoices.length,
            cancelled,
          }
        : null,
  };
  return ok({ filing, warnings, period: fp, invoiceCount: invoices.length, company: { gstin: company.gstin, name: company.name } });
}

export async function gstr3b(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const { start, end, fp } = periodBounds(req.nextUrl.searchParams.get("period"));
  const company = await prisma.company.findFirst();
  if (!company?.gstin) return bad("Set the company GSTIN on the Settings screen before exporting GST returns", 400);

  const [invoices, rawNotes] = await Promise.all([
    periodInvoices(start, end),
    prisma.creditDebitNote.findMany({
      where: { status: "POSTED", date: { gte: start, lte: end } },
      include: { party: true },
    }),
  ]);

  const notes = rawNotes.filter((n) => isCustomerOutwardNote(n));
  let txval = 0;
  let camt = 0;
  let samt = 0;
  let iamt = 0;
  const unreg = new Map<number, { pos: number; txval: number; camt: number; samt: number; iamt: number }>();

  // Round 6: zero-rated supplies (SEZ / exports, with or without IGST) are Table 3.1(b), not 3.1(a).
  const zero = { txval: 0, iamt: 0, camt: 0, samt: 0, csamt: 0 };
  for (const inv of invoices) {
    // Round 6: the taxable value includes the invoice's freight and packing charges.
    const t = r2(Number(inv.subtotal) - Number(inv.discount) + Number(inv.freight ?? 0) + Number(inv.packing ?? 0));
    const supplyType = inv.supplyType ?? "B2B";
    if (supplyType === "SEZWP" || supplyType === "SEZWOP" || isExportSupply(supplyType)) {
      zero.txval = r2(zero.txval + t);
      zero.iamt = r2(zero.iamt + Number(inv.igst));
      continue;
    }
    txval = r2(txval + t);
    camt = r2(camt + Number(inv.cgst));
    samt = r2(samt + Number(inv.sgst));
    iamt = r2(iamt + Number(inv.igst));
    const invPos = inv.placeOfSupplyStateCode ?? inv.party.stateCode ?? company.stateCode;
    if (!inv.party.gstin && invPos !== company.stateCode) {
      const pos = invPos;
      const row = unreg.get(pos) ?? { pos, txval: 0, camt: 0, samt: 0, iamt: 0 };
      row.txval = r2(row.txval + t);
      row.iamt = r2(row.iamt + Number(inv.igst));
      unreg.set(pos, row);
    }
  }

  // Notes carry their own taxable value and GST split (subtotal/cgst/sgst/igst),
  // which may be zero for legacy rows — derive that from amount when absent.
  // Credit notes reduce outward supplies (3.1(a)); debit notes add to them.
  const emptyTax = () => ({ txval: 0, cgst: 0, sgst: 0, igst: 0, total: 0 });
  const noteTax = { CREDIT: emptyTax(), DEBIT: emptyTax() };
  for (const n of notes) {
    const kind = n.kind === "DEBIT" ? "DEBIT" : "CREDIT";
    const sign = kind === "DEBIT" ? 1 : -1;
    const acc = noteTax[kind];
    const amount = r2(Number(n.amount));
    const subtotal = r2(Number(n.subtotal));
    const cgst = r2(Number(n.cgst));
    const sgst = r2(Number(n.sgst));
    const igst = r2(Number(n.igst));
    const hasBreakdown = subtotal !== 0 || cgst !== 0 || sgst !== 0 || igst !== 0;
    acc.txval = r2(acc.txval + (hasBreakdown ? subtotal : amount));
    acc.cgst = r2(acc.cgst + (hasBreakdown ? cgst : 0));
    acc.sgst = r2(acc.sgst + (hasBreakdown ? sgst : 0));
    acc.igst = r2(acc.igst + (hasBreakdown ? igst : 0));
    acc.total = r2(acc.total + amount);
    if (!n.party.gstin && (n.party.stateCode ?? company.stateCode) !== company.stateCode) {
      const pos = n.party.stateCode ?? company.stateCode;
      const row = unreg.get(pos) ?? { pos, txval: 0, camt: 0, samt: 0, iamt: 0 };
      row.txval = r2(row.txval + sign * (hasBreakdown ? subtotal : amount));
      row.iamt = r2(row.iamt + sign * (hasBreakdown ? igst : 0));
      row.camt = r2(row.camt + sign * (hasBreakdown ? cgst : 0));
      unreg.set(pos, row);
    }
  }
  const cn = noteTax.CREDIT;
  const dn = noteTax.DEBIT;
  // Table 4 ITC and 3.1(d) inward reverse charge from posted bills, expenses, supplier notes and billed returns.
  const itc = await inwardItc(prisma, start, end, company.stateCode);
  const rcm = itc.reverseCharge;

  return ok({
    worksheet: {
      fp,
      gstin: company.gstin,
      sup_details: {
        osup_det: {
          txval: r2(txval - cn.txval + dn.txval),
          iamt: r2(iamt - cn.igst + dn.igst),
          camt: r2(camt - cn.cgst + dn.cgst),
          samt: r2(samt - cn.sgst + dn.sgst),
        },
        osup_zero: zero,
        isup_rev: { txval: rcm.txval, iamt: rcm.iamt, camt: rcm.camt, samt: rcm.samt, csamt: rcm.csamt },
      },
      inter_sup: { unreg_details: [...unreg.values()].filter((row) => Object.values(row).some((v) => v !== row.pos)) },
      itc_elg: itcElgJson(itc),
      note: "Draft worksheet only: customer outward credit notes are netted using their stored taxable value and CGST/SGST/IGST split (debit notes are added the same way), and unregistered outward supplies are adjusted by notes issued to unregistered buyers. Input tax credit, reverse charge, interest, and prior-period adjustments must be verified by an accountant before filing.",
    },
    period: fp,
    creditNoteValue: cn.total,
    creditNoteTax: { txval: cn.txval, cgst: cn.cgst, sgst: cn.sgst, igst: cn.igst },
    debitNoteValue: dn.total,
    debitNoteTax: { txval: dn.txval, cgst: dn.cgst, sgst: dn.sgst, igst: dn.igst },
    itc,
    itcWarnings: itc.warnings,
  });
}

export async function eInvoiceJson(id: number, user: SessionUser): Promise<Response> {
  if (!can(user.role, "invoices", "read")) return bad(`Your role (${user.role}) cannot read invoices`, 403);
  const company = await prisma.company.findFirst();
  if (!company?.gstin) return bad("Set the company GSTIN on the Settings screen before exporting e-invoices", 400);
  const inv = await prisma.salesInvoice.findUnique({
    where: { id },
    include: { party: true, lines: { include: { item: { include: { uom: true } } } } },
  });
  if (!inv) return bad("Invoice not found", 404);
  if (inv.status === "DRAFT" || inv.status === "CANCELLED") return bad("Only an issued invoice has an e-invoice", 409);

  const items = invoiceLineSplit(inv);
  // Round 6: freight / packing as service lines (SAC 9965 / 9985) — taxable at their own rate, so
  // item rows rather than OthChrg (which is untaxed, outside the assessable value).
  const charges = invoiceChargeSplit(inv);
  const warnings = items.filter((it) => !it.hsn).map((it) => `${it.itemCode}: no HSN code on the item master`);
  // Round 6: supply type and place of supply as stored on the invoice (exports: "Other country" 96, buyer URP).
  const supplyType = inv.supplyType ?? "B2B";
  const exported = isExportSupply(supplyType);
  const pos = inv.placeOfSupplyStateCode ?? (exported ? 96 : inv.party.stateCode ?? company.stateCode);
  if (supplyType === "B2C") warnings.push(`${inv.number} is a B2C supply — e-invoicing applies to registered buyers, SEZ and exports only`);
  if (exported) warnings.push(`${inv.number} is an export — add the shipping bill, port and country (ExpDtls) before uploading`);
  const out = {
    Version: "1.1",
    TranDtls: { TaxSch: "GST", SupTyp: supplyType === "B2C" ? "B2B" : supplyType, RegRev: "N", IgstOnIntra: "N" },
    DocDtls: { Typ: "INV", No: inv.number, Dt: ddmmyyyy(new Date(inv.date)) },
    SellerDtls: {
      Gstin: company.gstin,
      LglNm: company.name,
      Addr1: company.addressLine ?? "",
      City: company.city ?? "",
      Pin: company.pincode ?? "",
      StateCode: company.stateCode,
    },
    BuyerDtls: {
      Gstin: exported ? "URP" : inv.party.gstin ?? "",
      LglNm: inv.party.name,
      Addr1: inv.party.addressLine ?? "",
      City: inv.party.city ?? "",
      Pin: exported ? "999999" : inv.party.pincode ?? "",
      Pos: pos,
      Stcd: exported ? 96 : inv.party.stateCode ?? company.stateCode,
    },
    ItemList: [
      ...items.map((it, i) => {
        // Round 6: gross value and the discount on it (line discount + share of the header discount).
        const totAmt = lineGross(inv.lines[i].qty, inv.lines[i].rate);
        return {
          SlNo: String(i + 1),
          PrdDesc: inv.lines[i].item?.name ?? inv.lines[i].description,
          IsServc: inv.lines[i].item?.type === "SERVICE" ? "Y" : "N",
          HsnCode: it.hsn ?? "",
          Qty: it.qty,
          Unit: it.uqc,
          UnitPrice: Number(inv.lines[i].rate),
          TotAmt: totAmt,
          Discount: r2(Math.max(0, totAmt - it.txval)),
          AssAmt: it.txval,
          GstRt: it.rt,
          IgstAmt: it.iamt,
          CgstAmt: it.camt,
          SgstAmt: it.samt,
          RndOffAmt: i === 0 ? Number(inv.roundOff) : 0,
          TotItemVal: r2(it.txval + it.iamt + it.camt + it.samt),
        };
      }),
      ...charges.map((c, k) => ({
        SlNo: String(items.length + k + 1),
        PrdDesc: c.itemCode === "FREIGHT" ? "Freight charges" : "Packing charges",
        IsServc: "Y",
        HsnCode: c.hsn ?? "",
        Qty: 1,
        Unit: "OTH",
        UnitPrice: c.txval,
        TotAmt: c.txval,
        Discount: 0,
        AssAmt: c.txval,
        GstRt: c.rt,
        IgstAmt: c.iamt,
        CgstAmt: c.camt,
        SgstAmt: c.samt,
        RndOffAmt: 0,
        TotItemVal: r2(c.txval + c.iamt + c.camt + c.samt),
      })),
    ],
    ValDtls: {
      AssVal: r2(Number(inv.subtotal) - Number(inv.discount) + Number(inv.freight ?? 0) + Number(inv.packing ?? 0)),
      CgstVal: r2(Number(inv.cgst)),
      SgstVal: r2(Number(inv.sgst)),
      IgstVal: r2(Number(inv.igst)),
      RndOffAmt: Number(inv.roundOff),
      TotInvVal: Number(inv.total),
    },
  };
  return ok({ einvoice: out, warnings, invoiceNumber: inv.number });
}

// ── Receivables / payables aging ───────────────────────────────────────────────

const agingQuery = z.object({ asOf: isoDay("asOf").optional(), format: formatParam });

/** JSON shape of an aging row: dates as IST YYYY-MM-DD. */
export function agingRowJson(r: LedgerAgingRow) {
  return {
    key: r.key,
    kind: r.kind,
    kindLabel: AGING_KIND_LABELS[r.kind],
    id: r.id,
    number: r.number,
    partyId: r.partyId,
    party: r.party,
    partyCode: r.partyCode,
    date: istDay(r.date) ?? "",
    dueDate: r.dueDate ? istDay(r.dueDate) : null,
    total: r.total,
    paid: r.paid,
    returned: r.returned,
    noted: r.noted,
    outstanding: r.outstanding,
    age: r.age,
    bucket: r.bucket,
    notDue: r.notDue,
    overdue: r.overdue,
    status: r.status,
    ref: r.ref,
    href: r.href,
  };
}
export type AgingRowJson = ReturnType<typeof agingRowJson>;

/** JSON body of an aging report: rows, by-party and bucket totals, the not-yet-due amount and the ledger cross-check. */
export function agingJson(aging: LedgerAging) {
  return {
    side: aging.side,
    asOf: aging.asOf,
    buckets: AGING_BUCKETS,
    rows: aging.rows.map(agingRowJson),
    byParty: aging.byParty,
    totals: aging.totals,
    grand: aging.grand,
    notDue: aging.totals.notDue,
    notDueLabel: NOT_DUE_LABEL,
    overdue: aging.overdue,
    ledger: aging.ledger,
    warnings: aging.warnings,
  };
}

/**
 * Open receivables aged on IST day `asOf`: posted invoices net of payments, returns and invoice
 * notes, customer opening balances (DR +, CR −), unapplied advances and on-account receipts (−),
 * stand-alone notes and refunds. Balances are current; `asOf` only sets the day ages are counted on.
 */
export function receivablesAgingData(db: DbClient = prisma, asOf: string = todayISO()): Promise<LedgerAging> {
  return loadLedgerAging(db, "CUSTOMER", asOf);
}

/**
 * Open payables aged on IST day `asOf`: POSTED / PARTIALLY_PAID / PARTIALLY_RETURNED bills net of
 * payments (TDS included), billed returns and the bill's own supplier notes, due on the due date
 * (else bill date + the supplier's credit days); supplier opening balances (CR +, DR −), advances
 * paid and on-account payments (−). Its total equals computePartyBalances().payable.
 */
export function payablesAgingData(db: DbClient = prisma, asOf: string = todayISO()): Promise<LedgerAging> {
  return loadLedgerAging(db, "SUPPLIER", asOf);
}

/** GET /reports/receivables-aging?asOf&format=json|csv */
export async function receivablesAging(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(agingQuery, req.nextUrl.searchParams);
    const aging = await receivablesAgingData(prisma, q.asOf ?? todayISO());
    if (q.format === "csv") {
      const rows = aging.rows.map(agingRowJson);
      const csv = buildCsv(
        ["Invoice", "Customer", "Invoice date", "Due date", "Total", "Paid", "Returned", "Outstanding", "Age days", "Bucket"],
        rows.map((row) => [row.number, row.party, row.date, row.dueDate ?? "", row.total, row.paid, row.returned, row.outstanding, row.age, row.bucket]),
      );
      return csvResponse(csv, `receivables-aging-${aging.asOf}.csv`);
    }
    return ok(agingJson(aging));
  });
}

/** GET /reports/payables-aging?asOf&format=json|csv */
export async function payablesAging(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(agingQuery, req.nextUrl.searchParams);
    const aging = await payablesAgingData(prisma, q.asOf ?? todayISO());
    if (q.format === "csv") {
      const rows = aging.rows.map(agingRowJson);
      const csv = buildCsv(
        ["Document", "Type", "Supplier", "Supplier invoice", "Date", "Due date", "Total", "Paid", "Returned", "Notes", "Outstanding", "Age days", "Bucket", "Due status", "Status"],
        rows.map((r) => [
          r.number, r.kindLabel, r.party, r.ref ?? "", r.date, r.dueDate ?? "", r.total, r.paid, r.returned, r.noted,
          r.outstanding, r.age, r.bucket, r.notDue ? NOT_DUE_LABEL : r.overdue ? "Overdue" : "Due", r.status,
        ]),
      );
      return csvResponse(csv, `payables-aging-${aging.asOf}.csv`);
    }
    return ok(agingJson(aging));
  });
}

// ── Purchase suggestions (reservation-aware, with open material-requirement shortages) ──

export type PurchaseSuggestionRow = {
  itemId: number;
  code: string;
  name: string;
  uom: string;
  /** Stock on hand in every warehouse (as before). */
  stock: number;
  /** Nettable stock, the held part of it and the active reservations against it. */
  physical: number;
  held: number;
  reserved: number;
  /** Available to promise: physical − held − reserved. */
  available: number;
  /** Unreserved shortage of OPEN / PARTIALLY_ISSUED material requirements with no indent raised yet. */
  mrShort: number;
  mrNumbers: string[];
  /** available − mrShort. */
  projected: number;
  minStock: number;
  suggestedQty: number;
  lastRate: number | null;
  vendorId: number | null;
  vendorName: string | null;
  lastPoNo: string | null;
};

/**
 * Items to buy: stocked raw material, semi-finished and consumables whose projected stock
 * (available to promise − open MR shortage) is at or below the minimum stock, or below zero for an
 * item with no minimum. Suggested quantity = 2 × minimum − projected (at least 1).
 */
export async function purchaseSuggestionRows(db: DbClient = prisma): Promise<PurchaseSuggestionRow[]> {
  const items = await db.item.findMany({
    where: { isActive: true, type: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] } },
    include: { uom: true },
    orderBy: { code: "asc" },
  });
  if (!items.length) return [];
  const itemIds = items.map((i) => i.id);
  const stock = await stockByItem(db);
  const atp = await atpSummary(itemIds, db);
  const mrLines = await db.materialRequirementLine.findMany({
    where: {
      itemId: { in: itemIds },
      shortQty: { gt: 0 },
      requisitionLineId: null,
      requirement: { status: { in: [...OPEN_MR_STATUSES] } },
    },
    select: { itemId: true, shortQty: true, requirement: { select: { number: true } } },
  });
  const lastLines = await db.purchaseOrderLine.findMany({
    where: { itemId: { in: itemIds }, po: { status: { not: "CANCELLED" } } },
    include: { po: { include: { party: true } } },
    orderBy: [{ po: { date: "desc" } }, { id: "desc" }],
  });
  const shortByItem = new Map<number, { qty: number; numbers: Set<string> }>();
  for (const l of mrLines) {
    const s = shortByItem.get(l.itemId) ?? { qty: 0, numbers: new Set<string>() };
    s.qty = r3(s.qty + Number(l.shortQty));
    s.numbers.add(l.requirement.number);
    shortByItem.set(l.itemId, s);
  }
  const lastByItem = new Map<number, (typeof lastLines)[number]>();
  for (const l of lastLines) {
    if (!lastByItem.has(l.itemId)) lastByItem.set(l.itemId, l);
  }
  const rows: PurchaseSuggestionRow[] = [];
  for (const i of items) {
    const minStock = Number(i.minStock ?? 0);
    const a = atp.get(i.id);
    const short = shortByItem.get(i.id);
    const mrShort = short?.qty ?? 0;
    const available = r3(a?.atp ?? 0);
    const projected = r3(available - mrShort);
    const due = minStock > 0 ? projected <= minStock + 0.001 : projected < -0.001;
    if (!due) continue;
    const last = lastByItem.get(i.id);
    rows.push({
      itemId: i.id,
      code: i.code,
      name: i.name,
      uom: i.uom?.code ?? "-",
      stock: r3(stock[i.id] ?? 0),
      physical: r3(a?.physical ?? 0),
      held: r3(a?.held ?? 0),
      reserved: r3(a?.reserved ?? 0),
      available,
      mrShort,
      mrNumbers: [...(short?.numbers ?? [])].sort(),
      projected,
      minStock,
      suggestedQty: r3(Math.max((minStock > 0 ? minStock * 2 : 0) - projected, 1)),
      lastRate: last ? Number(last.rate) : null,
      vendorId: last?.po?.partyId ?? null,
      vendorName: last?.po?.party?.name ?? null,
      lastPoNo: last?.po?.number ?? null,
    });
  }
  return rows;
}

export async function purchaseSuggestions(user: SessionUser): Promise<Response> {
  if (!can(user.role, "purchase-orders", "read")) return bad(`Your role (${user.role}) cannot read purchasing`, 403);
  const rows = await purchaseSuggestionRows(prisma);
  return ok({ rows, at: new Date().toISOString() });
}

export async function tallyMasters(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const type = req.nextUrl.searchParams.get("type") === "items" ? "items" : "parties";
  const parts: string[] = [];

  if (type === "parties") {
    const parties = await prisma.party.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, take: MAX_TALLY_ROWS + 1 });
    if (parties.length > MAX_TALLY_ROWS) {
      return bad(`Tally master export is limited to ${MAX_TALLY_ROWS} rows; export smaller master groups`, 413);
    }
    for (const p of parties) {
      parts.push(
        `  <TALLYMESSAGE>\n    <LEDGER NAME="${xmlEscape(p.name)}" Action="Create">\n      <ADDRESS.LIST>\n        <ADDRESS>${xmlEscape(p.addressLine ?? "")}</ADDRESS>\n        <ADDRESS>${xmlEscape(p.city ?? "")}</ADDRESS>\n      </ADDRESS.LIST>\n      <MAILINGNAME.LIST>\n        <MAILINGNAME>${xmlEscape(p.name)}</MAILINGNAME>\n      </MAILINGNAME.LIST>\n      <COUNTRYNAME>India</COUNTRYNAME>\n      <GSTREGISTRATIONTYPE>${p.gstin ? "Regular" : "Unregistered"}</GSTREGISTRATIONTYPE>\n      <PARTYGSTIN>${xmlEscape(p.gstin ?? "")}</PARTYGSTIN>\n      <LEDGERPHONE>${xmlEscape(p.phone ?? "")}</LEDGERPHONE>\n      <LEDMAIL>${xmlEscape(p.email ?? "")}</LEDMAIL>\n    </LEDGER>\n  </TALLYMESSAGE>`,
      );
    }
  } else {
    const items = await prisma.item.findMany({
      where: { isActive: true },
      include: { uom: true },
      orderBy: { code: "asc" },
      take: MAX_TALLY_ROWS + 1,
    });
    if (items.length > MAX_TALLY_ROWS) {
      return bad(`Tally master export is limited to ${MAX_TALLY_ROWS} rows; export smaller master groups`, 413);
    }
    for (const it of items) {
      parts.push(
        `  <TALLYMESSAGE>\n    <STOCKITEM NAME="${xmlEscape(tallyStockItemName(it))}" Action="Create">\n      <DESCRIPTION>${xmlEscape(it.name)}</DESCRIPTION>\n      <BASEUNITS>${xmlEscape(it.uom?.code ?? "NA")}</BASEUNITS>\n      <GSTDETAILS.LIST>\n        <HSNDETAILS.LIST>\n          <APPLICABLEFROM>1-Apr-2023</APPLICABLEFROM>\n          <HSNCODE>${xmlEscape(it.hsnCode ?? "")}</HSNCODE>\n        </HSNDETAILS.LIST>\n      </GSTDETAILS.LIST>\n    </STOCKITEM>\n  </TALLYMESSAGE>`,
      );
    }
  }

  const xml = `<ENVELOPE>\n  <HEADER>\n    <TALLYREQUEST>Import Data</TALLYREQUEST>\n  </HEADER>\n  <BODY>\n    <IMPORTDATA>\n      <REQUESTDATA>\n${parts.join("\n")}\n      </REQUESTDATA>\n    </IMPORTDATA>\n  </BODY>\n</ENVELOPE>\n`;
  return xmlResponse(xml, `tally-masters-${type}.xml`);
}

export async function tallyVouchers(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const sp = req.nextUrl.searchParams;
  const fromValue = sp.get("from");
  const toValue = sp.get("to");
  if ((fromValue && !isIsoDateOnly(fromValue)) || (toValue && !isIsoDateOnly(toValue))) {
    return bad("Voucher dates must be valid YYYY-MM-DD dates");
  }
  const from = fromValue ? new Date(`${fromValue}T00:00:00`) : new Date(Date.now() - 30 * 86400000);
  const to = toValue ? new Date(`${toValue}T23:59:59`) : new Date();
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    return bad("Choose a valid date range; From must not be after To");
  }
  if ((to.getTime() - from.getTime()) / 86400000 > MAX_TALLY_VOUCHER_DAYS) {
    return bad(`Tally voucher exports are limited to ${MAX_TALLY_VOUCHER_DAYS} days; split the date range`, 413);
  }

  const [invoices, salesReturns] = await Promise.all([
    prisma.salesInvoice.findMany({
      where: { date: { gte: from, lte: to }, status: { in: POSTED_INVOICE_STATUSES } },
      include: { party: true, lines: { include: { item: { include: { uom: true } } } } },
      orderBy: { number: "asc" },
      take: MAX_TALLY_ROWS + 1,
    }),
    prisma.salesReturn.findMany({
      where: { date: { gte: from, lte: to }, status: "PROCESSED", total: { gt: 0 } },
      include: {
        party: true,
        invoice: { select: { number: true } },
        lines: { include: { item: { include: { uom: true } } } },
      },
      orderBy: { number: "asc" },
      take: MAX_TALLY_ROWS + 1,
    }),
  ]);
  if (invoices.length + salesReturns.length > MAX_TALLY_ROWS) {
    return bad(`Tally voucher export is limited to ${MAX_TALLY_ROWS} invoices/returns; split the date range`, 413);
  }

  const parts: string[] = [];
  for (const inv of invoices) {
    const split = invoiceLineSplit(inv);
    const invLines = inv.lines
      .map((l, idx) => {
        const netAmt = split[idx]?.txval ?? r2(Number(l.amount));
        return `        <ALLINVENTORYENTRIES.LIST>\n          <STOCKITEMNAME>${xmlEscape(tallyStockItemName(l.item, l.description))}</STOCKITEMNAME>\n          <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>\n          <AMOUNT>-${r2(netAmt)}</AMOUNT>\n        </ALLINVENTORYENTRIES.LIST>`;
      })
      .join("\n");
    const ledgers = [
      { name: inv.party.name, amt: Number(inv.total), deemed: "Yes" },
      { name: TALLY_LEDGERS.sales, amt: -r2(Number(inv.subtotal) - Number(inv.discount)), deemed: "No" },
    ];
    const invCharges = r2(Number(inv.freight ?? 0) + Number(inv.packing ?? 0));
    if (invCharges) ledgers.push({ name: TALLY_LEDGERS.freight, amt: -invCharges, deemed: "No" });
    if (Number(inv.cgst)) ledgers.push({ name: TALLY_LEDGERS.cgst, amt: -Number(inv.cgst), deemed: "No" });
    if (Number(inv.sgst)) ledgers.push({ name: TALLY_LEDGERS.sgst, amt: -Number(inv.sgst), deemed: "No" });
    if (Number(inv.igst)) ledgers.push({ name: TALLY_LEDGERS.igst, amt: -Number(inv.igst), deemed: "No" });
    if (Math.abs(Number(inv.roundOff)) >= 0.01) ledgers.push({ name: TALLY_LEDGERS.round, amt: -Number(inv.roundOff), deemed: "No" });

    const ledgerXml = ledgers
      .map(
        (L) =>
          `        <LEDGERENTRIES.LIST>\n          <LEDGERNAME>${xmlEscape(L.name)}</LEDGERNAME>\n          <ISDEEMEDPOSITIVE>${L.deemed}</ISDEEMEDPOSITIVE>\n          <AMOUNT>${r2(L.amt)}</AMOUNT>\n        </LEDGERENTRIES.LIST>`,
      )
      .join("\n");

    parts.push(
      `  <TALLYMESSAGE>\n    <VOUCHER VCHTYPE="Sales Invoice" ACTION="Create" OBJVIEW="Accounting Voucher View">\n      <DATE>${tally8(new Date(inv.date))}</DATE>\n      <EFFECTIVEDATE>${tally8(new Date(inv.date))}</EFFECTIVEDATE>\n      <VOUCHERTYPENAME>Sales Invoice</VOUCHERTYPENAME>\n      <VOUCHERNUMBER>${xmlEscape(inv.number)}</VOUCHERNUMBER>\n      <REFERENCE>${xmlEscape(inv.number)}</REFERENCE>\n      <PARTYLEDGERNAME>${xmlEscape(inv.party.name)}</PARTYLEDGERNAME>\n      <NARRATION>Exported from Lastrivon ERP</NARRATION>\n${invLines}\n${ledgerXml}\n    </VOUCHER>\n  </TALLYMESSAGE>`,
    );
  }

  // Export the processed return itself, not its linked credit-note record:
  // the note is deliberately postJournal:false and must not create a second voucher.
  for (const ret of salesReturns) {
    const split = invoiceLineSplit(ret);
    const returnLines = ret.lines
      .map((line, idx) => {
        const netAmt = split[idx]?.txval ?? r2(Number(line.amount));
        return `        <ALLINVENTORYENTRIES.LIST>\n          <STOCKITEMNAME>${xmlEscape(tallyStockItemName(line.item, line.item?.name))}</STOCKITEMNAME>\n          <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>\n          <AMOUNT>${r2(netAmt)}</AMOUNT>\n        </ALLINVENTORYENTRIES.LIST>`;
      })
      .join("\n");
    const ledgers = [
      { name: ret.party.name, amt: -Number(ret.total), deemed: "Yes" },
      { name: TALLY_LEDGERS.sales, amt: r2(Number(ret.subtotal) - Number(ret.discount)), deemed: "No" },
    ];
    if (Number(ret.cgst)) ledgers.push({ name: TALLY_LEDGERS.cgst, amt: Number(ret.cgst), deemed: "No" });
    if (Number(ret.sgst)) ledgers.push({ name: TALLY_LEDGERS.sgst, amt: Number(ret.sgst), deemed: "No" });
    if (Number(ret.igst)) ledgers.push({ name: TALLY_LEDGERS.igst, amt: Number(ret.igst), deemed: "No" });
    if (Math.abs(Number(ret.roundOff)) >= 0.01) ledgers.push({ name: TALLY_LEDGERS.round, amt: Number(ret.roundOff), deemed: "No" });
    const ledgerXml = ledgers
      .map((ledger) => `        <LEDGERENTRIES.LIST>\n          <LEDGERNAME>${xmlEscape(ledger.name)}</LEDGERNAME>\n          <ISDEEMEDPOSITIVE>${ledger.deemed}</ISDEEMEDPOSITIVE>\n          <AMOUNT>${r2(ledger.amt)}</AMOUNT>\n        </LEDGERENTRIES.LIST>`)
      .join("\n");
    parts.push(
      `  <TALLYMESSAGE>\n    <VOUCHER VCHTYPE="Credit Note" ACTION="Create" OBJVIEW="Accounting Voucher View">\n      <DATE>${tally8(new Date(ret.date))}</DATE>\n      <EFFECTIVEDATE>${tally8(new Date(ret.date))}</EFFECTIVEDATE>\n      <VOUCHERTYPENAME>Credit Note</VOUCHERTYPENAME>\n      <VOUCHERNUMBER>${xmlEscape(ret.number)}</VOUCHERNUMBER>\n      <REFERENCE>${xmlEscape(ret.invoice.number)}</REFERENCE>\n      <PARTYLEDGERNAME>${xmlEscape(ret.party.name)}</PARTYLEDGERNAME>\n      <NARRATION>${xmlEscape(`Sales return ${ret.number} against ${ret.invoice.number}`)}</NARRATION>\n${returnLines}\n${ledgerXml}\n    </VOUCHER>\n  </TALLYMESSAGE>`,
    );
  }
  const xml = `<ENVELOPE>\n  <HEADER>\n    <TALLYREQUEST>Import Data</TALLYREQUEST>\n  </HEADER>\n  <BODY>\n    <IMPORTDATA>\n      <REQUESTDATA>\n${parts.join("\n")}\n      </REQUESTDATA>\n    </IMPORTDATA>\n  </BODY>\n</ENVELOPE>\n`;
  return xmlResponse(xml, `tally-vouchers-${ymd(from)}-${ymd(to)}.xml`);
}

export async function pushToTally(req: NextRequest, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isManager(user)) return bad("Only Admin or Manager can send data directly to Tally", 403);
  const endpointValue = process.env.TALLY_ENDPOINT;
  if (!endpointValue) {
    return bad("Direct Tally connection is not configured. Set TALLY_ENDPOINT on the ERP server; use the XML downloads meanwhile.", 503);
  }
  let endpoint: URL;
  try {
    endpoint = new URL(endpointValue);
  } catch {
    return bad("TALLY_ENDPOINT is not a valid URL", 500);
  }
  if (
    endpoint.protocol !== "http:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !isPrivateTallyHost(endpoint.hostname)
  ) {
    return bad("TALLY_ENDPOINT must be an HTTP URL on localhost or a private LAN IP, without credentials/query/hash", 500);
  }
  if ((endpoint.port || "80") !== "9000") return bad("Tally's HTTP listener must use port 9000", 500);

  const type = String(body.type ?? "");
  if (type !== "parties" && type !== "items" && type !== "vouchers") {
    return bad("Choose parties, items, or vouchers for the Tally sync");
  }

  const params = new URL(req.url);
  if (type === "parties" || type === "items") {
    params.searchParams.set("type", type);
  } else {
    const from = String(body.from ?? "");
    const to = String(body.to ?? "");
    if (!isIsoDateOnly(from) || !isIsoDateOnly(to) || from > to) {
      return bad("Choose a valid voucher date range (From must not be after To)");
    }
    params.searchParams.set("from", from);
    params.searchParams.set("to", to);
  }

  const xmlRes =
    type === "vouchers"
      ? await tallyVouchers(new NextRequest(params), user)
      : await tallyMasters(new NextRequest(params), user);
  if (!xmlRes.ok) return xmlRes;
  const xml = await xmlRes.text();

  try {
    const response = await fetch(endpoint.toString(), {
      method: "POST",
      headers: { "content-type": "text/xml; charset=utf-8", accept: "text/xml" },
      body: xml,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    const tallyResponse = (await response.text()).slice(0, 5000);
    if (response.status >= 300 && response.status < 400) {
      await audit(user.email, "TALLY_SYNC_FAILED", type);
      return bad("Tally redirected the import; verify its HTTP listener configuration", 502);
    }
    if (!response.ok) {
      await audit(user.email, "TALLY_SYNC_FAILED", type);
      return bad(`Tally returned HTTP ${response.status}: ${tallyResponse.slice(0, 400)}`, 502);
    }
    if (/<LINEERROR[ >]/i.test(tallyResponse) || /<ERRORS>\s*[1-9]/i.test(tallyResponse)) {
      await audit(user.email, "TALLY_SYNC_FAILED", type);
      return ok(
        { ok: false, type, response: tallyResponse, message: "Tally accepted the connection but reported import errors; review the response before retrying." },
        422,
      );
    }
    await audit(user.email, "TALLY_SYNC", type);
    return ok({ ok: true, type, response: tallyResponse, message: `Sent ${type} XML to Tally. Confirm the imported count in Tally before sending again.` });
  } catch (error) {
    await audit(user.email, "TALLY_SYNC_FAILED", type).catch(() => {});
    const isTimeout = error instanceof Error && error.name === "TimeoutError";
    return bad(
      `Could not reach Tally at the configured private endpoint: ${isTimeout ? "connection timed out" : "connection failed"}. Ensure Tally is open and its HTTP server is enabled on port 9000.`,
      502,
    );
  }
}

// ── GSTR-3B: input tax credit (Table 4) and inward reverse charge (3.1(d)) ─────

export type TaxHeads = { iamt: number; camt: number; samt: number; csamt: number };
export type ItcPart = { count: number; txval: number } & TaxHeads;

const zeroHeads = (): TaxHeads => ({ iamt: 0, camt: 0, samt: 0, csamt: 0 });
const zeroPart = (): ItcPart => ({ count: 0, txval: 0, ...zeroHeads() });
const HEADS = ["iamt", "camt", "samt", "csamt"] as const;

function addTo(acc: ItcPart, txval: number, h: TaxHeads): void {
  acc.count += 1;
  acc.txval = r2(acc.txval + txval);
  for (const k of HEADS) acc[k] = r2(acc[k] + h[k]);
}

const headsOf = (p: TaxHeads): TaxHeads => ({ iamt: p.iamt, camt: p.camt, samt: p.samt, csamt: p.csamt });

/** `tax` as CGST + SGST halves (intra-state) or IGST (inter-state). */
export function splitTax(tax: number, intraState: boolean): TaxHeads {
  const t = r2(tax);
  if (!intraState) return { iamt: t, camt: 0, samt: 0, csamt: 0 };
  const camt = r2(t / 2);
  return { iamt: 0, camt, samt: r2(t - camt), csamt: 0 };
}

/** A party's state: its state code, else its GSTIN prefix, else the company's state. */
function partyState(party: { stateCode: number | null; gstin: string | null } | null | undefined, companyState: number): number {
  if (party?.stateCode) return party.stateCode;
  const m = /^(\d{2})/.exec(party?.gstin?.trim() ?? "");
  return m ? Number(m[1]) : companyState;
}

type ItcBill = {
  number: string;
  subtotal: unknown;
  gstTotal: unknown;
  isReverseCharge: boolean;
  party: { stateCode: number | null; gstin: string | null };
  lines: { amount: unknown; gstRate: unknown; grnLine: { intraState: boolean | null; gstRate: unknown } | null }[];
  grn: { lines: { intraState: boolean | null }[] } | null;
};

/** Intra-state when the bill's GRN lines all say so (all inter-state: false); otherwise by the supplier's state. */
export function billIsIntraState(bill: Pick<ItcBill, "party" | "lines" | "grn">, companyState: number): boolean {
  const linked = bill.lines.filter((l) => l.grnLine).map((l) => l.grnLine!.intraState);
  const flags = linked.length ? linked : (bill.grn?.lines ?? []).map((l) => l.intraState);
  if (flags.length && flags.every((f) => f === true)) return true;
  if (flags.length && flags.every((f) => f === false)) return false;
  return partyState(bill.party, companyState) === companyState;
}

export type InwardItc = {
  /** Posted, non-reverse-charge vendor bills dated in the period (taxable = bill subtotal, tax = GST total). */
  bills: ItcPart;
  /** Expenses with GST in the period (taxable = amount), split by the payee's state, else intra-state. */
  expenses: ItcPart;
  /** Supplier debit notes (add ITC) and credit notes (reverse it), outside purchase returns. */
  supplierDebitNotes: ItcPart;
  supplierCreditNotes: ItcPart;
  /**
   * Processed purchase returns against a bill (their journal reverses input GST), in the period
   * of the later of the return date and the bill date.
   */
  purchaseReturns: ItcPart;
  /** Reverse-charge bills: 3.1(d) inward supplies and 4(A)(3) ITC, tax computed from line GST rates. */
  reverseCharge: ItcPart;
  /** 4(A)(5) all other ITC, net of the reductions (each head floored at 0). */
  oth: TaxHeads;
  /** Reductions above the period's ITC: 4(B)(2) others. */
  reversed: TaxHeads;
  /** 4(C) net ITC available. */
  net: TaxHeads;
  warnings: string[];
};

/** Input tax credit of the period [start, end] from the books (draft worksheet figures). */
export async function inwardItc(db: DbClient, start: Date, end: Date, companyState: number): Promise<InwardItc> {
  const out: InwardItc = {
    bills: zeroPart(), expenses: zeroPart(), supplierDebitNotes: zeroPart(), supplierCreditNotes: zeroPart(),
    purchaseReturns: zeroPart(), reverseCharge: zeroPart(), oth: zeroHeads(), reversed: zeroHeads(), net: zeroHeads(), warnings: [],
  };
  const bills: ItcBill[] = await db.vendorBill.findMany({
    where: { status: { in: POSTED_VENDOR_BILL_STATUSES }, date: { gte: start, lte: end } },
    select: {
      number: true, subtotal: true, gstTotal: true, isReverseCharge: true,
      party: { select: { stateCode: true, gstin: true } },
      lines: { select: { amount: true, gstRate: true, grnLine: { select: { intraState: true, gstRate: true } } } },
      grn: { select: { lines: { select: { intraState: true } } } },
    },
    orderBy: { number: "asc" },
  });
  for (const b of bills) {
    const intra = billIsIntraState(b, companyState);
    const txval = r2(Number(b.subtotal));
    if (b.isReverseCharge) {
      let tax = 0;
      for (const l of b.lines) tax += (Number(l.amount) * Number(l.gstRate ?? l.grnLine?.gstRate ?? 0)) / 100;
      tax = r2(tax);
      if (tax === 0 && txval > 0) out.warnings.push(`${b.number}: reverse-charge bill lines carry no GST rate, so no reverse-charge tax was computed`);
      addTo(out.reverseCharge, txval, splitTax(tax, intra));
    } else {
      addTo(out.bills, txval, splitTax(Number(b.gstTotal), intra));
    }
  }

  const expenses = await db.expense.findMany({
    where: { date: { gte: start, lte: end }, taxAmount: { gt: 0 } },
    select: { amount: true, taxAmount: true, party: { select: { stateCode: true, gstin: true } } },
  });
  for (const e of expenses) {
    const intra = e.party ? partyState(e.party, companyState) === companyState : true;
    addTo(out.expenses, r2(Number(e.amount)), splitTax(Number(e.taxAmount), intra));
  }

  const notes = await db.creditDebitNote.findMany({
    where: { status: "POSTED", date: { gte: start, lte: end }, salesReturnId: null, purchaseReturnId: null, refType: { not: "PURCHASE_RETURN" } },
    select: { number: true, kind: true, side: true, refType: true, subtotal: true, amount: true, cgst: true, sgst: true, igst: true, party: { select: { type: true } } },
    orderBy: { number: "asc" },
  });
  for (const n of notes) {
    if (noteLedgerSide(n, n.party.type) !== "SUPPLIER") continue;
    const heads = { iamt: r2(Number(n.igst)), camt: r2(Number(n.cgst)), samt: r2(Number(n.sgst)), csamt: 0 };
    const txval = r2(Number(n.subtotal) || Number(n.amount) - heads.iamt - heads.camt - heads.samt);
    addTo(n.kind === "DEBIT" ? out.supplierDebitNotes : out.supplierCreditNotes, txval, heads);
  }

  // A return processed before its bill is posted reverses input GST in the books on the bill's
  // date (the bill's "billed reconciliation" journal), so each return counts in the period of
  // the later of its own date and its bill's date.
  const returns = await db.purchaseReturn.findMany({
    where: {
      status: "PROCESSED", vendorBillId: { not: null }, billedNet: false,
      OR: [{ date: { gte: start, lte: end } }, { vendorBill: { date: { gte: start, lte: end } } }],
    },
    select: { date: true, subtotal: true, cgst: true, sgst: true, igst: true, vendorBill: { select: { date: true } } },
  });
  for (const r of returns) {
    const billDate = r.vendorBill?.date;
    const effective = billDate && billDate > r.date ? billDate : r.date;
    if (effective < start || effective > end) continue;
    addTo(out.purchaseReturns, r2(Number(r.subtotal)), { iamt: r2(Number(r.igst)), camt: r2(Number(r.cgst)), samt: r2(Number(r.sgst)), csamt: 0 });
  }

  for (const k of HEADS) {
    const gross = r2(out.bills[k] + out.expenses[k] + out.supplierDebitNotes[k]);
    const less = r2(out.supplierCreditNotes[k] + out.purchaseReturns[k]);
    out.oth[k] = r2(Math.max(0, gross - less));
    out.reversed[k] = r2(Math.max(0, less - gross));
    out.net[k] = r2(out.oth[k] + out.reverseCharge[k] - out.reversed[k]);
  }
  return out;
}

/** GSTR-3B Table 4 in the GSTN JSON layout. */
export function itcElgJson(itc: InwardItc) {
  const row = (ty: string, h: TaxHeads = zeroHeads()) => ({ ty, ...headsOf(h) });
  return {
    itc_avl: [row("IMPG"), row("IMPS"), row("ISRC", itc.reverseCharge), row("ISD"), row("OTH", itc.oth)],
    itc_rev: [row("RUL"), row("OTH", itc.reversed)],
    itc_net: headsOf(itc.net),
    itc_inelg: [row("RUL"), row("OTH")],
  };
}

// ── Financial statements: periods and account sums ────────────────────────────

/** Prior years' profit / loss shown in equity (until a closing entry moves it to reserves). */
export const PL_BROUGHT_FORWARD = "Profit & loss brought forward (prior years)";

export type ReportPeriod = {
  /** First and last IST business day, inclusive (YYYY-MM-DD). */
  from: string;
  to: string;
  /** Financial year of `from` (e.g. 2026-27) and its first day. */
  fy: string;
  fyStart: string;
  /** True when the period is exactly that financial year. */
  wholeFy: boolean;
};

const utcDayString = (d: Date) => d.toISOString().slice(0, 10);

function fyDays(label: string, startMonth: number): { label: string; from: string; to: string } {
  const r = fyRange(label, startMonth);
  return { label: r.label, from: utcDayString(r.from), to: utcDayString(r.to) };
}

/**
 * Report period from `fy` (e.g. 2026-27) or `from` / `to` (IST days). Only `to`: from the start of
 * its financial year. Only `from`: up to today (or `from` itself when later). Neither: the current
 * financial year (`fallback` "fy") or the current month to date ("month").
 */
export async function resolvePeriod(
  input: { fy?: string | null; from?: string | null; to?: string | null },
  db: DbClient = prisma,
  fallback: "fy" | "month" = "fy",
): Promise<ReportPeriod> {
  const { fyStartMonth } = await getControls(db);
  const fy = input.fy?.trim() || null;
  const from0 = input.from?.trim() || null;
  const to0 = input.to?.trim() || null;
  if (fy && (from0 || to0)) throw new HttpError("Use either fy or from / to, not both", 400);
  if (from0 && !isIsoDateOnly(from0)) throw new HttpError("from must be a valid YYYY-MM-DD date", 400);
  if (to0 && !isIsoDateOnly(to0)) throw new HttpError("to must be a valid YYYY-MM-DD date", 400);
  const today = todayISO();
  let from: string;
  let to: string;
  if (fy) {
    const r = fyDays(fy, fyStartMonth);
    from = r.from;
    to = r.to;
  } else if (from0 || to0) {
    to = to0 ?? (from0! > today ? from0! : today);
    from = from0 ?? fyDays(fyOf(to, fyStartMonth), fyStartMonth).from;
  } else if (fallback === "month") {
    from = `${today.slice(0, 7)}-01`;
    to = today;
  } else {
    const r = fyDays(fyOf(today, fyStartMonth), fyStartMonth);
    from = r.from;
    to = r.to;
  }
  if (from > to) throw new HttpError("from must be on or before to", 422);
  const f = fyDays(fyOf(from, fyStartMonth), fyStartMonth);
  return { from, to, fy: f.label, fyStart: f.from, wholeFy: from === f.from && to === f.to };
}

type DrCr = { debit: number; credit: number };
type LedgerAccount = { id: number; code: string; name: string; type: AccountType; parentId: number | null; isGroup: boolean };

const isPlType = (t: string) => t === "INCOME" || t === "EXPENSE";

async function ledgerAccounts(db: DbClient): Promise<LedgerAccount[]> {
  return db.account.findMany({
    select: { id: true, code: true, name: true, type: true, parentId: true, isGroup: true },
    orderBy: { code: "asc" },
  });
}

/** Σ debit / credit of POSTED journal lines per account, journals dated in [gte, lt). */
async function sumsByAccount(db: DbClient, date: { gte?: Date; lt?: Date }): Promise<Map<number, DrCr>> {
  const rows = await db.journalLine.groupBy({
    by: ["accountId"],
    where: { journalEntry: { status: "POSTED", date } },
    _sum: { debit: true, credit: true },
  });
  return new Map(rows.map((r) => [r.accountId, { debit: r2(Number(r._sum.debit ?? 0)), credit: r2(Number(r._sum.credit ?? 0)) }]));
}

const drCrOf = (net: number) => ({ dr: net > 0.005 ? r2(net) : 0, cr: net < -0.005 ? r2(-net) : 0 });

// ── Trial balance ──────────────────────────────────────────────────────────────

export type TrialBalanceRow = {
  /** null for the prior years' profit & loss brought forward. */
  accountId: number | null;
  code: string;
  name: string;
  type: string;
  group: string | null;
  openingDr: number;
  openingCr: number;
  debit: number;
  credit: number;
  closingDr: number;
  closingCr: number;
};

export type TrialBalance = {
  period: ReportPeriod;
  rows: TrialBalanceRow[];
  totals: { openingDr: number; openingCr: number; debit: number; credit: number; closingDr: number; closingCr: number };
  /** Closing Dr − Cr (0 when the books balance). */
  difference: number;
  balanced: boolean;
};

/**
 * Period trial balance: opening, movement and closing per account. Balance-sheet accounts open
 * with everything before `from`; income and expense accounts open at the start of the financial
 * year (only this year's entries before `from`), and earlier years' profit or loss is one equity
 * row, so the opening and closing columns balance on their own.
 */
export async function trialBalanceData(db: DbClient, period: ReportPeriod): Promise<TrialBalance> {
  const accounts = await ledgerAccounts(db);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const fyAt = istDayStart(period.fyStart);
  const fromAt = istDayStart(period.from);
  const beforeFy = await sumsByAccount(db, { lt: fyAt });
  const yearToFrom = period.from > period.fyStart ? await sumsByAccount(db, { gte: fyAt, lt: fromAt }) : new Map<number, DrCr>();
  const movement = await sumsByAccount(db, { gte: fromAt, lt: istDayEnd(period.to) });
  let priorPl = 0;
  const rows: TrialBalanceRow[] = [];
  for (const a of accounts) {
    const before = beforeFy.get(a.id);
    const ytd = yearToFrom.get(a.id);
    const mv = movement.get(a.id) ?? { debit: 0, credit: 0 };
    const beforeNet = before ? r2(before.debit - before.credit) : 0;
    if (isPlType(a.type)) priorPl = r2(priorPl + beforeNet);
    const openNet = r2((isPlType(a.type) ? 0 : beforeNet) + (ytd ? ytd.debit - ytd.credit : 0));
    if (Math.abs(openNet) < 0.005 && mv.debit === 0 && mv.credit === 0) continue;
    const closeNet = r2(openNet + mv.debit - mv.credit);
    const o = drCrOf(openNet);
    const c = drCrOf(closeNet);
    rows.push({
      accountId: a.id, code: a.code, name: a.name, type: a.type, group: a.parentId ? (byId.get(a.parentId)?.name ?? null) : null,
      openingDr: o.dr, openingCr: o.cr, debit: mv.debit, credit: mv.credit, closingDr: c.dr, closingCr: c.cr,
    });
  }
  if (Math.abs(priorPl) >= 0.005) {
    const s = drCrOf(priorPl);
    rows.push({
      accountId: null, code: "", name: PL_BROUGHT_FORWARD, type: "EQUITY", group: null,
      openingDr: s.dr, openingCr: s.cr, debit: 0, credit: 0, closingDr: s.dr, closingCr: s.cr,
    });
  }
  const totals = { openingDr: 0, openingCr: 0, debit: 0, credit: 0, closingDr: 0, closingCr: 0 };
  for (const r of rows) for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] = r2(totals[k] + r[k]);
  const difference = r2(totals.closingDr - totals.closingCr);
  return { period, rows, totals, difference, balanced: Math.abs(difference) < 0.01 && Math.abs(totals.debit - totals.credit) < 0.01 };
}

function trialBalanceCsv(tb: TrialBalance): string {
  return buildCsv(
    ["Code", "Account", "Type", "Group", "Opening Dr", "Opening Cr", "Debit", "Credit", "Closing Dr", "Closing Cr"],
    [
      ...tb.rows.map((r) => [r.code, r.name, r.type, r.group ?? "", r.openingDr, r.openingCr, r.debit, r.credit, r.closingDr, r.closingCr]),
      ["", "Total", "", "", tb.totals.openingDr, tb.totals.openingCr, tb.totals.debit, tb.totals.credit, tb.totals.closingDr, tb.totals.closingCr],
    ],
  );
}

// ── Profit & loss ──────────────────────────────────────────────────────────────

export type StatementLine = { accountId: number | null; code: string; name: string; amount: number };
export type StatementGroup = { group: string; lines: StatementLine[]; total: number };
export type StatementSide = { groups: StatementGroup[]; total: number };

export type ProfitAndLoss = { period: ReportPeriod; income: StatementSide; expenses: StatementSide; netProfit: number };

function groupLines(entries: { account: LedgerAccount; amount: number }[], byId: Map<number, LedgerAccount>, fallback: string): StatementSide {
  const groups = new Map<string, StatementGroup>();
  for (const { account: a, amount } of entries) {
    const name = a.parentId ? (byId.get(a.parentId)?.name ?? fallback) : fallback;
    const g = groups.get(name) ?? { group: name, lines: [], total: 0 };
    g.lines.push({ accountId: a.id, code: a.code, name: a.name, amount });
    g.total = r2(g.total + amount);
    groups.set(name, g);
  }
  const list = [...groups.values()];
  return { groups: list, total: r2(list.reduce((s, g) => s + g.total, 0)) };
}

/** Income (Cr − Dr) and expenses (Dr − Cr) of POSTED journals in the period, grouped by parent account. */
export async function profitAndLossData(db: DbClient, period: ReportPeriod): Promise<ProfitAndLoss> {
  const accounts = await ledgerAccounts(db);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const mv = await sumsByAccount(db, { gte: istDayStart(period.from), lt: istDayEnd(period.to) });
  const side = (type: "INCOME" | "EXPENSE", fallback: string) =>
    groupLines(
      accounts
        .filter((a) => a.type === type && mv.has(a.id))
        .map((a) => {
          const m = mv.get(a.id)!;
          return { account: a, amount: r2(type === "INCOME" ? m.credit - m.debit : m.debit - m.credit) };
        })
        .filter((e) => Math.abs(e.amount) >= 0.005),
      byId,
      fallback,
    );
  const income = side("INCOME", "Income");
  const expenses = side("EXPENSE", "Expenses");
  return { period, income, expenses, netProfit: r2(income.total - expenses.total) };
}

function profitAndLossCsv(pl: ProfitAndLoss): string {
  const rows: unknown[][] = [];
  for (const [label, s] of [["Income", pl.income], ["Expenses", pl.expenses]] as const) {
    for (const g of s.groups) for (const l of g.lines) rows.push([label, g.group, l.code, l.name, l.amount]);
    rows.push([label, "", "", `Total ${label.toLowerCase()}`, s.total]);
  }
  rows.push(["", "", "", pl.netProfit >= 0 ? "Net profit" : "Net loss", pl.netProfit]);
  return buildCsv(["Section", "Group", "Code", "Account", "Amount"], rows);
}

// ── Balance sheet ──────────────────────────────────────────────────────────────

export type BalanceSheetSection = { type: "ASSET" | "LIABILITY" | "EQUITY"; label: string } & StatementSide;

export type BalanceSheet = {
  asOf: string;
  fy: string;
  fyStart: string;
  assets: BalanceSheetSection;
  liabilities: BalanceSheetSection;
  equity: BalanceSheetSection;
  /** Profit (+) or loss (−) of earlier years and of this financial year up to `asOf`, both inside equity. */
  priorProfit: number;
  currentProfit: number;
  totalAssets: number;
  totalLiabilitiesEquity: number;
  difference: number;
  balanced: boolean;
};

/**
 * Balance sheet on IST day `asOf` from POSTED journals: assets (Dr − Cr), liabilities and equity
 * (Cr − Dr), grouped by parent account. Income and expense accounts are not listed: earlier
 * years' result and this financial year's profit to date appear in equity, so the sides balance.
 */
export async function balanceSheetData(db: DbClient, asOf: string = todayISO()): Promise<BalanceSheet> {
  if (!isIsoDateOnly(asOf)) throw new HttpError("asOf must be a valid YYYY-MM-DD date", 400);
  const { fyStartMonth } = await getControls(db);
  const fy = fyDays(fyOf(asOf, fyStartMonth), fyStartMonth);
  const accounts = await ledgerAccounts(db);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const fyAt = istDayStart(fy.from);
  const before = await sumsByAccount(db, { lt: fyAt });
  const current = await sumsByAccount(db, { gte: fyAt, lt: istDayEnd(asOf) });
  let priorProfit = 0;
  let currentProfit = 0;
  const entries: Record<"ASSET" | "LIABILITY" | "EQUITY", { account: LedgerAccount; amount: number }[]> = { ASSET: [], LIABILITY: [], EQUITY: [] };
  for (const a of accounts) {
    const b = before.get(a.id);
    const c = current.get(a.id);
    if (!b && !c) continue;
    if (isPlType(a.type)) {
      if (b) priorProfit = r2(priorProfit + b.credit - b.debit);
      if (c) currentProfit = r2(currentProfit + c.credit - c.debit);
      continue;
    }
    const dr = (b?.debit ?? 0) + (c?.debit ?? 0);
    const cr = (b?.credit ?? 0) + (c?.credit ?? 0);
    const amount = r2(a.type === "ASSET" ? dr - cr : cr - dr);
    if (Math.abs(amount) < 0.005) continue;
    entries[a.type as "ASSET" | "LIABILITY" | "EQUITY"].push({ account: a, amount });
  }
  const assets: BalanceSheetSection = { type: "ASSET", label: "Assets", ...groupLines(entries.ASSET, byId, "Assets") };
  const liabilities: BalanceSheetSection = { type: "LIABILITY", label: "Liabilities", ...groupLines(entries.LIABILITY, byId, "Liabilities") };
  const equityLines = groupLines(entries.EQUITY, byId, "Equity");
  const plGroup: StatementGroup = { group: "Profit & loss", lines: [], total: 0 };
  if (Math.abs(priorProfit) >= 0.005) plGroup.lines.push({ accountId: null, code: "", name: PL_BROUGHT_FORWARD, amount: priorProfit });
  plGroup.lines.push({ accountId: null, code: "", name: `Profit for the year (FY ${fy.label}, to ${asOf})`, amount: currentProfit });
  plGroup.total = r2(priorProfit + currentProfit);
  const equity: BalanceSheetSection = {
    type: "EQUITY", label: "Equity", groups: [...equityLines.groups, plGroup], total: r2(equityLines.total + plGroup.total),
  };
  const totalAssets = assets.total;
  const totalLiabilitiesEquity = r2(liabilities.total + equity.total);
  const difference = r2(totalAssets - totalLiabilitiesEquity);
  return {
    asOf, fy: fy.label, fyStart: fy.from, assets, liabilities, equity, priorProfit, currentProfit,
    totalAssets, totalLiabilitiesEquity, difference, balanced: Math.abs(difference) < 0.01,
  };
}

function balanceSheetCsv(bs: BalanceSheet): string {
  const rows: unknown[][] = [];
  for (const s of [bs.assets, bs.liabilities, bs.equity]) {
    for (const g of s.groups) for (const l of g.lines) rows.push([s.label, g.group, l.code, l.name, l.amount]);
    rows.push([s.label, "", "", `Total ${s.label.toLowerCase()}`, s.total]);
  }
  rows.push(["", "", "", "Total liabilities and equity", bs.totalLiabilitiesEquity]);
  rows.push(["", "", "", "Difference", bs.difference]);
  return buildCsv(["Section", "Group", "Code", "Account", "Amount"], rows);
}

// ── Cash / bank book ───────────────────────────────────────────────────────────

export type CashBookAccount = { id: number; code: string; name: string; parentId: number | null };

export type CashBookRow = {
  journalId: number;
  date: Date;
  day: string;
  number: string;
  narration: string | null;
  /** The cash / bank account(s) the voucher touched, and the other accounts (contra). */
  account: string;
  contra: string;
  receipt: number;
  payment: number;
  balance: number;
};

export type CashBook = {
  accounts: CashBookAccount[];
  /** The account asked for, or null for all cash and bank accounts together. */
  account: CashBookAccount | null;
  period: ReportPeriod;
  opening: number;
  receipts: number;
  payments: number;
  closing: number;
  rows: CashBookRow[];
};

/** Cash and bank ledgers: 1005 Cash in Hand, 1200 Bank, asset accounts named cash / bank, and every child account of those. */
export async function cashBankAccounts(db: DbClient = prisma): Promise<CashBookAccount[]> {
  const assets = await db.account.findMany({
    where: { type: "ASSET" },
    select: { id: true, code: true, name: true, parentId: true, isBank: true, isCash: true },
    orderBy: { code: "asc" },
  });
  const ids = new Set(assets.filter((a) => a.isBank || a.isCash || a.code === "1005" || a.code === "1200" || /\b(cash|bank)\b/i.test(a.name)).map((a) => a.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const a of assets) {
      if (a.parentId && ids.has(a.parentId) && !ids.has(a.id)) {
        ids.add(a.id);
        grew = true;
      }
    }
  }
  return assets.filter((a) => ids.has(a.id)).map((a) => ({ id: a.id, code: a.code, name: a.name, parentId: a.parentId }));
}

/** `root` and every account below it in `accounts`. */
function withDescendants(root: CashBookAccount, accounts: CashBookAccount[]): CashBookAccount[] {
  const ids = new Set([root.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const a of accounts) {
      if (a.parentId !== null && ids.has(a.parentId) && !ids.has(a.id)) {
        ids.add(a.id);
        grew = true;
      }
    }
  }
  return accounts.filter((a) => ids.has(a.id));
}

/**
 * Cash / bank book: every POSTED voucher touching the account (by code or id, with its child
 * accounts; all cash and bank accounts when omitted) in the period, receipts (Dr) and payments
 * (Cr), with the opening balance brought forward and a running balance.
 */
export async function cashBookData(db: DbClient, period: ReportPeriod, account?: string | null): Promise<CashBook> {
  const accounts = await cashBankAccounts(db);
  const key = account?.trim() || null;
  const chosen = key ? (accounts.find((a) => a.code === key) ?? accounts.find((a) => String(a.id) === key) ?? null) : null;
  if (key && !chosen) throw new HttpError(`${key} is not a cash or bank account`, 404);
  const selected = chosen ? withDescendants(chosen, accounts) : accounts;
  const ids = selected.map((a) => a.id);
  if (!ids.length) return { accounts, account: chosen, period, opening: 0, receipts: 0, payments: 0, closing: 0, rows: [] };
  const fromAt = istDayStart(period.from);
  const agg = await db.journalLine.aggregate({
    where: { accountId: { in: ids }, journalEntry: { status: "POSTED", date: { lt: fromAt } } },
    _sum: { debit: true, credit: true },
  });
  const opening = r2(Number(agg._sum.debit ?? 0) - Number(agg._sum.credit ?? 0));
  const entries = await db.journalEntry.findMany({
    where: { status: "POSTED", date: { gte: fromAt, lt: istDayEnd(period.to) }, lines: { some: { accountId: { in: ids } } } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: {
      id: true, number: true, date: true, narration: true,
      lines: { select: { accountId: true, debit: true, credit: true, account: { select: { code: true, name: true } } } },
    },
  });
  const mine = new Set(ids);
  let balance = opening;
  let receipts = 0;
  let payments = 0;
  const rows: CashBookRow[] = [];
  for (const e of entries) {
    let dr = 0;
    let cr = 0;
    const own = new Set<string>();
    const contra = new Set<string>();
    for (const l of e.lines) {
      if (mine.has(l.accountId)) {
        dr += Number(l.debit);
        cr += Number(l.credit);
        own.add(l.account.name);
      } else {
        contra.add(l.account.name);
      }
    }
    const receipt = r2(dr);
    const payment = r2(cr);
    balance = r2(balance + receipt - payment);
    receipts = r2(receipts + receipt);
    payments = r2(payments + payment);
    rows.push({
      journalId: e.id, date: e.date, day: istDay(e.date) ?? "", number: e.number, narration: e.narration,
      account: [...own].join(", "), contra: contra.size ? [...contra].join(", ") : "Transfer between cash / bank accounts",
      receipt, payment, balance,
    });
  }
  return { accounts, account: chosen, period, opening, receipts, payments, closing: r2(opening + receipts - payments), rows };
}

// ── Supplier performance ───────────────────────────────────────────────────────

export type SupplierPerformanceRow = {
  /** 1 = best; null when there are too few receipts to score. */
  rank: number | null;
  partyId: number;
  code: string;
  name: string;
  receipts: number;
  quality: number | null;
  delivery: number | null;
  returns: number | null;
  score: number | null;
  risk: VendorRisk | null;
  enough: boolean;
  acceptedQty: number;
  rejectedQty: number;
  onTime: number;
  withExpectedDate: number;
  avgDaysLate: number | null;
  receivedValue: number;
  returnedValue: number;
};

export type SupplierPerformance = { asOf: string; windowDays: number; since: string; rows: SupplierPerformanceRow[] };

/**
 * Active suppliers ranked by their vendor scorecard over `windowDays` back from `asOf` (the same
 * GRNs, quality checks and returns as vendorScorecard, none after the as-of IST day): scored
 * suppliers by score, then the unscored ones; ties by receipts, quality, then name.
 */
export async function supplierPerformanceData(
  db: DbClient = prisma,
  opts: { asOf?: Date; windowDays?: number } = {},
): Promise<SupplierPerformance> {
  const asOf = opts.asOf ?? new Date();
  const windowDays = opts.windowDays ?? 365;
  const since = new Date(asOf.getTime() - windowDays * DAY_MS);
  // Nothing after the as-of IST day counts (documents are dated at UTC midnight of their IST day,
  // which can be later than `asOf` on the same day).
  const until = istDayEnd(istDay(asOf) ?? todayISO());
  const parties = await db.party.findMany({
    where: { isActive: true, type: { in: ["SUPPLIER", "BOTH"] } },
    select: { id: true, code: true, name: true },
  });
  const partyIds = parties.map((p) => p.id);
  const grns = partyIds.length
    ? await db.gRN.findMany({
        where: { partyId: { in: partyIds }, date: { gte: since, lt: until }, status: { not: "CANCELLED" } },
        select: {
          partyId: true,
          date: true,
          po: { select: { expectedDate: true } },
          lines: { select: { qty: true, qtyAccepted: true, qtyRejected: true, rate: true } },
          qualityChecks: { select: { result: true } },
        },
      })
    : [];
  const returns = partyIds.length
    ? await db.purchaseReturn.findMany({
        where: { partyId: { in: partyIds }, date: { gte: since, lt: until }, status: { in: ["APPROVED", "PROCESSED"] } },
        select: { partyId: true, subtotal: true },
      })
    : [];
  const grnsBy = new Map<number, typeof grns>();
  for (const g of grns) grnsBy.set(g.partyId, [...(grnsBy.get(g.partyId) ?? []), g]);
  const returnsBy = new Map<number, typeof returns>();
  for (const r of returns) returnsBy.set(r.partyId, [...(returnsBy.get(r.partyId) ?? []), r]);
  const rows: SupplierPerformanceRow[] = parties.map((p) => {
    const s = scoreVendor(grnsBy.get(p.id) ?? [], returnsBy.get(p.id) ?? [], windowDays);
    return {
      rank: null, partyId: p.id, code: p.code, name: p.name,
      receipts: s.receipts, quality: s.quality, delivery: s.delivery, returns: s.returns, score: s.score, risk: s.risk, enough: s.enough,
      acceptedQty: s.details.acceptedQty, rejectedQty: s.details.rejectedQty, onTime: s.details.onTime,
      withExpectedDate: s.details.withExpectedDate, avgDaysLate: s.details.avgDaysLate,
      receivedValue: s.details.receivedValue, returnedValue: s.details.returnedValue,
    };
  });
  const desc = (a: number | null, b: number | null) => (b ?? -1) - (a ?? -1);
  rows.sort((a, b) => {
    if ((a.score === null) !== (b.score === null)) return a.score === null ? 1 : -1;
    return desc(a.score, b.score) || b.receipts - a.receipts || desc(a.quality, b.quality) || a.name.localeCompare(b.name);
  });
  let rank = 0;
  for (const r of rows) if (r.score !== null) r.rank = ++rank;
  return { asOf: istDay(asOf) ?? todayISO(), windowDays, since: istDay(since) ?? "", rows };
}

const pct = (v: number | null) => (v === null ? "" : r2(v * 100));

function supplierPerformanceCsv(sp: SupplierPerformance): string {
  return buildCsv(
    ["Rank", "Code", "Supplier", "Receipts", "Quality %", "On-time %", "Returns %", "Score", "Risk", "Accepted qty", "Rejected qty", "Avg days late", "Received value", "Returned value"],
    sp.rows.map((r) => [
      r.rank ?? "", r.code, r.name, r.receipts, pct(r.quality), pct(r.delivery), pct(r.returns), r.score === null ? "" : r3(r.score),
      r.risk ?? "Not enough receipts", r.acceptedQty, r.rejectedQty, r.avgDaysLate ?? "", r.receivedValue, r.returnedValue,
    ]),
  );
}

// ── Period report handlers (routed by ext/financeReports.ts, permission reports:read) ──

const periodQuery = z.object({
  fy: z.string().trim().max(12, { message: "fy must look like 2026-27" }).optional(),
  from: isoDay("from").optional(),
  to: isoDay("to").optional(),
  format: formatParam,
});

/** GET /reports/trial-balance?fy | from&to &format=json|csv */
export async function trialBalance(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(periodQuery, req.nextUrl.searchParams);
    const tb = await trialBalanceData(prisma, await resolvePeriod(q, prisma));
    if (q.format === "csv") return csvResponse(trialBalanceCsv(tb), `trial-balance-${tb.period.from}-to-${tb.period.to}.csv`);
    return ok(tb);
  });
}

/** GET /reports/pnl?fy | from&to &format=json|csv */
export async function profitAndLoss(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(periodQuery, req.nextUrl.searchParams);
    const pl = await profitAndLossData(prisma, await resolvePeriod(q, prisma));
    if (q.format === "csv") return csvResponse(profitAndLossCsv(pl), `profit-and-loss-${pl.period.from}-to-${pl.period.to}.csv`);
    return ok(pl);
  });
}

const balanceSheetQuery = z.object({ asOf: isoDay("asOf").optional(), format: formatParam });

/** GET /reports/balance-sheet?asOf&format=json|csv */
export async function balanceSheet(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(balanceSheetQuery, req.nextUrl.searchParams);
    const bs = await balanceSheetData(prisma, q.asOf ?? todayISO());
    if (q.format === "csv") return csvResponse(balanceSheetCsv(bs), `balance-sheet-${bs.asOf}.csv`);
    return ok(bs);
  });
}

const cashBookQuery = z.object({
  from: isoDay("from").optional(),
  to: isoDay("to").optional(),
  account: z.string().trim().max(40, { message: "account is too long" }).optional(),
  format: formatParam,
});

/** GET /reports/cash-book?from&to&account(code or id)&format=json|csv — defaults to this month. */
export async function cashBook(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(cashBookQuery, req.nextUrl.searchParams);
    const book = await cashBookData(prisma, await resolvePeriod(q, prisma, "month"), q.account);
    if (q.format === "csv") {
      const rows: unknown[][] = [[book.period.from, "", "", "Opening balance brought forward", "", "", "", book.opening]];
      for (const r of book.rows) rows.push([r.day, r.number, r.account, r.narration ?? "", r.contra, r.receipt, r.payment, r.balance]);
      rows.push(["", "", "", "Total", "", book.receipts, book.payments, book.closing]);
      return csvResponse(
        buildCsv(["Date", "Voucher", "Cash / bank account", "Narration", "Contra account", "Receipt", "Payment", "Balance"], rows),
        `cash-book-${book.account?.code ?? "all"}-${book.period.from}-to-${book.period.to}.csv`,
      );
    }
    return ok(book);
  });
}

const supplierPerformanceQuery = z.object({
  asOf: isoDay("asOf").optional(),
  days: z.coerce.number().int().min(30, { message: "days must be between 30 and 1095" }).max(1095, { message: "days must be between 30 and 1095" }).optional(),
  format: formatParam,
});

/** GET /reports/supplier-performance?asOf&days&format=json|csv */
export async function supplierPerformance(req: NextRequest, user: SessionUser): Promise<Response> {
  const denied = denyReports(user);
  if (denied) return denied;
  return guard(async () => {
    const q = parseQuery(supplierPerformanceQuery, req.nextUrl.searchParams);
    const sp = await supplierPerformanceData(prisma, {
      asOf: q.asOf ? new Date(istDayEnd(q.asOf).getTime() - 1) : undefined,
      windowDays: q.days,
    });
    if (q.format === "csv") return csvResponse(supplierPerformanceCsv(sp), `supplier-performance-${sp.asOf}.csv`);
    return ok(sp);
  });
}
