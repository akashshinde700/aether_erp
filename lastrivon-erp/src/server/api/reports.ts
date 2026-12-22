import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { audit, bad, ok, posInt } from "@/lib/api";
import { stockByItem } from "@/lib/stock";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { buildReceivablesAging } from "@/lib/receivablesAging";
import { buildCsv } from "@/lib/csv";
import {
  ddmmyyyy,
  invoiceLineSplit,
  isCustomerOutwardCreditNote,
  isIsoDateOnly,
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

export async function generalLedger(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const sp = req.nextUrl.searchParams;
  const accountId = posInt(sp.get("accountId"));
  const from = sp.get("from");
  const to = sp.get("to");
  if ((from && !isIsoDateOnly(from)) || (to && !isIsoDateOnly(to))) {
    return bad("Dates must be valid YYYY-MM-DD values");
  }

  const rows = await prisma.journalLine.findMany({
    where: {
      ...(accountId ? { accountId } : {}),
      journalEntry: {
        status: "POSTED",
        ...(from || to
          ? {
              date: {
                ...(from ? { gte: new Date(`${from}T00:00:00.000Z`) } : {}),
                ...(to ? { lte: new Date(`${to}T23:59:59.999Z`) } : {}),
              },
            }
          : {}),
      },
    },
    orderBy: [{ journalEntry: { date: "asc" } }, { id: "asc" }],
    include: { account: true, journalEntry: true },
  });

  const out: {
    id: number;
    date: Date;
    number: string;
    narration: string | null;
    account: string;
    debit: number;
    credit: number;
    balance: number;
  }[] = [];
  let balance = 0;
  for (const r of rows) {
    const debit = Number(r.debit);
    const credit = Number(r.credit);
    balance = r2(balance + debit - credit);
    out.push({
      id: r.id,
      date: r.journalEntry.date,
      number: r.journalEntry.number,
      narration: r.journalEntry.narration,
      account: `${r.account.code} · ${r.account.name}`,
      debit,
      credit,
      balance,
    });
  }
  return ok({ rows: out });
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

export async function gstr1(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const { start, end, fp } = periodBounds(req.nextUrl.searchParams.get("period"));
  const company = await prisma.company.findFirst();
  if (!company?.gstin) return bad("Set the company GSTIN on the Settings screen before exporting GST returns", 400);

  const [invoices, rawNotes, cancelled] = await Promise.all([
    periodInvoices(start, end),
    prisma.creditDebitNote.findMany({
      where: { kind: "CREDIT", status: "POSTED", date: { gte: start, lte: end } },
      include: { party: true },
      orderBy: { number: "asc" },
    }),
    prisma.salesInvoice.count({ where: { date: { gte: start, lte: end }, status: "CANCELLED" } }),
  ]);

  // Exclude supplier/jobwork credit notes from outward GST returns
  const notes = rawNotes.filter((n) => isCustomerOutwardCreditNote(n));

  const warnings: string[] = [];
  const b2bMap = new Map<string, B2bInvoiceEntry[]>();
  const b2csMap = new Map<string, { pos: number; ty: string; rt: number; txval: number; camt: number; samt: number; iamt: number }>();
  const hsnMap = new Map<string, { hsn: string; uqc: string; rt: number; qty: number; txval: number; camt: number; samt: number; iamt: number }>();

  for (const inv of invoices) {
    const items = invoiceLineSplit(inv);
    const pos = inv.party.stateCode ?? company.stateCode;

    for (const it of items) {
      if (!it.hsn) {
        warnings.push(`${it.itemCode || `line ${it.num}`} (${inv.number}): no HSN code on item master — grouped under blank HSN`);
      }
      const hsnKey = `${it.hsn ?? ""}|${it.rt}`;
      const hsnRow = hsnMap.get(hsnKey) ?? { hsn: it.hsn ?? "", uqc: it.uqc, rt: it.rt, qty: 0, txval: 0, camt: 0, samt: 0, iamt: 0 };
      hsnRow.qty = r3(hsnRow.qty + it.qty);
      hsnRow.txval = r2(hsnRow.txval + it.txval);
      hsnRow.camt = r2(hsnRow.camt + it.camt);
      hsnRow.samt = r2(hsnRow.samt + it.samt);
      hsnRow.iamt = r2(hsnRow.iamt + it.iamt);
      hsnMap.set(hsnKey, hsnRow);
    }

    if (inv.party.gstin) {
      const arr = b2bMap.get(inv.party.gstin) ?? [];
      arr.push({
        inum: inv.number,
        idt: ymd(new Date(inv.date)),
        val: r2(Number(inv.total)),
        pos,
        rchrg: false,
        inv_typ: "R",
        itms: items.map((it) => ({
          num: it.num,
          itm_det: { rt: it.rt, txval: it.txval, camt: it.camt, samt: it.samt, iamt: it.iamt, csamt: 0, hsn: it.hsn ?? "" },
        })),
      });
      b2bMap.set(inv.party.gstin, arr);
    } else {
      // Group unregistered B2CS outward supplies by (POS, GST rate)
      for (const it of items) {
        const key = `${pos}|${it.rt}`;
        const row = b2csMap.get(key) ?? { pos, ty: "OE", rt: it.rt, txval: 0, camt: 0, samt: 0, iamt: 0 };
        row.txval = r2(row.txval + it.txval);
        row.camt = r2(row.camt + it.camt);
        row.samt = r2(row.samt + it.samt);
        row.iamt = r2(row.iamt + it.iamt);
        b2csMap.set(key, row);
      }
    }
  }

  const numbers = invoices.map((i) => i.number);
  const filing = {
    gstin: company.gstin,
    fp,
    b2b: [...b2bMap.entries()].map(([ctin, inv]) => ({ ctin, inv })),
    b2cs: [...b2csMap.values()].filter((r) => r.txval > 0),
    cdnr: notes
      .filter((n) => Boolean(n.party.gstin))
      .map((n) => ({
        ctin: n.party.gstin,
        typ: "C",
        nt_num: n.number,
        nt_dt: ymd(new Date(n.date)),
        val: r2(Number(n.amount)),
        pos: n.party.stateCode ?? company.stateCode,
      })),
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
      where: { kind: "CREDIT", status: "POSTED", date: { gte: start, lte: end } },
      include: { party: true },
    }),
  ]);

  const notes = rawNotes.filter((n) => isCustomerOutwardCreditNote(n));
  let txval = 0;
  let camt = 0;
  let samt = 0;
  let iamt = 0;
  const unreg = new Map<number, { pos: number; txval: number; camt: number; samt: number; iamt: number }>();

  for (const inv of invoices) {
    const t = r2(Number(inv.subtotal) - Number(inv.discount));
    txval = r2(txval + t);
    camt = r2(camt + Number(inv.cgst));
    samt = r2(samt + Number(inv.sgst));
    iamt = r2(iamt + Number(inv.igst));
    if (!inv.party.gstin && (inv.party.stateCode ?? company.stateCode) !== company.stateCode) {
      const pos = inv.party.stateCode ?? company.stateCode;
      const row = unreg.get(pos) ?? { pos, txval: 0, camt: 0, samt: 0, iamt: 0 };
      row.txval = r2(row.txval + t);
      row.iamt = r2(row.iamt + Number(inv.igst));
      unreg.set(pos, row);
    }
  }

  // Credit notes carry their own taxable value and GST split (subtotal/cgst/sgst/igst),
  // which may be zero for legacy rows — derive that from amount when absent.
  const noteTax = notes.reduce(
    (acc, n) => {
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
        row.txval = r2(row.txval - (hasBreakdown ? subtotal : amount));
        row.iamt = r2(row.iamt - (hasBreakdown ? igst : 0));
        row.camt = r2(row.camt - (hasBreakdown ? cgst : 0));
        unreg.set(pos, row);
      }
      return acc;
    },
    { txval: 0, cgst: 0, sgst: 0, igst: 0, total: 0 },
  );

  return ok({
    worksheet: {
      fp,
      gstin: company.gstin,
      sup_details: {
        osup_det: {
          txval: r2(txval - noteTax.txval),
          iamt: r2(iamt - noteTax.igst),
          camt: r2(camt - noteTax.cgst),
          samt: r2(samt - noteTax.sgst),
        },
      },
      inter_sup: { unreg_details: [...unreg.values()].filter((row) => Object.values(row).some((v) => v !== row.pos)) },
      itc_elg: {
        itc_avl: [{ igst: 0, cgst: 0, sgst: 0 }, { igst: 0, cgst: 0, sgst: 0 }, { igst: 0, cgst: 0, sgst: 0 }],
        itc_net: { igst: 0, cgst: 0, sgst: 0 },
      },
      note: "Draft worksheet only: customer outward credit notes are netted using their stored taxable value and CGST/SGST/IGST split, and unregistered outward supplies are reduced by notes issued to unregistered buyers. Input tax credit, reverse charge, interest, and prior-period adjustments must be verified by an accountant before filing.",
    },
    period: fp,
    creditNoteValue: noteTax.total,
    creditNoteTax: { txval: noteTax.txval, cgst: noteTax.cgst, sgst: noteTax.sgst, igst: noteTax.igst },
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
  const warnings = items.filter((it) => !it.hsn).map((it) => `${it.itemCode}: no HSN code on the item master`);
  const out = {
    Version: "1.1",
    TranDtls: { typ: "INVOICE", supTyp: "B2B" },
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
      Gstin: inv.party.gstin ?? "",
      LglNm: inv.party.name,
      Addr1: inv.party.addressLine ?? "",
      City: inv.party.city ?? "",
      Pin: inv.party.pincode ?? "",
      Pos: inv.party.stateCode ?? company.stateCode,
      Stcd: inv.party.stateCode ?? company.stateCode,
    },
    ItemList: items.map((it, i) => ({
      SlNo: String(i + 1),
      PrdDesc: inv.lines[i].item?.name ?? inv.lines[i].description,
      HsnCode: it.hsn ?? "",
      Qty: it.qty,
      Unit: it.uqc,
      UnitPrice: Number(inv.lines[i].rate),
      AssAmt: it.txval,
      GstRt: it.rt,
      IgstAmt: it.iamt,
      CgstAmt: it.camt,
      SgstAmt: it.samt,
      RndOffAmt: i === 0 ? Number(inv.roundOff) : 0,
      TotItemVal: r2(it.txval + it.iamt + it.camt + it.samt),
    })),
    ValDtls: {
      AssVal: r2(Number(inv.subtotal) - Number(inv.discount)),
      CgstVal: r2(Number(inv.cgst)),
      SgstVal: r2(Number(inv.sgst)),
      IgstVal: r2(Number(inv.igst)),
      RndOffAmt: Number(inv.roundOff),
      TotInvVal: Number(inv.total),
    },
  };
  return ok({ einvoice: out, warnings, invoiceNumber: inv.number });
}

export async function receivablesAging(req: NextRequest, user: SessionUser): Promise<Response> {
  if (!can(user.role, "reports", "read")) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const format = req.nextUrl.searchParams.get("format") ?? "json";
  if (format !== "json" && format !== "csv") return bad("Aging format must be json or csv", 400);
  const invoices = await prisma.salesInvoice.findMany({
    where: { status: { in: POSTED_INVOICE_STATUSES } },
    include: { party: true },
    orderBy: { date: "asc" },
  });
  const aging = buildReceivablesAging(invoices);
  if (format === "csv") {
    const csv = buildCsv(
      ["Invoice", "Customer", "Invoice date", "Due date", "Total", "Paid", "Returned", "Outstanding", "Age days", "Bucket"],
      aging.rows.map((row) => [
        row.number, row.party, ymd(row.date), row.dueDate ? ymd(row.dueDate) : "",
        row.total, row.paid, row.returned, row.outstanding, row.age, row.bucket,
      ]),
    );
    return new NextResponse(`\uFEFF${csv}`, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="receivables-aging-${ymd(new Date())}.csv"`,
      },
    });
  }
  return ok({
    rows: aging.rows.map((row) => ({
      ...row,
      date: ymd(row.date),
      dueDate: row.dueDate ? ymd(row.dueDate) : null,
    })),
    byParty: aging.byParty,
    totals: aging.totals,
    grand: aging.grand,
  });
}

export async function purchaseSuggestions(user: SessionUser): Promise<Response> {
  if (!can(user.role, "purchase-orders", "read")) return bad(`Your role (${user.role}) cannot read purchasing`, 403);
  const [items, stock, lastLines] = await Promise.all([
    prisma.item.findMany({
      where: { isActive: true, type: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] } },
      include: { uom: true },
      orderBy: { code: "asc" },
    }),
    stockByItem(),
    prisma.purchaseOrderLine.findMany({
      where: { po: { status: { not: "CANCELLED" } } },
      include: { po: { include: { party: true } } },
      orderBy: [{ po: { date: "desc" } }, { id: "desc" }],
    }),
  ]);
  const lastByItem = new Map<number, (typeof lastLines)[number]>();
  for (const l of lastLines) {
    if (!lastByItem.has(l.itemId)) lastByItem.set(l.itemId, l);
  }
  const rows = items
    .filter((i) => Number(i.minStock ?? 0) > 0 && (stock[i.id] ?? 0) <= Number(i.minStock) + 0.001)
    .map((i) => {
      const last = lastByItem.get(i.id);
      const stockQty = stock[i.id] ?? 0;
      return {
        itemId: i.id,
        code: i.code,
        name: i.name,
        uom: i.uom?.code ?? "-",
        stock: stockQty,
        minStock: Number(i.minStock),
        suggestedQty: r3(Math.max(Number(i.minStock) * 2 - stockQty, 1)),
        lastRate: last ? Number(last.rate) : null,
        vendorId: last?.po?.partyId ?? null,
        vendorName: last?.po?.party?.name ?? null,
        lastPoNo: last?.po?.number ?? null,
      };
    });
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
