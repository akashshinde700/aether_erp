import { NextRequest, NextResponse } from "next/server";
import { isIP } from "node:net";
import { prisma } from "@/lib/db";
import { guard, ok, bad, audit, num, dateOf } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { computeTotals } from "@/lib/tax";
import { postMovement, stockByItem } from "@/lib/stock";
import { postJournal, autoJournalInvoice, autoJournalPayment, autoJournalGrn, autoJournalVendorBill } from "@/lib/journal";
import { notifyUsers, notifyRoles } from "@/lib/notify";
import { isManager, isHsnApprover } from "@/lib/auth";
import { can, accessOf } from "@/lib/permissions";
import { validateChecklistPayload } from "@/lib/checklist";
import {
  ALLOWED_REF_TYPES, MAX_PER_RECORD, MAX_UPLOAD_MB, MIME_BY_EXT,
  assertAllowed, extOf, readStored, removeStored, safeDownloadName, saveUpload,
} from "@/lib/attachments";

const P: any = prisma;

/** DB-fresh HSN approver check — the JWT may predate a grant/revoke, so the
 *  gate re-reads the user row: Admin role or an explicit canApproveHsn grant. */
async function hsnApproverGate(userId: number): Promise<boolean> {
  const u = await P.user.findUnique({ where: { id: userId }, select: { role: true, canApproveHsn: true } });
  return isHsnApprover(u ?? { role: "none" });
}

/** Ids of every active user who may approve HSN codes (Admin + granted users). */
async function hsnApproverIds(): Promise<number[]> {
  const us = await P.user.findMany({ where: { isActive: true, OR: [{ role: "ADMIN" }, { canApproveHsn: true }] }, select: { id: true } });
  return us.map((u: any) => u.id);
}

/* ─────────────── helpers ─────────────── */

async function linesOf(body: any) {
  const ls = Array.isArray(body?.lines) ? body.lines : [];
  return ls.filter((l: any) => Object.values(l).some((v) => String(v ?? "").trim() !== ""));
}

function docPayload(body: any, fields: string[]) {
  const out: Record<string, any> = {};
  for (const f of fields) {
    if (body?.[f] !== undefined && body?.[f] !== null && body?.[f] !== "") out[f] = body[f];
  }
  return out;
}

async function recalcInvoiceStatus(id: number) {
  const inv = await P.salesInvoice.findUnique({ where: { id }, include: { payments: true } });
  if (!inv) return;
  const paid = inv.payments.reduce((s: number, p: any) => s + Number(p.amount), 0);
  let status = inv.status;
  if (inv.status !== "DRAFT" && inv.status !== "CANCELLED") {
    if (paid >= Number(inv.total) - 0.01) status = "PAID";
    else if (paid > 0) status = "PARTIALLY_PAID";
    else if (inv.dueDate && new Date(inv.dueDate) < new Date()) status = "OVERDUE";
    else status = "ISSUED";
  }
  await P.salesInvoice.update({ where: { id }, data: { amountPaid: paid, status } });
}

/* ─────────────── GET (lists) ─────────────── */

const LISTS: Record<string, () => Promise<any>> = {
  parties: () => P.party.findMany({ orderBy: { name: "asc" } }),
  items: () => P.item.findMany({ orderBy: { code: "asc" }, include: { uom: true, category: true } }),
  warehouses: () => P.warehouse.findMany({ orderBy: { code: "asc" } }),
  accounts: () => P.account.findMany({ orderBy: { code: "asc" } }),
  employees: () => P.employee.findMany({ orderBy: { name: "asc" } }),
  leaves: () => P.leaveRequest.findMany({ orderBy: { requestedAt: "desc" }, include: { employee: true } }),
  leads: () => P.lead.findMany({ orderBy: { createdAt: "desc" } }),
  users: () => P.user.findMany({ orderBy: { id: "asc" }, select: { id: true, email: true, name: true, role: true, isActive: true, departmentId: true, department: { select: { id: true, name: true } } } }),
  departments: () => P.department.findMany({ orderBy: { id: "asc" }, include: { headUser: { select: { id: true, name: true, email: true } } } }),
  company: () => P.company.findFirst(),
  quotations: () => P.quotation.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
  "sales-orders": () => P.salesOrder.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
  invoices: () => P.salesInvoice.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
  dispatch: () => P.dispatchChallan.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
  "sales-returns": () => P.salesReturn.findMany({ orderBy: { id: "desc" }, include: { party: true, invoice: true } }),
  "purchase-orders": () => P.purchaseOrder.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
  grn: () => P.gRN.findMany({ orderBy: { id: "desc" }, include: { party: true, po: true } }),
  "purchase-returns": () => P.purchaseReturn.findMany({ orderBy: { id: "desc" }, include: { party: true, grn: true } }),
  journals: () => P.journalEntry.findMany({ orderBy: { id: "desc" }, include: { lines: { include: { account: true } } } }),
  payments: () => P.payment.findMany({ orderBy: { id: "desc" }, include: { party: true, invoice: true } }),
  "stock-entries": () => P.stockEntry.findMany({ orderBy: { id: "desc" }, include: { warehouse: true } }),
  boms: () => P.bom.findMany({ orderBy: { id: "desc" }, include: { finishedItem: true } }),
  jobcards: () => P.jobcard.findMany({ orderBy: { id: "desc" }, include: { party: true, item: true, operations: { orderBy: { sequence: "asc" } } } }),
  production: () => P.productionBatch.findMany({ orderBy: { id: "desc" }, include: { item: true, jobcard: true, bom: true, materials: { include: { item: true } } } }),
  quality: () => P.qualityCheck.findMany({ orderBy: { id: "desc" }, include: { lines: true } }),
  jobwork: () => P.jobworkChallan.findMany({ orderBy: { id: "desc" }, include: { party: true, lines: { include: { item: true } } } }),
  expenses: () => P.expense.findMany({ orderBy: { id: "desc" }, include: { party: { select: { id: true, name: true } } } }),
  machines: () => P.machine.findMany({ orderBy: { code: "asc" }, include: { department: true } }),
  processes: () => P.process.findMany({ orderBy: { code: "asc" } }),
  "customer-material": () => P.customerMaterialMovement.findMany({ orderBy: { date: "desc" }, include: { party: true, jobcard: true } }),
  "vendor-bills": () => P.vendorBill.findMany({ orderBy: { id: "desc" }, include: { party: true, grn: true } }),
  "back-orders": () => P.backOrder.findMany({ orderBy: { id: "desc" }, include: { salesOrder: true, item: true } }),
  "issue-slips": () => P.issueSlip.findMany({ orderBy: { id: "desc" }, include: { warehouse: true, jobcard: true, bom: true, lines: { include: { item: true } } } }),
  "credit-notes": () => P.creditDebitNote.findMany({ orderBy: { id: "desc" }, include: { party: true } }),
  "hsn-approvals": () => P.hsnTask.findMany({ orderBy: { dueAt: "asc" }, include: { item: true } }),
  "rate-history": () => P.itemRateHistory.findMany({ orderBy: { id: "desc" }, take: 300, include: { item: true } }),
};

// modules where a read of the list means the module key itself
const LIST_MODULE: Record<string, string> = {
  "sales-orders": "sales-orders", "purchase-orders": "purchase-orders", "purchase-returns": "purchase-returns",
  "sales-returns": "sales-returns", "stock-entries": "stock-entries", "reports": "reports",
  dispatch: "dispatch", grn: "grn", jobcards: "jobcards", jobwork: "jobwork", jobcardFlow: "jobcardFlow",
  "issue-slips": "issue-slips", "credit-notes": "credit-notes", "hsn-approvals": "approvals", "rate-history": "items",
};

/** OPERATOR/PE row-scope on jobcards (UTech list() semantics). */
async function scopeJobcardsFor(user: any) {
  let where: any = {};
  if (user.role === "OPERATOR") {
    const asg = await P.assignment.findMany({
      where: { assignedToId: user.id, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a: any) => a.attachment.refId))];
    where = { OR: [{ assignedOperatorId: user.id }, ...(ids.length ? [{ id: { in: ids } }] : [])] };
  } else if (user.role === "PROJECT_ENGINEER") {
    const asg = await P.assignment.findMany({
      where: { assignedToId: user.id, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a: any) => a.attachment.refId))];
    where = { OR: [{ projectEngineerId: user.id }, { assignedOperatorId: user.id }, ...(ids.length ? [{ id: { in: ids } }] : [])] };
  } else if (user.role === "DEPARTMENT_HEAD") {
    const member = await P.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
    if (!member?.departmentId) return { id: -1 };
    const asg = await P.assignment.findMany({
      where: { departmentId: member.departmentId, attachment: { refType: "JOBCARD" } },
      select: { attachment: { select: { refId: true } } },
    });
    const ids = [...new Set(asg.map((a: any) => a.attachment.refId))];
    where = { id: { in: ids.length ? ids : [-1] } };
  }
  return where;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  return guard(async (user) => {
    const [a, b, c] = path;
    if (a === "reports" && b === "general-ledger") return generalLedger(req);
    if (a === "reports" && b === "gstr-1") return gstr1(req, user);
    if (a === "reports" && b === "gstr-3b") return gstr3b(req, user);
    if (a === "reports" && b === "receivables-aging") return receivablesAging(user);
    if (a === "reports" && b === "purchase-suggestions") return purchaseSuggestions(user);
    if (a === "reports" && b === "tally-masters") return tallyMasters(req, user);
    if (a === "reports" && b === "tally-vouchers") return tallyVouchers(req, user);
    if (a === "invoices" && c === "e-invoice") return eInvoiceJson(num(b), user);
    if (a === "search" && !b) return searchAll(req);
    if (a === "numbering" && !b) return ok(await P.numberSequence.findMany({ orderBy: { key: "asc" } }));
    if (a === "notifications" && b === "unread-count") return unreadCount(user);
    if (a === "notifications" && !b) return listNotifications(user);
    if (a === "attachments" && b && b !== "file" && c) return listAttachments(user, b, num(c));
    if (a === "attachments" && b === "file" && c) return downloadAttachment(user, num(c), req);
    if (a === "assignments" && !b) return listAssignments(req, user);
    const lister = LISTS[a ?? ""];
    if (!b && lister) {
      // RBAC gate on every list read
      const mod = LIST_MODULE[a] ?? a;
      if (!can(user.role, mod, "read")) return bad(`Your role (${user.role}) cannot read ${mod}`, 403);
      if (a === "jobcards") {
        const where = await scopeJobcardsFor(user);
        const items = await P.jobcard.findMany({
          where, orderBy: { id: "desc" },
          include: { party: true, item: true, operations: { orderBy: { sequence: "asc" } },
            assignedOperator: { select: { id: true, name: true } },
            projectEngineer: { select: { id: true, name: true } } },
        });
        return ok(items);
      }
      return ok(await lister());
    }
    return bad(`Unknown resource: /${path.join("/")}`, 404);
  });
}

async function generalLedger(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const accountId = num(sp.get("accountId"));
  const from = sp.get("from");
  const to = sp.get("to");
  const rows = await P.journalLine.findMany({
    where: accountId ? { accountId } : {},
    orderBy: [{ journalEntry: { date: "asc" } }, { id: "asc" }],
    include: { account: true, journalEntry: true },
  });
  const filtered = rows.filter((r: any) => {
    const d = new Date(r.journalEntry.date);
    if (from && d < new Date(from)) return false;
    if (to && d > new Date(to + "T23:59:59")) return false;
    return r.journalEntry.status === "POSTED";
  });
  let balance = 0;
  const out = filtered.map((r: any) => {
    balance += Number(r.debit) - Number(r.credit);
    return {
      id: r.id, date: r.journalEntry.date, number: r.journalEntry.number,
      narration: r.journalEntry.narration, account: r.account.code + " · " + r.account.name,
      debit: Number(r.debit), credit: Number(r.credit), balance,
    };
  });
  return ok({ rows: out });
}

/* ─────────────── GST filing exports & Tally XML (UTech parity) ─────────────── */
/* Draft files for review and manual upload — nothing here files a return. */

const r2 = (x: number) => Math.round(x * 100) / 100;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function isIsoDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
const ddmmyyyy = (d: Date) => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
const tally8 = (d: Date) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;

function periodBounds(period: string | null): { start: Date; end: Date; fp: string } {
  const s = String(period ?? "").trim();
  let mm = 0, yy = 0;
  let m = /^(\d{2})(\d{4})$/.exec(s);
  if (m) { mm = +m[1]; yy = +m[2]; }
  else {
    m = /^(\d{4})-(\d{2})$/.exec(s);
    if (m) { yy = +m[1]; mm = +m[2]; }
  }
  if (mm < 1 || mm > 12) { const now = new Date(); mm = now.getMonth() + 1; yy = now.getFullYear(); }
  return { start: new Date(yy, mm - 1, 1), end: new Date(yy, mm, 0, 23, 59, 59, 999), fp: `${String(mm).padStart(2, "0")}${yy}` };
}

const MAX_TALLY_XML_BYTES = 5 * 1024 * 1024;
const MAX_TALLY_ROWS = 500;
const MAX_TALLY_VOUCHER_DAYS = 92;

function xmlResponse(xml: string, filename: string) {
  if (Buffer.byteLength(xml, "utf8") > MAX_TALLY_XML_BYTES) {
    return bad("Tally XML exceeds the 5 MB safety limit; split the export into smaller ranges", 413);
  }
  return new NextResponse(xml, {
    status: 200,
    headers: { "content-type": "text/xml; charset=utf-8", "content-disposition": `attachment; filename="${filename}"` },
  });
}

const REPORT_GATE = (user: any) => can(user.role, "reports", "read");

async function periodInvoices(start: Date, end: Date) {
  return P.salesInvoice.findMany({
    where: { date: { gte: start, lte: end }, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] } },
    include: { party: true, lines: { include: { item: { include: { uom: true } } } } },
    orderBy: { number: "asc" },
  });
}

/** Line split used by GSTR-1/e-invoice: line taxable is net of the header
 *  discount (proportional), line tax is scaled to the stored header figures. */
function invoiceLineSplit(inv: any) {
  const taxable = Number(inv.subtotal) - Number(inv.discount);
  const share = taxable > 0 ? 1 / taxable : 0;
  return inv.lines.map((l: any, i: number) => {
    const lineTaxable = r2(Number(l.amount) * taxable * share);
    return {
      num: i + 1,
      rt: Number(l.gstRate),
      txval: lineTaxable,
      camt: r2(Number(inv.cgst) * lineTaxable * share),
      samt: r2(Number(inv.sgst) * lineTaxable * share),
      iamt: r2(Number(inv.igst) * lineTaxable * share),
      csamt: 0,
      hsn: l.item?.hsnCode ?? null,
      qty: Number(l.qty),
      uqc: l.item?.uom?.code ?? "NA",
      itemCode: l.item?.code ?? "",
    };
  });
}

async function gstr1(req: NextRequest, user: any) {
  if (!REPORT_GATE(user)) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const { start, end, fp } = periodBounds(req.nextUrl.searchParams.get("period"));
  const company = await P.company.findFirst();
  if (!company?.gstin) return bad("Set the company GSTIN on the Settings screen before exporting GST returns", 400);
  const [invoices, notes, cancelled] = await Promise.all([
    periodInvoices(start, end),
    P.creditDebitNote.findMany({ where: { kind: "CREDIT", status: "POSTED", date: { gte: start, lte: end } }, include: { party: true }, orderBy: { number: "asc" } }),
    P.salesInvoice.count({ where: { date: { gte: start, lte: end }, status: "CANCELLED" } }),
  ]);

  const warnings: string[] = [];
  // B2B (registered buyers) / B2C aggregated
  const b2bMap = new Map<string, any[]>();
  let b2cTx = 0, b2cCa = 0, b2cSa = 0, b2cIa = 0;
  for (const inv of invoices) {
    const items = invoiceLineSplit(inv);
    for (const it of items) if (!it.hsn) warnings.push(`${it.itemCode}: line ${it.num} of ${inv.number} has no HSN code on the item master`);
    const entry = {
      inum: inv.number, idt: ymd(new Date(inv.date)), val: r2(Number(inv.total)),
      pos: inv.party.stateCode ?? company.stateCode, rchrg: false, inv_typ: "R",
      itms: items.map((it) => ({ num: it.num, itm_det: { rt: it.rt, txval: it.txval, camt: it.camt, samt: it.samt, iamt: it.iamt, csamt: 0, hsn: it.hsn ?? "" } })),
    };
    if (inv.party.gstin) {
      const arr = b2bMap.get(inv.party.gstin) ?? [];
      arr.push(entry); b2bMap.set(inv.party.gstin, arr);
    } else {
      b2cTx += r2(Number(inv.subtotal) - Number(inv.discount));
      b2cCa += Number(inv.cgst); b2cSa += Number(inv.sgst); b2cIa += Number(inv.igst);
    }
  }
  // HSN summary across every line
  const hsnMap = new Map<string, { hsn: string; uqc: string; rt: number; qty: number; txval: number; camt: number; samt: number; iamt: number }>();
  for (const inv of invoices) {
    for (const it of invoiceLineSplit(inv)) {
      if (!it.hsn) { warnings.push(`${it.itemCode} (${inv.number}): no HSN — counted under blank in the summary`); continue; }
      const key = `${it.hsn}|${it.rt}`;
      const row = hsnMap.get(key) ?? { hsn: it.hsn, uqc: it.uqc, rt: it.rt, qty: 0, txval: 0, camt: 0, samt: 0, iamt: 0 };
      row.qty = r3(row.qty + it.qty); row.txval = r2(row.txval + it.txval);
      row.camt = r2(row.camt + it.camt); row.samt = r2(row.samt + it.samt); row.iamt = r2(row.iamt + it.iamt);
      hsnMap.set(key, row);
    }
  }
  const numbers = invoices.map((i: any) => i.number);
  const filing = {
    gstin: company.gstin,
    fp,
    b2b: [...b2bMap.entries()].map(([ctin, inv]) => ({ ctin, inv })),
    b2cs: b2cTx > 0 ? [{ pos: company.stateCode, ty: "OE", txval: r2(b2cTx), camt: r2(b2cCa), samt: r2(b2cSa), iamt: r2(b2cIa), rt: 0 }] : [],
    cdnr: notes.filter((n: any) => n.party.gstin).map((n: any) => ({
      typ: "C", nt_num: n.number, nt_dt: ymd(new Date(n.date)), val: r2(Number(n.amount)), pos: n.party.stateCode ?? company.stateCode, rt: 0,
    })),
    hsn: [...hsnMap.values()],
    doc_issue: invoices.length || cancelled
      ? { doc_typ: "Invoice", doc_num: `${numbers[0] ?? "—"} to ${numbers[numbers.length - 1] ?? "—"}`, from: numbers[0] ?? "—", to: numbers[numbers.length - 1] ?? "—", total: invoices.length, cancelled }
      : null,
  };
  return ok({ filing, warnings, period: fp, invoiceCount: invoices.length, company: { gstin: company.gstin, name: company.name } });
}

async function gstr3b(req: NextRequest, user: any) {
  if (!REPORT_GATE(user)) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const { start, end, fp } = periodBounds(req.nextUrl.searchParams.get("period"));
  const company = await P.company.findFirst();
  if (!company?.gstin) return bad("Set the company GSTIN on the Settings screen before exporting GST returns", 400);
  const [invoices, notes] = await Promise.all([
    periodInvoices(start, end),
    P.creditDebitNote.findMany({ where: { kind: "CREDIT", status: "POSTED", date: { gte: start, lte: end } }, include: { party: true } }),
  ]);
  let txval = 0, camt = 0, samt = 0, iamt = 0;
  const unreg = new Map<number, { pos: number; txval: number; camt: number; samt: number; iamt: number }>();
  for (const inv of invoices) {
    const t = r2(Number(inv.subtotal) - Number(inv.discount));
    txval += t; camt += Number(inv.cgst); samt += Number(inv.sgst); iamt += Number(inv.igst);
    if (!inv.party.gstin && (inv.party.stateCode ?? company.stateCode) !== company.stateCode) {
      const pos = inv.party.stateCode ?? company.stateCode;
      const row = unreg.get(pos) ?? { pos, txval: 0, camt: 0, samt: 0, iamt: 0 };
      row.txval = r2(row.txval + t); row.iamt = r2(row.iamt + Number(inv.igst));
      unreg.set(pos, row);
    }
  }
  const credit = notes.reduce((s: number, n: any) => s + Number(n.amount), 0);
  const net = r2(txval - credit);
  return ok({
    worksheet: {
      fp, gstin: company.gstin,
      sup_details: { osup_det: { txval: net, iamt: r2(iamt), camt: r2(camt), samt: r2(samt) } },
      inter_sup: { unreg_details: [...unreg.values()] },
      itc_elg: { itc_avl: [{ igst: 0, cgst: 0, sgst: 0 }, { igst: 0, cgst: 0, sgst: 0 }, { igst: 0, cgst: 0, sgst: 0 }], itc_net: { igst: 0, cgst: 0, sgst: 0 } },
      note: "Draft worksheet only: input tax credit, reverse charge, interest and prior-period adjustments are not stored by this ERP — the accountant must verify them before filing.",
    },
    period: fp, creditNoteValue: r2(credit),
  });
}

async function eInvoiceJson(id: number, user: any) {
  if (!can(user.role, "invoices", "read")) return bad(`Your role (${user.role}) cannot read invoices`, 403);
  const company = await P.company.findFirst();
  if (!company?.gstin) return bad("Set the company GSTIN on the Settings screen before exporting e-invoices", 400);
  const inv = await P.salesInvoice.findUnique({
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
    SellerDtls: { Gstin: company.gstin, LglNm: company.name, Addr1: company.addressLine ?? "", City: company.city ?? "", Pin: company.pincode ?? "", StateCode: company.stateCode },
    BuyerDtls: {
      Gstin: inv.party.gstin ?? "", LglNm: inv.party.name, Addr1: inv.party.addressLine ?? "", City: inv.party.city ?? "",
      Pin: inv.party.pincode ?? "", Pos: inv.party.stateCode ?? company.stateCode, Stcd: inv.party.stateCode ?? company.stateCode,
    },
    ItemList: items.map((it, i) => ({
      SlNo: String(i + 1), PrdDesc: inv.lines[i].item?.name ?? inv.lines[i].description, HsnCode: it.hsn ?? "",
      Qty: it.qty, Unit: it.uqc, UnitPrice: Number(inv.lines[i].rate), AssAmt: it.txval, GstRt: it.rt,
      IgstAmt: it.iamt, CgstAmt: it.camt, SgstAmt: it.samt, RndOffAmt: i === 0 ? Number(inv.roundOff) : 0,
      TotItemVal: r2(it.txval + it.iamt + it.camt + it.samt),
    })),
    ValDtls: {
      AssVal: r2(Number(inv.subtotal) - Number(inv.discount)), CgstVal: r2(Number(inv.cgst)), SgstVal: r2(Number(inv.sgst)),
      IgstVal: r2(Number(inv.igst)), RndOffAmt: Number(inv.roundOff), TotInvVal: Number(inv.total),
    },
  };
  return ok({ einvoice: out, warnings, invoiceNumber: inv.number });
}

async function receivablesAging(user: any) {
  if (!REPORT_GATE(user)) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const invoices = await P.salesInvoice.findMany({
    where: { status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] } },
    include: { party: true },
    orderBy: { date: "asc" },
  });
  const buckets = ["0-30", "31-60", "61-90", "90+"];
  const now = new Date();
  const rows = [];
  for (const inv of invoices) {
    const outstanding = r2(Number(inv.total) - Number(inv.amountPaid));
    if (outstanding <= 0.005) continue;
    const age = Math.floor((now.getTime() - new Date(inv.date).getTime()) / 86400000);
    const bucket = age <= 30 ? buckets[0] : age <= 60 ? buckets[1] : age <= 90 ? buckets[2] : buckets[3];
    rows.push({ number: inv.number, party: inv.party.name, date: ymd(new Date(inv.date)), dueDate: inv.dueDate ? ymd(new Date(inv.dueDate)) : null, total: Number(inv.total), paid: Number(inv.amountPaid), outstanding, age, bucket });
  }
  const byParty = new Map<string, Record<string, number>>();
  const totals: Record<string, number> = { "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
  for (const r of rows) {
    const p = byParty.get(r.party) ?? { "0-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
    p[r.bucket] = r2(p[r.bucket] + r.outstanding); totals[r.bucket] = r2(totals[r.bucket] + r.outstanding);
    byParty.set(r.party, p);
  }
  return ok({
    rows: rows.sort((a, b) => b.age - a.age),
    byParty: [...byParty.entries()].map(([party, cells]) => ({ party, ...cells, total: r2(Object.values(cells).reduce((s, x) => s + x, 0)) })).sort((a, b) => b.total - a.total),
    totals, grand: r2(Object.values(totals).reduce((s, x) => s + x, 0)),
  });
}

async function purchaseSuggestions(user: any) {
  if (!can(user.role, "purchase-orders", "read")) return bad(`Your role (${user.role}) cannot read purchasing`, 403);
  const [items, stock, lastLines] = await Promise.all([
    P.item.findMany({ where: { isActive: true, type: { in: ["RAW_MATERIAL", "SEMI_FINISHED", "CONSUMABLE"] } }, include: { uom: true }, orderBy: { code: "asc" } }),
    stockByItem(),
    P.purchaseOrderLine.findMany({
      where: { po: { status: { not: "CANCELLED" } } },
      include: { po: { include: { party: true } } },
      orderBy: [{ po: { date: "desc" } }, { id: "desc" }],
    }),
  ]);
  const lastByItem = new Map<number, any>();
  for (const l of lastLines) if (!lastByItem.has(l.itemId)) lastByItem.set(l.itemId, l);
  const rows = items
    .filter((i: any) => Number(i.minStock ?? 0) > 0 && (stock[i.id] ?? 0) <= Number(i.minStock) + 0.001)
    .map((i: any) => {
      const last = lastByItem.get(i.id);
      const stockQty = stock[i.id] ?? 0;
      return {
        itemId: i.id, code: i.code, name: i.name, uom: i.uom?.code ?? "-",
        stock: stockQty, minStock: Number(i.minStock),
        suggestedQty: r3(Math.max(Number(i.minStock) * 2 - stockQty, 1)),
        lastRate: last ? Number(last.rate) : null,
        vendorId: last?.po?.partyId ?? null, vendorName: last?.po?.party?.name ?? null, lastPoNo: last?.po?.number ?? null,
      };
    });
  return ok({ rows, at: new Date().toISOString() });
}

const TALLY_LEDGERS = { sales: "Sales Account", cgst: "Output CGST", sgst: "Output SGST", igst: "Output IGST", round: "Round Off" };

async function tallyMasters(req: NextRequest, user: any) {
  if (!REPORT_GATE(user)) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const type = req.nextUrl.searchParams.get("type") === "items" ? "items" : "parties";
  const parts: string[] = [];
  if (type === "parties") {
    const parties = await P.party.findMany({ where: { isActive: true }, orderBy: { code: "asc" }, take: MAX_TALLY_ROWS + 1 });
    if (parties.length > MAX_TALLY_ROWS) return bad(`Tally master export is limited to ${MAX_TALLY_ROWS} rows; export smaller master groups`, 413);
    for (const p of parties) {
      parts.push(
        `  <TALLYMESSAGE>\n    <LEDGER NAME="${esc(p.name)}" Action="Create">\n      <ADDRESS.LIST>\n        <ADDRESS>${esc(p.addressLine ?? "")}</ADDRESS>\n        <ADDRESS>${esc(p.city ?? "")}</ADDRESS>\n      </ADDRESS.LIST>\n      <MAILINGNAME.LIST>\n        <MAILINGNAME>${esc(p.name)}</MAILINGNAME>\n      </MAILINGNAME.LIST>\n      <COUNTRYNAME>India</COUNTRYNAME>\n      <GSTREGISTRATIONTYPE>${p.gstin ? "Regular" : "Unregistered"}</GSTREGISTRATIONTYPE>\n      <PARTYGSTIN>${esc(p.gstin ?? "")}</PARTYGSTIN>\n      <LEDGERPHONE>${esc(p.phone ?? "")}</LEDGERPHONE>\n      <LEDMAIL>${esc(p.email ?? "")}</LEDMAIL>\n    </LEDGER>\n  </TALLYMESSAGE>`);
    }
  } else {
    const items = await P.item.findMany({ where: { isActive: true }, include: { uom: true }, orderBy: { code: "asc" }, take: MAX_TALLY_ROWS + 1 });
    if (items.length > MAX_TALLY_ROWS) return bad(`Tally master export is limited to ${MAX_TALLY_ROWS} rows; export smaller master groups`, 413);
    for (const it of items) {
      parts.push(
        `  <TALLYMESSAGE>\n    <STOCKITEM NAME="${esc(it.code)}" Action="Create">\n      <DESCRIPTION>${esc(it.name)}</DESCRIPTION>\n      <BASEUNITS>${esc(it.uom?.code ?? "NA")}</BASEUNITS>\n      <GSTDETAILS.LIST>\n        <HSNDETAILS.LIST>\n          <APPLICABLEFROM>1-Apr-2023</APPLICABLEFROM>\n          <HSNCODE>${esc(it.hsnCode ?? "")}</HSNCODE>\n        </HSNDETAILS.LIST>\n      </GSTDETAILS.LIST>\n    </STOCKITEM>\n  </TALLYMESSAGE>`);
    }
  }
  const xml = `<ENVELOPE>\n  <HEADER>\n    <TALLYREQUEST>Import Data</TALLYREQUEST>\n  </HEADER>\n  <BODY>\n    <IMPORTDATA>\n      <REQUESTDATA>\n${parts.join("\n")}\n      </REQUESTDATA>\n    </IMPORTDATA>\n  </BODY>\n</ENVELOPE>\n`;
  return xmlResponse(xml, `tally-masters-${type}.xml`);
}

async function tallyVouchers(req: NextRequest, user: any) {
  if (!REPORT_GATE(user)) return bad(`Your role (${user.role}) cannot read reports`, 403);
  const sp = req.nextUrl.searchParams;
  const fromValue = sp.get("from");
  const toValue = sp.get("to");
  if ((fromValue && !isIsoDateOnly(fromValue)) || (toValue && !isIsoDateOnly(toValue))) return bad("Voucher dates must be valid YYYY-MM-DD dates");
  const from = fromValue ? new Date(fromValue + "T00:00:00") : new Date(Date.now() - 30 * 86400000);
  const to = toValue ? new Date(toValue + "T23:59:59") : new Date();
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return bad("Choose a valid date range; From must not be after To");
  if ((to.getTime() - from.getTime()) / 86400000 > MAX_TALLY_VOUCHER_DAYS) return bad(`Tally voucher exports are limited to ${MAX_TALLY_VOUCHER_DAYS} days; split the date range`, 413);
  const invoices = await P.salesInvoice.findMany({
    where: { date: { gte: from, lte: to }, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE"] } },
    include: { party: true, lines: { include: { item: true } } },
    orderBy: { number: "asc" }, take: MAX_TALLY_ROWS + 1,
  });
  if (invoices.length > MAX_TALLY_ROWS) return bad(`Tally voucher export is limited to ${MAX_TALLY_ROWS} invoices; split the date range`, 413);
  const parts: string[] = [];
  for (const inv of invoices) {
    const invLines = inv.lines.map((l: any) =>
      `        <ALLINVENTORYENTRIES.LIST>\n          <STOCKITEMNAME>${esc(l.item?.name ?? l.description)}</STOCKITEMNAME>\n          <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>\n          <AMOUNT>-${r2(Number(l.amount))}</AMOUNT>\n        </ALLINVENTORYENTRIES.LIST>`).join("\n");
    const ledgers = [
      { name: inv.party.name, amt: Number(inv.total), deemed: "Yes" },
      { name: TALLY_LEDGERS.sales, amt: -r2(Number(inv.subtotal) - Number(inv.discount)), deemed: "No" },
    ];
    if (Number(inv.cgst)) ledgers.push({ name: TALLY_LEDGERS.cgst, amt: -Number(inv.cgst), deemed: "No" });
    if (Number(inv.sgst)) ledgers.push({ name: TALLY_LEDGERS.sgst, amt: -Number(inv.sgst), deemed: "No" });
    if (Number(inv.igst)) ledgers.push({ name: TALLY_LEDGERS.igst, amt: -Number(inv.igst), deemed: "No" });
    if (Math.abs(Number(inv.roundOff)) >= 0.01) ledgers.push({ name: TALLY_LEDGERS.round, amt: -Number(inv.roundOff), deemed: "No" });
    const ledgerXml = ledgers.map((L) =>
      `        <LEDGERENTRIES.LIST>\n          <LEDGERNAME>${esc(L.name)}</LEDGERNAME>\n          <ISDEEMEDPOSITIVE>${L.deemed}</ISDEEMEDPOSITIVE>\n          <AMOUNT>${r2(L.amt)}</AMOUNT>\n        </LEDGERENTRIES.LIST>`).join("\n");
    parts.push(
      `  <TALLYMESSAGE>\n    <VOUCHER VCHTYPE="Sales Invoice" ACTION="Create" OBJVIEW="Accounting Voucher View">\n      <DATE>${tally8(new Date(inv.date))}</DATE>\n      <EFFECTIVEDATE>${tally8(new Date(inv.date))}</EFFECTIVEDATE>\n      <VOUCHERTYPENAME>Sales Invoice</VOUCHERTYPENAME>\n      <VOUCHERNUMBER>${esc(inv.number)}</VOUCHERNUMBER>\n      <REFERENCE>${esc(inv.number)}</REFERENCE>\n      <PARTYLEDGERNAME>${esc(inv.party.name)}</PARTYLEDGERNAME>\n      <NARRATION>Exported from Lastrivon ERP</NARRATION>\n${invLines}\n${ledgerXml}\n    </VOUCHER>\n  </TALLYMESSAGE>`);
  }
  const xml = `<ENVELOPE>\n  <HEADER>\n    <TALLYREQUEST>Import Data</TALLYREQUEST>\n  </HEADER>\n  <BODY>\n    <IMPORTDATA>\n      <REQUESTDATA>\n${parts.join("\n")}\n      </REQUESTDATA>\n    </IMPORTDATA>\n  </BODY>\n</ENVELOPE>\n`;
  return xmlResponse(xml, `tally-vouchers-${ymd(from)}-${ymd(to)}.xml`);
}

function isPrivateTallyHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (isIP(h) === 6) return h === "::1" || h.startsWith("fc") || h.startsWith("fd");
  return false;
}

/** Direct Tally import is intentionally server-configured, never a user-supplied URL.
 * Configure TALLY_ENDPOINT to a trusted private-LAN Tally HTTP listener (usually :9000).
 */
async function pushToTally(req: NextRequest, body: any, user: any): Promise<Response> {
  if (!isManager(user)) return bad("Only Admin or Manager can send data directly to Tally", 403);
  const endpointValue = process.env.TALLY_ENDPOINT;
  if (!endpointValue) return bad("Direct Tally connection is not configured. Set TALLY_ENDPOINT on the ERP server; use the XML downloads meanwhile.", 503);
  let endpoint: URL;
  try { endpoint = new URL(endpointValue); } catch { return bad("TALLY_ENDPOINT is not a valid URL", 500); }
  if (endpoint.protocol !== "http:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !isPrivateTallyHost(endpoint.hostname)) {
    return bad("TALLY_ENDPOINT must be an HTTP URL on localhost or a private LAN IP, without credentials/query/hash", 500);
  }
  if ((endpoint.port || "80") !== "9000") return bad("Tally's HTTP listener must use port 9000", 500);

  const type = String(body.type || "");
  if (!["parties", "items", "vouchers"].includes(type)) return bad("Choose parties, items, or vouchers for the Tally sync");
  const params = new URL(req.url);
  if (type === "parties" || type === "items") {
    params.searchParams.set("type", type);
  } else {
    const from = String(body.from || "");
    const to = String(body.to || "");
    if (!isIsoDateOnly(from) || !isIsoDateOnly(to) || from > to) {
      return bad("Choose a valid voucher date range (From must not be after To)");
    }
    params.searchParams.set("from", from);
    params.searchParams.set("to", to);
  }
  const xmlResponseValue = type === "vouchers" ? await tallyVouchers(new NextRequest(params), user) : await tallyMasters(new NextRequest(params), user);
  if (!xmlResponseValue.ok) return xmlResponseValue;
  const xml = await xmlResponseValue.text();
  try {
    const response = await fetch(endpoint.toString(), {
      method: "POST", headers: { "content-type": "text/xml; charset=utf-8", accept: "text/xml" },
      body: xml, redirect: "manual", signal: AbortSignal.timeout(15000),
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
      return ok({ ok: false, type, response: tallyResponse, message: "Tally accepted the connection but reported import errors; review the response before retrying." }, 422);
    }
    await audit(user.email, "TALLY_SYNC", type, undefined);
    return ok({ ok: true, type, response: tallyResponse, message: `Sent ${type} XML to Tally. Confirm the imported count in Tally before sending again.` });
  } catch (error: any) {
    await audit(user.email, "TALLY_SYNC_FAILED", type).catch(() => {});
    return bad(`Could not reach Tally at the configured private endpoint: ${error?.name === "TimeoutError" ? "connection timed out" : error?.message || "connection failed"}. Ensure Tally is open and its HTTP server is enabled on port 9000.`, 502);
  }
}

/* ─────────────── POST (create + actions) ─────────────── */

export async function POST(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const [a, b, c, d] = path;
  // multipart upload: POST /attachments/:refType/:refId (files + category)
  if (a === "attachments" && b && b !== "file" && c && !d) {
    return guard((user) => uploadAttachments(req, user, b, num(c)));
  }
  // notifications: mark-all-read / mark-one-read (POST /notifications/read-all or /notifications/:id/read)
  if (a === "notifications" && b === "read-all" && !c) {
    return guard((user) => markNotificationsRead(user, null));
  }
  if (a === "notifications" && b && c === "read") {
    return guard((user) => markNotificationsRead(user, num(b)));
  }
  const body = await req.json().catch(() => ({}));
  return guard(async (user) => {
    if (a === "reports" && b === "tally-sync") return pushToTally(req, body, user);

    if (!b) {
      switch (a) {
        case "parties": {
          const code = body.code || `P-${Date.now().toString().slice(-6)}`;
          const row = await P.party.create({ data: { ...docPayload(body, ["name", "type", "email", "phone", "gstin", "addressLine", "city", "pincode", "msebNo", "creditLimit", "creditDays"]), code, stateCode: body.stateCode ? num(body.stateCode) : null } });
          await audit(user.email, "CREATE", "Party", row.id);
          return ok({ id: row.id });
        }
        case "items": {
          const code = body.code || `ITEM-${Date.now().toString().slice(-6)}`;
          const data: any = { ...docPayload(body, ["name", "description", "type", "hsnCode", "metal", "shape", "size"]), code };
          if (body.gstRate !== undefined && body.gstRate !== "") data.gstRate = num(body.gstRate);
          if (body.purchaseRate) data.purchaseRate = num(body.purchaseRate);
          if (body.saleRate) data.saleRate = num(body.saleRate);
          if (body.minStock) data.minStock = num(body.minStock);
          if (body.weightKg) data.weightKg = num(body.weightKg);
          if (body.categoryId) data.categoryId = num(body.categoryId);
          if (body.uomId) data.uomId = num(body.uomId);
          const row = await P.item.create({ data });
          // rate trail starts here
          await P.itemRateHistory.create({ data: { itemId: row.id, purchaseRate: row.purchaseRate ?? null, saleRate: row.saleRate ?? null, source: "CREATE", changedById: user.id } });
          // no HSN on master → open an approval task that nags after a week
          if (!row.hsnCode) {
            await P.hsnTask.create({ data: { itemId: row.id, urgency: body.hsnUrgency === "URGENT" ? "URGENT" : "OPTIONAL", requestedById: user.id, dueAt: new Date(Date.now() + 7 * 86400000) } });
          }
          await audit(user.email, "CREATE", "Item", row.id);
          return ok({ id: row.id });
        }
        case "warehouses": {
          const code = body.code || `WH-${Date.now().toString().slice(-5)}`;
          const row = await P.warehouse.create({ data: { code, name: body.name } });
          await audit(user.email, "CREATE", "Warehouse", row.id);
          return ok({ id: row.id });
        }
        case "employees": {
          const code = body.code || `EMP-${Date.now().toString().slice(-5)}`;
          const row = await P.employee.create({ data: { code, name: body.name, email: body.email || null, phone: body.phone || null, department: body.department || null, designation: body.designation || null, joinDate: dateOf(body.joinDate), salary: body.salary ? num(body.salary) : null } });
          await audit(user.email, "CREATE", "Employee", row.id);
          return ok({ id: row.id });
        }
        case "leaves": {
          const row = await P.leaveRequest.create({ data: { employeeId: num(body.employeeId), fromDate: dateOf(body.fromDate), toDate: dateOf(body.toDate), reason: body.reason || "" } });
          const emp = await P.employee.findUnique({ where: { id: row.employeeId }, select: { name: true } });
          await notifyRoles(["ADMIN", "MANAGER"], { type: "APPROVAL", title: `Leave request from ${emp?.name ?? "employee"} needs review`, link: "/leaves" });
          return ok({ id: row.id });
        }
        case "leads": {
          const row = await P.lead.create({ data: { ...docPayload(body, ["name", "company", "email", "phone", "source", "status", "notes"]), value: body.value ? num(body.value) : null } });
          await audit(user.email, "CREATE", "Lead", row.id);
          return ok({ id: row.id });
        }
        case "departments": {
          if (!isManager(user)) return bad("Only Admin/Manager can create departments", 403);
          const code = body.code || `DEP-${Date.now().toString().slice(-5)}`;
          const row = await P.department.create({ data: { code, name: body.name, description: body.description || null, headUserId: body.headUserId ? num(body.headUserId) : null } });
          await audit(user.email, "CREATE", "Department", row.id);
          return ok({ id: row.id });
        }
        case "assignments": {
          return createAssignment(body, user);
        }
        case "expenses": {
          return createExpense(body, user);
        }
        case "machines": {
          const code = body.code || `MC-${Date.now().toString().slice(-5)}`;
          const row = await P.machine.create({ data: { code, name: body.name, departmentId: body.departmentId ? num(body.departmentId) : null, status: "ACTIVE", notes: body.notes || null } });
          await audit(user.email, "CREATE", "Machine", row.id);
          return ok({ id: row.id });
        }
        case "processes": {
          const code = body.code || `PRC-${Date.now().toString().slice(-5)}`;
          const row = await P.process.create({ data: { code, name: body.name, description: body.description || null } });
          await audit(user.email, "CREATE", "Process", row.id);
          return ok({ id: row.id });
        }
        case "customer-material": {
          return createCustomerMaterial(body, user);
        }
        case "issue-slips": {
          return createIssueSlip(body, user);
        }
        case "credit-notes": {
          return createCreditDebitNote(body, user);
        }
        case "notifications": {
          // POST /notifications with an empty body is not a create — reject
          return bad("Use POST /notifications/read-all or /notifications/:id/read", 400);
        }
        case "users": {
          if (!isManager(user)) return bad("Only Admin/Manager can create users", 403);
          const bcrypt = (await import("bcryptjs")).default;
          const row = await P.user.create({ data: { email: String(body.email).toLowerCase(), name: body.name, role: body.role || "STAFF", passwordHash: await bcrypt.hash(body.password || "changeme123", 10), departmentId: body.departmentId ? num(body.departmentId) : null, canApproveHsn: body.canApproveHsn === true || body.canApproveHsn === "true" } });
          await audit(user.email, "CREATE", "User", row.id);
          return ok({ id: row.id });
        }
        default:
          return createDoc(a, body, user);
      }
    }

    const id = num(b);
    switch (`${a}/${c}`) {
      case "quotations/convert": {
        const q = await P.quotation.findUnique({ where: { id }, include: { lines: true } });
        if (!q || q.status === "CONVERTED") return bad("Quotation not convertible", 409);
        const lines = q.lines.map((l: any) => ({ itemId: l.itemId, description: l.description, qty: Number(l.qty), rate: Number(l.rate), gstRate: 18, amount: Number(l.amount) }));
        const t = await computeTotals(q.partyId, lines.map((l: any) => ({ amount: l.amount, gstRate: l.gstRate })));
        const number = await nextNumber("SO");
        const so = await P.salesOrder.create({ data: { number, date: new Date(), partyId: q.partyId, quotationId: q.id, status: "CONFIRMED", subtotal: t.subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total, lines: { create: lines } } });
        await P.quotation.update({ where: { id }, data: { status: "CONVERTED" } });
        await audit(user.email, "CONVERT", "Quotation→SalesOrder", so.id);
        return ok({ id: so.id });
      }
      case "sales-orders/confirm": {
        await P.salesOrder.update({ where: { id }, data: { status: "CONFIRMED" } });
        await audit(user.email, "CONFIRM", "SalesOrder", id);
        return ok({ id });
      }
      case "sales-orders/process": {
        await P.salesOrder.update({ where: { id }, data: { status: "PROCESSING" } });
        return ok({ id });
      }
      case "invoices/issue": {
        const inv = await P.salesInvoice.findUnique({ where: { id } });
        if (inv.status !== "DRAFT") return bad("Only draft invoices can be issued", 409);
        await P.salesInvoice.update({ where: { id }, data: { status: "ISSUED" } });
        await autoJournalInvoice({ number: inv.number, date: dateOf(inv.date), subtotal: Number(inv.subtotal), cgst: Number(inv.cgst), sgst: Number(inv.sgst), igst: Number(inv.igst), total: Number(inv.total) });
        await audit(user.email, "ISSUE", "SalesInvoice", id);
        return ok({ id });
      }
      case "invoices/payments": {
        const inv = await P.salesInvoice.findUnique({ where: { id } });
        if (!inv || inv.status === "DRAFT" || inv.status === "CANCELLED") return bad("Invoice not payable", 409);
        const amount = num(body.amount);
        const number = await nextNumber("PAY");
        const pay = await P.payment.create({ data: { number, date: dateOf(body.date), direction: "RECEIPT", partyId: inv.partyId, invoiceId: inv.id, amount, mode: body.mode || "BANK", reference: body.reference || null, notes: body.notes || null } });
        await P.invoicePayment.create({ data: { invoiceId: inv.id, date: dateOf(body.date), amount, mode: body.mode || "BANK", reference: body.reference || null } });
        await autoJournalPayment({ number, date: dateOf(body.date), direction: "RECEIPT", amount });
        await recalcInvoiceStatus(inv.id);
        await audit(user.email, "PAYMENT", "SalesInvoice", inv.id);
        return ok({ id: pay.id });
      }
      case "dispatch/dispatch": {
        const dc = await P.dispatchChallan.findUnique({ where: { id }, include: { lines: true } });
        if (dc.status !== "DRAFT") return bad("Already dispatched", 409);
        // UTech guard: a challan linked to a sales order may never ship more
        // than the order line carries
        if (dc.salesOrderId) {
          const so = await P.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: true } });
          const byItem = new Map<number, number>();
          for (const l of so.lines) byItem.set(l.itemId, Number(l.qty) - Number(l.qtyDispatched));
          for (const l of dc.lines) {
            const remaining = byItem.get(l.itemId) ?? 0;
            if (Number(l.qty) > remaining + 0.001) {
              return bad(`Dispatch exceeds sales order ${so.number} for item ${l.itemId}: remaining ${remaining}, shipping ${Number(l.qty)}`);
            }
          }
        }
        const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
        for (const l of dc.lines) {
          await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: dateOf(dc.date), refType: "DISPATCH", refId: dc.id, refNo: dc.number, qtyOut: Number(l.qty) });
        }
        const claim = await P.dispatchChallan.updateMany({ where: { id, status: "DRAFT" }, data: { status: "DISPATCHED" } });
        if (claim.count !== 1) return bad("Dispatch changed before this action completed; refresh and try again", 409);
        if (dc.salesOrderId) {
          for (const l of dc.lines) {
            await P.salesOrderLine.updateMany({ where: { salesOrderId: dc.salesOrderId, itemId: l.itemId }, data: { qtyDispatched: { increment: Number(l.qty) } } });
          }
          // Mapsoft/UTech parity: whatever the order line still lacks after this
          // shipment becomes a tracked back order row.
          await createBackOrdersFor(dc);
        }
        await audit(user.email, "DISPATCH", "DispatchChallan", id);
        return ok({ id });
      }
      case "dispatch/deliver": {
        const dc = await P.dispatchChallan.findUnique({ where: { id } });
        if (dc.status !== "DISPATCHED") return bad(`Cannot mark a ${dc.status} challan as delivered`, 409);
        await P.dispatchChallan.update({ where: { id }, data: { status: "DELIVERED", deliveredAt: new Date() } });
        await audit(user.email, "DELIVER", "DispatchChallan", id);
        return ok({ id });
      }
      case "dispatch/cancel": {
        const dc = await P.dispatchChallan.findUnique({ where: { id }, include: { lines: true } });
        if (!["DRAFT", "DISPATCHED"].includes(dc.status)) return bad(`Cannot cancel a ${dc.status} challan`, 409);
        // UTech rule: cancelling gives the goods back — a dispatched challan's
        // quantities must return to stock and leave the sales order whole.
        if (dc.status === "DISPATCHED") {
          const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
          for (const l of dc.lines) {
            const qty = Number(l.qty);
            if (qty <= 0) continue;
            await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: new Date(), refType: "DISPATCH_CANCEL", refId: dc.id, refNo: dc.number, qtyIn: qty, notes: `Dispatch ${dc.number} cancelled` });
          }
          if (dc.salesOrderId) {
            for (const l of dc.lines) {
              await P.salesOrderLine.updateMany({ where: { salesOrderId: dc.salesOrderId, itemId: l.itemId }, data: { qtyDispatched: { decrement: Math.min(Number(l.qty), Number(l.qty)) } } });
            }
          }
        }
        await P.dispatchChallan.update({ where: { id }, data: { status: "CANCELLED" } });
        await audit(user.email, "CANCEL", "DispatchChallan", id);
        return ok({ id });
      }
      case "sales-returns/process": {
        const sr = await P.salesReturn.findUnique({ where: { id }, include: { lines: true } });
        if (sr.status === "PROCESSED") return bad("Already processed", 409);
        const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
        for (const l of sr.lines) {
          await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: dateOf(sr.date), refType: "SALES_RETURN", refId: sr.id, refNo: sr.number, qtyIn: Number(l.qty) });
        }
        await P.salesReturn.update({ where: { id }, data: { status: "PROCESSED" } });
        await audit(user.email, "PROCESS", "SalesReturn", id);
        return ok({ id });
      }
      case "purchase-orders/submit": {
        await P.purchaseOrder.update({ where: { id }, data: { status: "PENDING_APPROVAL" } });
        await audit(user.email, "SUBMIT", "PurchaseOrder", id);
        const po = await P.purchaseOrder.findUnique({ where: { id }, select: { number: true } });
        await notifyRoles(["ADMIN", "MANAGER"], { type: "APPROVAL", title: `Purchase order ${po?.number ?? id} awaits approval`, link: `/purchase-orders/${id}` });
        return ok({ id });
      }
      case "purchase-orders/approve": {
        if (!isManager(user)) return bad("Only Admin/Manager can approve", 403);
        await P.purchaseOrder.update({ where: { id }, data: { status: "APPROVED", approvedById: user.id, approvedAt: new Date() } });
        await audit(user.email, "APPROVE", "PurchaseOrder", id);
        return ok({ id });
      }
      case "purchase-orders/reject": {
        if (!isManager(user)) return bad("Only Admin/Manager can reject", 403);
        await P.purchaseOrder.update({ where: { id }, data: { status: "REJECTED" } });
        await audit(user.email, "REJECT", "PurchaseOrder", id);
        return ok({ id });
      }
      case "grn/accept": {
        const g = await P.gRN.findUnique({ where: { id }, include: { lines: true, po: true } });
        if (g.status !== "PENDING") return bad("Only pending GRNs can be accepted", 409);
        const wh = await P.warehouse.findFirst({ where: { code: "WH-RM" } });
        let subtotal = 0, tax = 0;
        for (const l of g.lines) {
          const qty = Number(l.qtyAccepted) > 0 ? Number(l.qtyAccepted) : Number(l.qty);
          const rate = Number(l.rate ?? 0);
          const amount = qty * rate;
          subtotal += amount;
          tax += amount * 0.18;
          await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: dateOf(g.date), refType: "GRN", refId: g.id, refNo: g.number, qtyIn: qty });
          await P.grnLine.update({ where: { id: l.id }, data: { qtyAccepted: qty } });
          // a GRN carrying a real rate teaches the item master its purchase
          // rate and leaves a rate-history trail
          if (rate > 0) {
            const it = await P.item.findUnique({ where: { id: l.itemId } });
            if (it && Number(it.purchaseRate ?? 0) !== rate) {
              await P.item.update({ where: { id: l.itemId }, data: { purchaseRate: rate } });
              await P.itemRateHistory.create({ data: { itemId: l.itemId, purchaseRate: rate, saleRate: it.saleRate ?? null, source: "GRN", refNo: g.number, changedById: user.id } });
            }
          }
          if (g.poId) {
            await P.purchaseOrderLine.updateMany({ where: { poId: g.poId, itemId: l.itemId }, data: { qtyReceived: { increment: qty } } });
          }
        }
        const total = Math.round((subtotal + tax) * 100) / 100;
        await autoJournalGrn({ number: g.number, date: dateOf(g.date), subtotal: Math.round(subtotal * 100) / 100, tax: Math.round(tax * 100) / 100, total });
        await P.gRN.update({ where: { id }, data: { status: "ACCEPTED" } });
        if (g.poId) {
          const po = await P.purchaseOrder.findUnique({ where: { id: g.poId }, include: { lines: true } });
          const allDone = po.lines.every((l: any) => Number(l.qtyReceived) >= Number(l.qty) - 0.001);
          const anyRec = po.lines.some((l: any) => Number(l.qtyReceived) > 0);
          await P.purchaseOrder.update({ where: { id: g.poId }, data: { status: allDone ? "RECEIVED" : anyRec ? "PARTIALLY_RECEIVED" : po.status } });
        }
        await audit(user.email, "ACCEPT", "GRN", id);
        return ok({ id });
      }
      case "grn/reject": {
        await P.gRN.update({ where: { id }, data: { status: "REJECTED" } });
        await audit(user.email, "REJECT", "GRN", id);
        return ok({ id });
      }
      case "purchase-returns/process": {
        const pr = await P.purchaseReturn.findUnique({ where: { id }, include: { lines: true } });
        if (pr.status === "PROCESSED") return bad("Already processed", 409);
        const wh = await P.warehouse.findFirst({ where: { code: "WH-RM" } });
        for (const l of pr.lines) {
          await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: dateOf(pr.date), refType: "GRN_RETURN", refId: pr.id, refNo: pr.number, qtyOut: Number(l.qty) });
        }
        await P.purchaseReturn.update({ where: { id }, data: { status: "PROCESSED" } });
        await audit(user.email, "PROCESS", "PurchaseReturn", id);
        return ok({ id });
      }
      case "journals/post": {
        const je = await P.journalEntry.findUnique({ where: { id }, include: { lines: true } });
        if (je.status !== "DRAFT") return bad("Already posted", 409);
        // guard drafts created before the leaf-account rule existed
        const postableIds = [...new Set(je.lines.map((l: any) => l.accountId))];
        if (postableIds.length) {
          const accs = await P.account.findMany({ where: { id: { in: postableIds } }, select: { code: true, name: true, isGroup: true, isActive: true } });
          const bad1 = accs.find((a: any) => a.isGroup || !a.isActive);
          if (bad1) return bad(`Account ${bad1.code} ${bad1.name} is a group/heading or inactive account — post to a leaf account instead`, 422);
          if (accs.length !== postableIds.length) return bad("One of the accounts does not exist", 422);
        }
        const td = je.lines.reduce((s: number, l: any) => s + Number(l.debit), 0);
        const tc = je.lines.reduce((s: number, l: any) => s + Number(l.credit), 0);
        if (Math.abs(td - tc) > 0.01) return bad(`Journal is not balanced: Dr ${td.toFixed(2)} vs Cr ${tc.toFixed(2)}`);
        await P.journalEntry.update({ where: { id }, data: { status: "POSTED", totalDebit: td, totalCredit: tc } });
        await audit(user.email, "POST", "JournalEntry", id);
        return ok({ id });
      }
      case "stock-entries/post": {
        const se = await P.stockEntry.findUnique({ where: { id }, include: { lines: true } });
        if (se.status !== "DRAFT") return bad("Already posted", 409);
        for (const l of se.lines) {
          const qty = Number(l.qty);
          await postMovement({
            itemId: l.itemId, warehouseId: se.warehouseId, date: dateOf(se.date),
            refType: se.type, refId: se.id, refNo: se.number,
            qtyIn: qty > 0 ? qty : 0, qtyOut: qty < 0 ? -qty : 0,
          });
        }
        await P.stockEntry.update({ where: { id }, data: { status: "POSTED" } });
        await audit(user.email, "POST", "StockEntry", id);
        return ok({ id });
      }
      case "production/complete": {
        const pb = await P.productionBatch.findUnique({ where: { id }, include: { materials: true } });
        if (pb.status === "COMPLETED") return bad("Already completed", 409);
        const fg = await P.warehouse.findFirst({ where: { code: "WH-FG" } });
        const rm = await P.warehouse.findFirst({ where: { code: "WH-RM" } });
        const qtyProduced = num(body.qtyProduced) || Number(pb.qtyPlanned);
        await postMovement({ itemId: pb.itemId, warehouseId: fg.id, date: dateOf(pb.date), refType: "PRODUCTION_IN", refId: pb.id, refNo: pb.number, qtyIn: qtyProduced });
        for (const m of pb.materials) {
          const consumed = num(body.consumed?.[m.id]) || Number(m.qtyPlanned);
          await postMovement({ itemId: m.itemId, warehouseId: rm.id, date: dateOf(pb.date), refType: "PRODUCTION_CONSUME", refId: pb.id, refNo: pb.number, qtyOut: consumed });
          await P.productionMaterial.update({ where: { id: m.id }, data: { qtyConsumed: consumed } });
        }
        await P.productionBatch.update({ where: { id }, data: { status: "COMPLETED", qtyProduced, qtyRejected: num(body.qtyRejected) || 0 } });
        if (pb.jobcardId) {
          await P.jobcard.update({ where: { id: pb.jobcardId }, data: { qtyProduced: { increment: qtyProduced } } });
        }
        await audit(user.email, "COMPLETE", "ProductionBatch", id);
        return ok({ id });
      }
      case "quality/result": {
        const qc = await P.qualityCheck.findUnique({ where: { id }, include: { lines: true } });
        const result = body.result || "PASS";
        if (qc.lines.length) {
          await P.qualityCheckLine.updateMany({ where: { qcId: id }, data: { result: body.lineResult ?? result } });
        }
        await P.qualityCheck.update({ where: { id }, data: { result } });
        await audit(user.email, "RESULT", "QualityCheck", id);
        return ok({ id });
      }
      case "jobwork/receive": {
        const jw = await P.jobworkChallan.findUnique({ where: { id }, include: { party: true, lines: { include: { item: true } } } });
        if (jw.status === "RECEIVED" || jw.status === "CANCELLED") return bad("Challan already closed", 409);
        const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
        let noteNo: string | null = null;
        for (const l of jw.lines) {
          const good = num(body.received?.[l.id]);       // finished/acceptable qty back
          const used = num(body.used?.[l.id]);            // consumed at the vendor
          const rejected = num(body.rejected?.[l.id]);    // rejected pieces at the vendor
          const returned = num(body.returned?.[l.id]);    // rejected/unused scrap received back
          const rejectLocation = String(body.rejectLocation?.[l.id] ?? "").trim();
          if (good < 0 || used < 0 || rejected < 0 || returned < 0) return bad(`Line ${l.item.code}: quantities cannot be negative`, 422);
          if (Number(l.qtyReceived) + good + Number(l.qtyReturned) + returned > Number(l.qtySent) + 0.001)
            return bad(`Line ${l.item.code}: received + returned (${Number(l.qtyReceived) + good + Number(l.qtyReturned) + returned}) exceeds sent (${l.qtySent})`, 422);
          if (Number(l.qtyUsed) + used > Number(l.qtySent) + 0.001)
            return bad(`Line ${l.item.code}: used (${Number(l.qtyUsed) + used}) exceeds sent (${l.qtySent})`, 422);
          if (good > 0) {
            await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: new Date(), refType: "JOBWORK_IN", refId: jw.id, refNo: jw.number, qtyIn: good });
            await P.jobworkLine.update({ where: { id: l.id }, data: { qtyReceived: { increment: good } } });
          }
          if (returned > 0) {
            await postMovement({ itemId: l.itemId, warehouseId: wh.id, date: new Date(), refType: "JOBWORK_IN", refId: jw.id, refNo: jw.number, qtyIn: returned, notes: `Rejected/unused return from vendor (${rejectLocation || "unmarked location"})` });
            await P.jobworkLine.update({ where: { id: l.id }, data: { qtyReturned: { increment: returned } } });
          }
          if (used > 0 || rejected > 0 || rejectLocation) {
            await P.jobworkLine.update({ where: { id: l.id }, data: { qtyUsed: { increment: used }, qtyRejected: { increment: rejected }, rejectLocation: rejectLocation || l.rejectLocation } });
          }
        }
        // rejections on chargeable lines → credit note against the vendor's
        // processing charges (qty × rate), auto-posted to the GL
        if (body.autoNote !== "no") {
          const rejectedLines = jw.lines.filter((l: any) => num(body.rejected?.[l.id]) > 0 && Number(l.rate ?? 0) > 0);
          if (rejectedLines.length) {
            const amount = Math.round(rejectedLines.reduce((s: number, l: any) => s + num(body.rejected?.[l.id]) * Number(l.rate), 0) * 100) / 100;
            const qty = Math.round(rejectedLines.reduce((s: number, l: any) => s + num(body.rejected?.[l.id]), 0) * 1000) / 1000;
            noteNo = await createNoteRecord({ kind: "CREDIT", partyId: jw.partyId, refType: "JOBWORK", refId: jw.id, refNo: jw.number, qty, amount, reason: `Rejected pieces on jobwork ${jw.number}` });
          }
        }
        const fresh = await P.jobworkChallan.findUnique({ where: { id }, include: { lines: true } });
        // settled when everything not consumed at the vendor has come back
        const fully = fresh.lines.every((l: any) => Number(l.qtyReceived) + Number(l.qtyReturned) >= Number(l.qtySent) - Number(l.qtyUsed) - 0.001);
        await P.jobworkChallan.update({ where: { id }, data: { status: fully ? "RECEIVED" : "PARTIAL_RECEIVED", returnNotifiedAt: fully ? null : new Date() } });
        await audit(user.email, "RECEIVE", "JobworkChallan", id);
        return ok({ id, note: noteNo });
      }
      case "hsn-approvals/submit": {
        const t = await P.hsnTask.findUnique({ where: { id }, include: { item: true } });
        if (!t) return bad("HSN task not found", 404);
        const hsn = String(body.hsn || "").trim();
        if (!/^\d{4,8}$/.test(hsn)) return bad("Pick or type a valid HSN code (4–8 digits)", 422);
        await P.hsnTask.update({ where: { id }, data: { hsn, status: "SUBMITTED", submittedAt: new Date(), requestedById: user.id } });
        await notifyUsers(await hsnApproverIds(), {
          type: "APPROVAL",
          title: `HSN proposed for ${t.item.code} — approval needed`,
          body: `${user.name} proposed HSN ${hsn} for ${t.item.name}. Only an approver can write it onto the item.`,
          link: "/hsn-approvals",
        });
        await audit(user.email, "SUBMIT", "HsnTask", id);
        return ok({ id });
      }
      case "hsn-approvals/approve": {
        if (!(await hsnApproverGate(user.id)))
          return bad("Only the Admin or a user granted HSN approval access can approve HSN codes", 403);
        const t = await P.hsnTask.findUnique({ where: { id }, include: { item: true } });
        if (!t || t.status === "APPROVED" || t.status === "CLOSED") return bad("Task already closed", 409);
        if (!t.hsn) return bad("Submit an HSN code first (dropdown on the HSN Approvals screen)", 422);
        await P.item.update({ where: { id: t.itemId }, data: { hsnCode: t.hsn } });
        await P.hsnTask.update({ where: { id }, data: { status: "APPROVED", approvedAt: new Date(), approvedById: user.id } });
        await audit(user.email, "APPROVE", "HsnTask", id);
        return ok({ id });
      }
      case "hsn-approvals/urgency": {
        const t = await P.hsnTask.findUnique({ where: { id } });
        if (!t) return bad("HSN task not found", 404);
        const urgency = body.urgency === "URGENT" ? "URGENT" : "OPTIONAL";
        await P.hsnTask.update({ where: { id }, data: { urgency } });
        return ok({ id });
      }
      case "hsn-approvals/close": {
        if (!(await hsnApproverGate(user.id)))
          return bad("Only the Admin or a user granted HSN approval access can close HSN tasks", 403);
        await P.hsnTask.update({ where: { id }, data: { status: "CLOSED" } });
        await audit(user.email, "CLOSE", "HsnTask", id);
        return ok({ id });
      }
      case "issue-slips/consume": {
        const slip = await P.issueSlip.findUnique({ where: { id }, include: { lines: true } });
        if (!slip) return bad("Issue slip not found", 404);
        if (slip.status !== "ISSUED") return bad("Only an issued slip can be consumed", 409);
        const bayWh = await P.warehouse.findFirst({ where: { code: "WH-BAY" } });
        if (bayWh) {
          for (const l of slip.lines) {
            const q = num(body.qty?.[l.id]) || Number(l.qty);
            if (q > 0) await postMovement({ itemId: l.itemId, warehouseId: bayWh.id, date: new Date(), refType: "BAY_CONSUME", refId: slip.id, refNo: slip.number, qtyOut: q, notes: `Consumed at ${slip.bay}` });
          }
        }
        await P.issueSlip.update({ where: { id }, data: { status: "CONSUMED" } });
        await audit(user.email, "CONSUME", "IssueSlip", id);
        return ok({ id });
      }
      case "leaves/approve": {
        if (!isManager(user)) return bad("Only Admin/Manager can approve leaves", 403);
        await P.leaveRequest.update({ where: { id }, data: { status: "APPROVED" } });
        await audit(user.email, "APPROVE", "LeaveRequest", id);
        return ok({ id });
      }
      case "leaves/reject": {
        if (!isManager(user)) return bad("Only Admin/Manager can reject leaves", 403);
        await P.leaveRequest.update({ where: { id }, data: { status: "REJECTED" } });
        return ok({ id });
      }
      case "leads/status": {
        await P.lead.update({ where: { id }, data: { status: body.status || "CONTACTED" } });
        await audit(user.email, "STATUS", "Lead", id);
        return ok({ id });
      }
      case "assignments/start": {
        return assignmentTransition(user, id, "start", ["ASSIGNED", "REOPENED"], "IN_PROGRESS", "startedAt", false, body);
      }
      case "assignments/complete": {
        return assignmentTransition(user, id, "complete", ["IN_PROGRESS"], "COMPLETED", "completedAt", false, body);
      }
      case "assignments/reopen": {
        return assignmentReopen(user, id);
      }
      case "assignments/cancel": {
        return assignmentTransition(user, id, "cancel", ["ASSIGNED"], "CANCELLED", null, true, body);
      }
      case "jobcards/assign": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        if (!["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role)) {
          return bad("Only Admin, Manager or Project Engineer can assign jobcards", 403);
        }
        if (user.role === "PROJECT_ENGINEER" && jc.projectEngineerId !== user.id) return bad("You can only change assignments on projects you own", 403);
        const data: any = {};
        if (body.assignedOperatorId !== undefined) {
          const operatorId = body.assignedOperatorId ? num(body.assignedOperatorId) : null;
          if (operatorId) {
            const operator = await P.user.findUnique({ where: { id: operatorId }, select: { isActive: true, role: true } });
            if (!operator?.isActive || !["OPERATOR", "STAFF"].includes(operator.role)) return bad("Choose an active Operator or Staff member", 422);
          }
          data.assignedOperatorId = operatorId;
        }
        if (body.projectEngineerId !== undefined) {
          const engineerId = body.projectEngineerId ? num(body.projectEngineerId) : null;
          if (engineerId) {
            const engineer = await P.user.findUnique({ where: { id: engineerId }, select: { isActive: true, role: true } });
            if (!engineer?.isActive || engineer.role !== "PROJECT_ENGINEER") return bad("Choose an active Project Engineer", 422);
          }
          data.projectEngineerId = engineerId;
        }
        if (!Object.keys(data).length) return bad("Nothing to assign");
        await P.jobcard.update({ where: { id }, data });
        await audit(user.email, "ASSIGN", "Jobcard", id);
        return ok({ id });
      }
      case "jobcards/progress": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        const denied = await jobcardAccessError(user, jc);
        if (denied) return denied;
        const data: any = {};
        if (body.workStatus && ["NOT_STARTED", "IN_PROGRESS", "TESTING", "COMPLETED"].includes(body.workStatus)) data.workStatus = body.workStatus;
        if (body.checklist !== undefined) {
          if (!validateChecklistPayload(body.checklist)) return bad("Invalid checklist payload");
          data.checklist = JSON.stringify(body.checklist);
        }
        if (!Object.keys(data).length) return bad("Nothing to update");
        await P.jobcard.update({ where: { id }, data });
        await audit(user.email, "PROGRESS", "Jobcard", id);
        return ok({ id });
      }
      case "jobcards/complete": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        const denied = await jobcardAccessError(user, jc);
        if (denied) return denied;
        if (["CANCELLED", "COMPLETED"].includes(jc.status)) return bad(`Jobcard is already ${jc.status}`, 409);
        if (!(Number(jc.qtyProduced) > 0)) {
          return bad("No production recorded yet — complete at least one production batch for this project before closing it");
        }
        const open = await P.assignment.findMany({
          where: { attachment: { refType: "JOBCARD", refId: id }, status: { notIn: ["COMPLETED", "CANCELLED"] } },
          include: { department: { select: { name: true } } },
        });
        if (open.length) {
          const byDept: Record<string, number> = {};
          for (const o of open) {
            const name = o.department?.name || "Unassigned department";
            byDept[name] = (byDept[name] || 0) + 1;
          }
          const detail = Object.entries(byDept).map(([n, c]) => `${n} (${c})`).join(", ");
          return bad(`${open.length} assignment(s) are still open — ${detail}. Every department must finish its pages before the project can be completed.`);
        }
        await P.jobcard.update({ where: { id }, data: { status: "COMPLETED", workStatus: "COMPLETED" } });
        await audit(user.email, "COMPLETE", "Jobcard", id);
        return ok({ id });
      }
      case "jobcards/notes": {
        const jc = await P.jobcard.findUnique({ where: { id } });
        if (!jc) return bad("Jobcard not found", 404);
        const denied = await jobcardAccessError(user, jc);
        if (denied) return denied;
        const text = String(body.body || "").trim();
        if (!text) return bad("Note body is required");
        const note = await P.jobcardNote.create({
          data: { jobcardId: id, kind: body.kind === "WORK_UPDATE" ? "WORK_UPDATE" : "COMMENT", body: text, authorId: user.id },
        });
        await audit(user.email, "NOTE", "Jobcard", id);
        return ok({ id: note.id }, 201);
      }
      case "jobcards/status": {
        await P.jobcard.update({ where: { id }, data: { status: body.status || "IN_PROGRESS" } });
        await audit(user.email, "STATUS", "Jobcard", id);
        return ok({ id });
      }
      case "operations/status": {
        const opId = num(d);
        const st = body.status;
        const data: any = { status: st };
        if (st === "IN_PROGRESS") data.startedAt = new Date();
        if (st === "COMPLETED") data.completedAt = new Date();
        await P.jobcardOperation.update({ where: { id: opId }, data });
        const jc = await P.jobcard.findUnique({ where: { id }, include: { operations: true } });
        const allDone = jc.operations.every((o: any) => o.status === "COMPLETED" || o.status === "SKIPPED");
        if (allDone && jc.status !== "COMPLETED") {
          await P.jobcard.update({ where: { id }, data: { status: "COMPLETED" } });
        } else if (jc.status === "DRAFT") {
          await P.jobcard.update({ where: { id }, data: { status: "IN_PROGRESS" } });
        }
        await audit(user.email, "STATUS", "JobcardOperation", opId);
        return ok({ id: opId });
      }
      case "vendor-bills/post": {
        const vb = await P.vendorBill.findUnique({ where: { id }, include: { lines: true } });
        if (!vb || vb.status !== "DRAFT") return bad("Only draft vendor bills can be posted", 409);
        const subtotal = Math.round(Number(vb.subtotal) * 100) / 100;
        const gstTotal = Math.round(Number(vb.gstTotal) * 100) / 100;
        const total = Math.round(Number(vb.total) * 100) / 100;
        await autoJournalVendorBill({ number: vb.number, date: dateOf(vb.date), subtotal, gstTotal, total });
        await P.vendorBill.update({ where: { id }, data: { status: "POSTED" } });
        await audit(user.email, "POST", "VendorBill", id);
        return ok({ id });
      }
      case "vendor-bills/pay": {
        const vb = await P.vendorBill.findUnique({ where: { id } });
        if (!vb || !["POSTED", "PARTIALLY_PAID"].includes(vb.status)) return bad("Only posted bills can be paid", 409);
        const amount = num(body.amount);
        if (amount <= 0) return bad("Pay amount must be positive");
        const outstanding = Number(vb.total) - Number(vb.amountPaid);
        if (amount > outstanding + 0.01) return bad(`Pay amount exceeds outstanding ${outstanding.toFixed(2)}`);
        const number = await nextNumber("PAY");
        await P.payment.create({ data: { number, date: dateOf(body.date), direction: "PAYMENT", partyId: vb.partyId, amount, mode: body.mode || "BANK", reference: body.reference || null, notes: `Vendor bill ${vb.number}` } });
        await autoJournalPayment({ number, date: dateOf(body.date), direction: "PAYMENT", amount });
        const paid = Number(vb.amountPaid) + amount;
        await P.vendorBill.update({ where: { id }, data: { amountPaid: paid, status: paid >= Number(vb.total) - 0.01 ? "PAID" : "PARTIALLY_PAID" } });
        await audit(user.email, "PAY", "VendorBill", id);
        return ok({ id });
      }
      case "vendor-bills/cancel": {
        const vb = await P.vendorBill.findUnique({ where: { id } });
        if (!vb || vb.status === "PAID") return bad("Cannot cancel a fully paid bill", 409);
        await P.vendorBill.update({ where: { id }, data: { status: "CANCELLED" } });
        await audit(user.email, "CANCEL", "VendorBill", id);
        return ok({ id });
      }
      case "back-orders/fulfill": {
        const bo = await P.backOrder.findUnique({ where: { id } });
        if (!bo || bo.status !== "OPEN") return bad("Only open back orders can be fulfilled", 409);
        await P.backOrder.update({ where: { id }, data: { status: "FULFILLED", fulfilledAt: new Date() } });
        await audit(user.email, "FULFILL", "BackOrder", id);
        return ok({ id });
      }
      case "back-orders/cancel": {
        await P.backOrder.update({ where: { id }, data: { status: "CANCELLED" } });
        await audit(user.email, "CANCEL", "BackOrder", id);
        return ok({ id });
      }
      case "machines/retire": {
        // UTech rule: deleting a machine is retiring it — history stays intact
        await P.machine.update({ where: { id }, data: { status: "RETIRED" } });
        await audit(user.email, "RETIRE", "Machine", id);
        return ok({ id });
      }
      case "machines/activate": {
        await P.machine.update({ where: { id }, data: { status: "ACTIVE" } });
        await audit(user.email, "ACTIVATE", "Machine", id);
        return ok({ id });
      }
      default:
        return bad(`Unknown action: /${path.join("/")}`, 404);
    }
  });
}

/* ─────────────── document create ─────────────── */

async function createDoc(a: string, body: any, user: any): Promise<Response> {
  const mod = LIST_MODULE[a] ?? a;
  if (!can(user.role, mod, "write")) return bad(`Your role (${user.role}) cannot create ${mod}`, 403);
  const lines = await linesOf(body);
  const partyId = num(body.partyId);
  const date = dateOf(body.date);

  switch (a) {
    case "quotations": {
      const ls = lines.map((l: any) => ({ itemId: l.itemId ? num(l.itemId) : null, description: l.description || "", qty: num(l.qty), rate: num(l.rate), amount: num(l.qty) * num(l.rate) }));
      const t = await computeTotals(partyId, ls.map((l: any) => ({ amount: l.amount, gstRate: 18 })), num(body.discount));
      const number = await nextNumber("QTN");
      const doc = await P.quotation.create({ data: { number, date, validTill: body.validTill ? new Date(body.validTill) : null, partyId, status: "SENT", subtotal: t.subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, discount: num(body.discount), total: t.total, notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "Quotation", doc.id);
      return ok({ id: doc.id });
    }
    case "sales-orders": {
      const ls = lines.map((l: any) => ({ itemId: num(l.itemId), description: l.description || "", qty: num(l.qty), rate: num(l.rate), gstRate: 18, amount: num(l.qty) * num(l.rate) }));
      const t = await computeTotals(partyId, ls.map((l: any) => ({ amount: l.amount, gstRate: 18 })));
      const number = await nextNumber("SO");
      const doc = await P.salesOrder.create({ data: { number, date, partyId, status: "DRAFT", subtotal: t.subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total, notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "SalesOrder", doc.id);
      return ok({ id: doc.id });
    }
    case "invoices": {
      const ls = lines.map((l: any) => ({ itemId: num(l.itemId), description: l.description || "", qty: num(l.qty), rate: num(l.rate), gstRate: 18, amount: num(l.qty) * num(l.rate) }));
      const t = await computeTotals(partyId, ls.map((l: any) => ({ amount: l.amount, gstRate: 18 })));
      const number = await nextNumber("INV");
      const doc = await P.salesInvoice.create({ data: { number, date, dueDate: body.dueDate ? new Date(body.dueDate) : null, partyId, salesOrderId: body.salesOrderId ? num(body.salesOrderId) : null, status: "DRAFT", subtotal: t.subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total, notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "SalesInvoice", doc.id);
      return ok({ id: doc.id });
    }
    case "dispatch": {
      const party = await P.party.findUnique({ where: { id: partyId } });
      if (!party || party.type === "SUPPLIER") return bad("Select a customer for dispatch");
      const ls = lines.filter((l: any) => l.itemId && num(l.qty) > 0).map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty) }));
      const invoiceId = body.invoiceId ? num(body.invoiceId) : null;
      if (invoiceId) {
        // UTech assertInvoiceCoversDispatch: invoice must exist, be this
        // party's, be live, and shipped qty may never exceed invoiced qty.
        const inv = await P.salesInvoice.findUnique({ where: { id: invoiceId }, include: { lines: true } });
        if (!inv) return bad("Invoice not found");
        if (inv.status === "CANCELLED") return bad("Cannot dispatch against a cancelled invoice");
        if (inv.partyId !== partyId) return bad(`Invoice ${inv.number} belongs to another customer`);
        const invoiced = new Map<number, number>();
        for (const l of inv.lines) invoiced.set(l.itemId, (invoiced.get(l.itemId) ?? 0) + Number(l.qty));
        const prior = await P.dispatchChallan.findMany({ where: { invoiceId, status: { not: "CANCELLED" } }, include: { lines: true } });
        const shipped = new Map<number, number>();
        for (const ch of prior) for (const l of ch.lines) shipped.set(l.itemId, (shipped.get(l.itemId) ?? 0) + Number(l.qty));
        for (const l of ls) {
          const invoicedQty = invoiced.get(l.itemId);
          if (invoicedQty === undefined) return bad(`Item ${l.itemId} is not on invoice ${inv.number} — bill it before dispatching`);
          const already = shipped.get(l.itemId) ?? 0;
          if (l.qty > invoicedQty - already) {
            return bad(`Dispatch exceeds invoice ${inv.number} for item ${l.itemId}: invoiced ${invoicedQty}, already dispatched ${already}, requested ${l.qty}`);
          }
        }
      }
      const number = await nextNumber("DC");
      const doc = await P.dispatchChallan.create({ data: { number, date, partyId, salesOrderId: body.salesOrderId ? num(body.salesOrderId) : null, invoiceId, vehicleNo: body.vehicleNo || null, driverName: body.driverName || null, driverPhone: body.driverPhone || null, ewayBillNo: body.ewayBillNo || null, status: "DRAFT", notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "DispatchChallan", doc.id);
      return ok({ id: doc.id });
    }
    case "sales-returns": {
      const invoiceId = num(body.invoiceId);
      const inv = await P.salesInvoice.findUnique({ where: { id: invoiceId } });
      if (!inv) return bad("Invoice is required");
      const ls = lines.map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty), rate: num(l.rate), amount: num(l.qty) * num(l.rate) }));
      const t = await computeTotals(inv.partyId, ls.map((l: any) => ({ amount: l.amount, gstRate: 18 })));
      const number = await nextNumber("SR");
      const doc = await P.salesReturn.create({ data: { number, date, invoiceId, partyId: inv.partyId, status: "DRAFT", subtotal: t.subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total, reason: body.reason || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "SalesReturn", doc.id);
      return ok({ id: doc.id });
    }
    case "purchase-orders": {
      const ls = lines.map((l: any) => ({ itemId: num(l.itemId), description: l.description || "", qty: num(l.qty), rate: num(l.rate), gstRate: 18, amount: num(l.qty) * num(l.rate) }));
      const subtotal = ls.reduce((s: number, l: any) => s + l.amount, 0);
      const gstTotal = Math.round(ls.reduce((s: number, l: any) => s + (l.amount * 18) / 100, 0) * 100) / 100;
      const number = await nextNumber("PO");
      const doc = await P.purchaseOrder.create({ data: { number, date, expectedDate: body.expectedDate ? new Date(body.expectedDate) : null, partyId, status: "DRAFT", subtotal, gstTotal, total: Math.round((subtotal + gstTotal) * 100) / 100, notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "PurchaseOrder", doc.id);
      return ok({ id: doc.id });
    }
    case "grn": {
      const ls = lines.filter((l: any) => l.itemId && num(l.qty) > 0).map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty), rate: l.rate ? num(l.rate) : null }));
      const number = await nextNumber("GRN");
      const doc = await P.gRN.create({ data: { number, date, poId: body.poId ? num(body.poId) : null, partyId, status: "PENDING", vehicleNo: body.vehicleNo || null, notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "GRN", doc.id);
      return ok({ id: doc.id });
    }
    case "purchase-returns": {
      const grnId = num(body.grnId);
      const grn = await P.gRN.findUnique({ where: { id: grnId } });
      if (!grn) return bad("GRN is required");
      const ls = lines.map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty), rate: num(l.rate), amount: num(l.qty) * num(l.rate) }));
      const t = await computeTotals(grn.partyId, ls.map((l: any) => ({ amount: l.amount, gstRate: 18 })));
      const number = await nextNumber("PR");
      const doc = await P.purchaseReturn.create({ data: { number, date, grnId, partyId: grn.partyId, status: "DRAFT", subtotal: t.subtotal, cgst: t.cgst, sgst: t.sgst, igst: t.igst, total: t.total, notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "PurchaseReturn", doc.id);
      return ok({ id: doc.id });
    }
    case "journals": {
      const ls = lines.filter((l: any) => (l.accountId && (num(l.debit) > 0 || num(l.credit) > 0))).map((l: any) => ({ accountId: num(l.accountId), debit: num(l.debit), credit: num(l.credit), notes: l.notes || null }));
      // ERPNext discipline: journal lines may only hit leaf (postable) accounts —
      // a group account is a heading, not a real account, and posting to one
      // corrupts the trial balance (its movement is invisible on reports).
      const acctIds = [...new Set(ls.map((l: any) => l.accountId))];
      if (acctIds.length) {
        const accs = await P.account.findMany({ where: { id: { in: acctIds } }, select: { id: true, code: true, name: true, isGroup: true, isActive: true } });
        for (const a of accs) {
          if (a.isGroup || !a.isActive) return bad(`Account ${a.code} ${a.name} is a group/heading or inactive account — post to a leaf account instead`, 422);
        }
        if (accs.length !== acctIds.length) return bad("One of the accounts does not exist", 422);
      }
      const number = await nextNumber("JE");
      const doc = await P.journalEntry.create({ data: { number, date, narration: body.narration || null, status: "DRAFT", lines: { create: ls } } });
      await audit(user.email, "CREATE", "JournalEntry", doc.id);
      return ok({ id: doc.id });
    }
    case "payments": {
      const direction = body.direction === "PAYMENT" ? "PAYMENT" : "RECEIPT";
      const number = await nextNumber("PAY");
      const invoiceId = body.invoiceId ? num(body.invoiceId) : null;
      let invParty = partyId;
      if (invoiceId) {
        const inv = await P.salesInvoice.findUnique({ where: { id: invoiceId } });
        invParty = inv?.partyId ?? null;
      }
      const allocations = Array.isArray(body.allocations) ? body.allocations.filter((x: any) => x.invoiceId && num(x.amount) > 0) : [];
      const allocTotal = allocations.reduce((s: number, x: any) => s + num(x.amount), 0);
      const amount = num(body.amount) || allocTotal;
      const doc = await P.payment.create({ data: { number, date, direction, partyId: invParty, invoiceId, amount, mode: body.mode || "BANK", reference: body.reference || null, notes: body.notes || null } });
      if (allocations.length) {
        // ERPNext-style: one receipt, many invoices — each allocation gets its
        // own InvoicePayment row and drives its invoice's status independently.
        for (const al of allocations) {
          const inv = await P.salesInvoice.findUnique({ where: { id: num(al.invoiceId) } });
          if (!inv || inv.status === "CANCELLED") return bad(`Invoice ${al.invoiceId} is not payable`);
          if (inv.partyId !== invParty) return bad(`Invoice ${inv.number} belongs to another party`);
          const paidAlready = Number(inv.amountPaid);
          if (num(al.amount) > Number(inv.total) - paidAlready + 0.01) {
            return bad(`Allocation exceeds outstanding on ${inv.number}: outstanding ${Number(inv.total) - paidAlready}, allocated ${num(al.amount)}`);
          }
          await P.paymentAllocation.create({ data: { paymentId: doc.id, invoiceId: inv.id, amount: num(al.amount) } });
          await P.invoicePayment.create({ data: { invoiceId: inv.id, date, amount: num(al.amount), mode: body.mode || "BANK", reference: body.reference || null } });
          await recalcInvoiceStatus(inv.id);
        }
      } else if (invoiceId) {
        await P.invoicePayment.create({ data: { invoiceId, date, amount, mode: body.mode || "BANK", reference: body.reference || null } });
        await recalcInvoiceStatus(invoiceId);
      }
      if (invoiceId || allocations.length) {
        await autoJournalPayment({ number, date, direction, amount });
      }
      await audit(user.email, "CREATE", "Payment", doc.id);
      return ok({ id: doc.id });
    }
    case "stock-entries": {
      const warehouseId = num(body.warehouseId);
      const type = body.type === "OPENING" ? "OPENING" : "ADJUSTMENT";
      const ls = lines.filter((l: any) => l.itemId && num(l.qty) !== 0).map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty), rate: l.rate ? num(l.rate) : null }));
      const number = await nextNumber("SE");
      const doc = await P.stockEntry.create({ data: { number, date, warehouseId, type, status: "DRAFT", notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "StockEntry", doc.id);
      return ok({ id: doc.id });
    }
    case "boms": {
      const finishedItemId = num(body.finishedItemId);
      const ls = lines.filter((l: any) => l.itemId && num(l.qty) > 0).map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty) }));
      const code = body.code || `BOM-${Date.now().toString().slice(-5)}`;
      const doc = await P.bom.create({ data: { code, name: body.name || "BOM", finishedItemId, notes: body.notes || null, items: { create: ls } } });
      await audit(user.email, "CREATE", "Bom", doc.id);
      return ok({ id: doc.id });
    }
    case "jobcards": {
      const ops = (Array.isArray(body.operations) ? body.operations : []).filter((o: any) => (o.processName || "").trim() !== "").map((o: any, i: number) => ({ sequence: i + 1, processName: o.processName, machineName: o.machineName || null, assignedTo: o.assignedTo || null, estimatedHours: o.estimatedHours ? num(o.estimatedHours) : null, status: "NOT_STARTED" }));
      const number = await nextNumber("JC");
      const doc = await P.jobcard.create({ data: { number, date, partyId, itemId: body.itemId ? num(body.itemId) : null, itemDescription: body.itemDescription || "Machining job", qtyOrdered: num(body.qtyOrdered), status: "DRAFT", priority: body.priority || "MEDIUM", remarks: body.remarks || null, projectNumber: body.projectNumber || null, assemblyNumber: body.assemblyNumber || null, drawingNumber: body.drawingNumber || null, startDate: body.startDate ? new Date(body.startDate) : null, endDate: body.endDate ? new Date(body.endDate) : null, assignedOperatorId: body.assignedOperatorId ? num(body.assignedOperatorId) : null, projectEngineerId: body.projectEngineerId ? num(body.projectEngineerId) : null, operations: { create: ops } } });
      await audit(user.email, "CREATE", "Jobcard", doc.id);
      return ok({ id: doc.id });
    }
    case "production": {
      const ls = lines.filter((l: any) => l.itemId && num(l.qty) > 0).map((l: any) => ({ itemId: num(l.itemId), qtyPlanned: num(l.qty), qtyConsumed: 0 }));
      const number = await nextNumber("PB");
      const doc = await P.productionBatch.create({ data: { number, date, jobcardId: body.jobcardId ? num(body.jobcardId) : null, itemId: num(body.itemId), bomId: body.bomId ? num(body.bomId) : null, status: "PLANNED", qtyPlanned: num(body.qtyPlanned), machineName: body.machineName || null, notes: body.notes || null, materials: { create: ls } } });
      await audit(user.email, "CREATE", "ProductionBatch", doc.id);
      return ok({ id: doc.id });
    }
    case "quality": {
      const ls = (Array.isArray(body.lines) ? body.lines : []).filter((l: any) => (l.parameter || "").trim() !== "").map((l: any) => ({ parameter: l.parameter, expected: l.expected || null, actual: l.actual || null, result: l.result || "PASS" }));
      const number = await nextNumber("QC");
      const doc = await P.qualityCheck.create({ data: { number, date, refType: body.refType || "JOBCARD", refNo: body.refNo || "", result: "PENDING", inspector: body.inspector || null, remarks: body.remarks || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "QualityCheck", doc.id);
      return ok({ id: doc.id });
    }
    case "jobwork": {
      const ls = lines.filter((l: any) => l.itemId && num(l.qtySent) > 0).map((l: any) => ({ itemId: num(l.itemId), qtySent: num(l.qtySent), rate: l.rate ? num(l.rate) : null }));
      const number = await nextNumber("JW");
      const wh = await P.warehouse.findFirst({ where: { code: "WH-MAIN" } });
      const doc = await P.jobworkChallan.create({ data: { number, date, partyId, status: "ISSUED", expectedReturnDate: body.expectedReturnDate ? new Date(body.expectedReturnDate) : null, drawingRef: body.drawingRef || null, notes: body.notes || null, lines: { create: ls } } });
      for (const l of ls) {
        await postMovement({ itemId: l.itemId, warehouseId: wh.id, date, refType: "JOBWORK_OUT", refId: doc.id, refNo: number, qtyOut: Number(l.qtySent) });
      }
      await audit(user.email, "CREATE", "JobworkChallan", doc.id);
      return ok({ id: doc.id });
    }
    case "vendor-bills": {
      const party = await P.party.findUnique({ where: { id: partyId } });
      if (!party || party.type === "CUSTOMER") return bad("Select a supplier for the vendor bill");
      const ls = lines.map((l: any) => ({ description: l.description || "", qty: num(l.qty), rate: num(l.rate), amount: num(l.qty) * num(l.rate) }));
      if (!ls.length) return bad("A vendor bill needs at least one line");
      const subtotal = Math.round(ls.reduce((s: number, l: any) => s + l.amount, 0) * 100) / 100;
      const gstTotal = Math.round((subtotal * 18 / 100) * 100) / 100;
      const number = await nextNumber("VB");
      const doc = await P.vendorBill.create({ data: { number, date, dueDate: body.dueDate ? new Date(body.dueDate) : null, partyId, grnId: body.grnId ? num(body.grnId) : null, status: "DRAFT", subtotal, gstTotal, total: Math.round((subtotal + gstTotal) * 100) / 100, notes: body.notes || null, lines: { create: ls } } });
      await audit(user.email, "CREATE", "VendorBill", doc.id);
      return ok({ id: doc.id });
    }
    default:
      return bad(`Cannot create unknown resource: ${a}`, 404);
  }
}

/* ─────────────── PUT (updates) ─────────────── */

export async function PUT(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const body = await req.json().catch(() => ({}));
  return guard(async (user) => {
    const [a, b] = path;
    const id = num(b);
    switch (a) {
      case "company": {
        const cid = id || 1;
        await P.company.update({ where: { id: cid }, data: { ...docPayload(body, ["name", "gstin", "addressLine", "city", "pincode", "email", "phone"]), stateCode: body.stateCode ? num(body.stateCode) : undefined } });
        await audit(user.email, "UPDATE", "Company", cid);
        return ok({ id: cid });
      }
      case "parties": {
        await P.party.update({ where: { id }, data: { ...docPayload(body, ["name", "type", "email", "phone", "gstin", "addressLine", "city", "pincode", "msebNo", "creditLimit", "creditDays", "isActive"]), stateCode: body.stateCode ? num(body.stateCode) : undefined } });
        return ok({ id });
      }
      case "users": {
        if (!isManager(user)) return bad("Only Admin/Manager can edit users", 403);
        const udata: any = docPayload(body, ["name", "role"]);
        if (body.isActive !== undefined) udata.isActive = body.isActive === true || body.isActive === "true";
        if (body.departmentId !== undefined && body.departmentId !== "") udata.departmentId = num(body.departmentId);
        if (body.canApproveHsn !== undefined) udata.canApproveHsn = body.canApproveHsn === true || body.canApproveHsn === "true";
        if (body.password) udata.passwordHash = await (await import("bcryptjs")).default.hash(String(body.password), 10);
        await P.user.update({ where: { id }, data: udata });
        await audit(user.email, "UPDATE", "User", id);
        return ok({ id });
      }
      case "items": {
        const before = await P.item.findUnique({ where: { id } });
        if (!before) return bad("Item not found", 404);
        // HSN gate: at edit time only the Admin or a user granted HSN approval
        // access may write hsnCode directly; everyone else's edit merely proposes
        // the code, which lands on the approval queue instead of the item.
        const approver = await hsnApproverGate(user.id);
        const hsnProposed = body.hsnCode !== undefined ? String(body.hsnCode).trim() : undefined;
        const hsnChanged = hsnProposed !== undefined && hsnProposed !== String(before.hsnCode ?? "");
        const data: any = docPayload(body, ["name", "description", "hsnCode", "metal", "shape", "size", "isActive"]);
        if (hsnChanged && !approver) delete data.hsnCode;
        if (body.gstRate !== undefined && body.gstRate !== "") data.gstRate = num(body.gstRate);
        if (body.purchaseRate !== undefined && body.purchaseRate !== "") data.purchaseRate = num(body.purchaseRate);
        if (body.saleRate !== undefined && body.saleRate !== "") data.saleRate = num(body.saleRate);
        if (body.minStock !== undefined && body.minStock !== "") data.minStock = num(body.minStock);
        if (body.weightKg !== undefined && body.weightKg !== "") data.weightKg = num(body.weightKg);
        await P.item.update({ where: { id }, data });
        const fresh = await P.item.findUnique({ where: { id } });
        const rateChanged =
          (body.purchaseRate !== undefined && num(body.purchaseRate) !== Number(before.purchaseRate ?? 0)) ||
          (body.saleRate !== undefined && num(body.saleRate) !== Number(before.saleRate ?? 0));
        if (rateChanged) {
          await P.itemRateHistory.create({ data: { itemId: id, purchaseRate: fresh.purchaseRate ?? null, saleRate: fresh.saleRate ?? null, source: "MANUAL", changedById: user.id } });
        }
        if (!hsnChanged) return ok({ id });
        if (approver) {
          // an approver's own edit writes the code and closes any open task
          await P.hsnTask.updateMany({ where: { itemId: id, status: { in: ["PENDING", "SUBMITTED"] } }, data: { status: "APPROVED", hsn: hsnProposed, approvedAt: new Date(), approvedById: user.id } });
          return ok({ id });
        }
        // non-approver: park the proposal on the open task, or open one when an
        // existing code is being changed — the item itself keeps its old HSN
        const open = await P.hsnTask.findFirst({ where: { itemId: id, status: { in: ["PENDING", "SUBMITTED"] } } });
        if (open) {
          await P.hsnTask.update({ where: { id: open.id }, data: { hsn: hsnProposed, status: "SUBMITTED", submittedAt: new Date(), requestedById: user.id, notes: "Proposed via item edit" } });
        } else {
          await P.hsnTask.create({ data: { itemId: id, status: "SUBMITTED", hsn: hsnProposed, requestedById: user.id, dueAt: new Date(Date.now() + 7 * 86400000), notes: "Change proposed via item edit" } });
        }
        await notifyUsers(await hsnApproverIds(), {
          type: "APPROVAL",
          title: `HSN change proposed — ${before.code}`,
          body: `${user.name} proposed HSN ${hsnProposed} for ${before.name}. The item keeps ${before.hsnCode ? "code " + before.hsnCode : "no code"} until an approver accepts it.`,
          link: "/hsn-approvals",
        });
        return ok({ id, hsnPendingApproval: true });
      }
      case "back-orders": {
        if (!isManager(user)) return bad("Only Admin/Manager can edit back orders", 403);
        const bo = await P.backOrder.findUnique({ where: { id } });
        if (!bo) return bad("Back order not found", 404);
        if (bo.status !== "OPEN") return bad("Only open back orders can be edited", 409);
        const qtyOrdered = body.qtyOrdered !== undefined && body.qtyOrdered !== "" ? num(body.qtyOrdered) : Number(bo.qtyOrdered);
        const qtyShipped = body.qtyShipped !== undefined && body.qtyShipped !== "" ? num(body.qtyShipped) : Number(bo.qtyShipped);
        if (qtyOrdered < 0 || qtyShipped < 0) return bad("Quantities cannot be negative", 422);
        const qtyShort = Math.max(0, qtyOrdered - qtyShipped);
        await P.backOrder.update({ where: { id }, data: { qtyOrdered, qtyShipped, qtyShort, notes: body.notes !== undefined ? body.notes || null : bo.notes } });
        await audit(user.email, "UPDATE", "BackOrder", id);
        return ok({ id });
      }
      case "leads": {
        await P.lead.update({ where: { id }, data: docPayload(body, ["name", "company", "email", "phone", "source", "status", "notes"]) });
        return ok({ id });
      }
      case "numbering": {
        if (!isManager(user)) return bad("Only Admin/Manager can change number series", 403);
        const seq = await P.numberSequence.findUnique({ where: { key: String(b) } });
        if (!seq) return bad("Number series not found", 404);
        const next = num(body.current);
        if (next < seq.current) return bad(`Next number cannot rewind below the current position (${seq.current})`, 422);
        await P.numberSequence.update({ where: { key: String(b) }, data: { current: next } });
        await audit(user.email, "UPDATE", "NumberSequence", undefined);
        return ok({ key: String(b) });
      }
      default:
        return bad(`Unknown update: /${path.join("/")}`, 404);
    }
  });
}

/* ─────────────── attachments & assignments (UTech flow) ─────────────── */

async function hasAssignmentAccess(userId: number, jobcardId: number): Promise<boolean> {
  const c = await P.assignment.count({
    where: { assignedToId: userId, attachment: { refType: "JOBCARD", refId: jobcardId } },
  });
  return c > 0;
}

/** One access rule for every read/write on a jobcard (UTech jobcardAccess.js):
 *  Project Engineers pass as assigned operator, recorded engineer or drawing
 *  assignee; Operators as assigned operator or drawing assignee; others open. */
async function jobcardAccessError(user: any, jc: any): Promise<Response | null> {
  if (!user) return null;
  if (user.role === "OPERATOR") {
    if (jc.assignedOperatorId === user.id) return null;
    if (await hasAssignmentAccess(user.id, jc.id)) return null;
    return bad("This project is not assigned to you", 403);
  }
  if (user.role === "PROJECT_ENGINEER") {
    if (jc.assignedOperatorId === user.id || jc.projectEngineerId === user.id) return null;
    if (await hasAssignmentAccess(user.id, jc.id)) return null;
    return bad("This project is not assigned to you", 403);
  }
  if (user.role === "DEPARTMENT_HEAD") {
    const member = await P.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
    if (!member?.departmentId) return bad("Your account is not assigned to a department", 403);
    const assignmentCount = await P.assignment.count({
      where: { departmentId: member.departmentId, attachment: { refType: "JOBCARD", refId: jc.id } },
    });
    if (!assignmentCount) return bad("This project has no drawing assignment in your department", 403);
  }
  return null;
}

async function departmentAttachmentAccessError(user: any, attachmentId: number): Promise<Response | null> {
  if (user.role !== "DEPARTMENT_HEAD") return null;
  const member = await P.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
  if (!member?.departmentId) return bad("Your account is not assigned to a department", 403);
  const count = await P.assignment.count({ where: { attachmentId, departmentId: member.departmentId } });
  return count ? null : bad("This drawing is not assigned to your department", 403);
}

async function uploadAttachments(req: NextRequest, user: any, refType: string, refId: number): Promise<Response> {
  if (!ALLOWED_REF_TYPES.has(refType)) return bad("Invalid refType");
  if (refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
    if (!["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role)) return bad("Only Admin, Manager or the Project Engineer can upload project drawings", 403);
    if (jc.status === "COMPLETED") return bad("Revert the job card before uploading more files", 409);
  }
  if (refType === "VENDOR_BILL") {
    const vb = await P.vendorBill.findUnique({ where: { id: refId } });
    if (!vb) return bad("Vendor bill not found", 404);
    if (!can(user.role, "vendor-bills", "write")) return bad("Your role cannot upload vendor bill files", 403);
  }
  if (refType === "INVOICE") {
    const inv = await P.salesInvoice.findUnique({ where: { id: refId } });
    if (!inv) return bad("Invoice not found", 404);
    // payment proof from the customer side may be attached by any signed-in user
  }
  if (refType === "JOBWORK") {
    const jw = await P.jobworkChallan.findUnique({ where: { id: refId } });
    if (!jw) return bad("Jobwork challan not found", 404);
    if (!can(user.role, "jobwork", "write")) return bad("Only Admin/Manager can upload jobwork files", 403);
  }
  const form = await req.formData();
  const category = String(form.get("category") || "GENERAL");
  if (!["ASSEMBLY", "SUBASSEMBLY", "SUBPART", "GENERAL"].includes(category)) return bad("Invalid category");
  const files = (form.getAll("files") || []).filter((f: any) => typeof f === "object" && f?.name) as File[];
  if (!files.length) return bad("No files uploaded");
  const existing = await P.attachment.count({ where: { refType, refId } });
  if (existing + files.length > MAX_PER_RECORD) return bad(`Per-record attachment limit (${MAX_PER_RECORD}) exceeded`);

  const created: any[] = [];
  try {
    for (const f of files) {
      if (f.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`File too large (max ${MAX_UPLOAD_MB} MB): ${f.name}`);
      assertAllowed(f.name, f.type);
      const bytes = new Uint8Array(await f.arrayBuffer());
      const stored = await saveUpload(f.name, f.type, bytes);
      created.push(await P.attachment.create({
        data: { refType, refId, category, filename: f.name, storedName: stored.storedName, mimeType: stored.mimeType, size: stored.size, uploadedById: user.id },
      }));
    }
  } catch (e: any) {
    // best-effort rollback of partial writes (DB rows + disk files)
    for (const row of created) {
      await P.attachment.delete({ where: { id: row.id } }).catch(() => {});
      await removeStored(row.storedName);
    }
    return bad(e?.message || "Upload failed");
  }
  await audit(user.email, "UPLOAD", `Attachment:${refType}`, refId);
  return ok(created, 201);
}

const ASSIGNMENT_INCLUDE = {
  attachment: true,
  department: { select: { id: true, name: true, code: true } },
  assignedBy: { select: { id: true, name: true } },
  assignedTo: { select: { id: true, name: true, role: true } },
};

async function listAttachments(user: any, refType: string, refId: number): Promise<Response> {
  if (!ALLOWED_REF_TYPES.has(refType)) return bad("Invalid refType");
  if (refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
  }
  if (refType === "JOBWORK" && !can(user.role, "jobwork", "read")) return bad("Vendor tracking is admin-only", 403);
  let where: any = { refType, refId };
  let assignmentDepartmentId: number | null = null;
  if (refType === "JOBCARD" && user.role === "DEPARTMENT_HEAD") {
    const member = await P.user.findUnique({ where: { id: user.id }, select: { departmentId: true } });
    assignmentDepartmentId = member?.departmentId ?? null;
    where = { ...where, assignments: { some: { departmentId: assignmentDepartmentId ?? -1 } } };
  }
  const items = await P.attachment.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: { assignments: { where: assignmentDepartmentId ? { departmentId: assignmentDepartmentId } : undefined, include: ASSIGNMENT_INCLUDE } },
  });
  return ok(items);
}

async function downloadAttachment(user: any, id: number, req: NextRequest): Promise<Response> {
  const a = await P.attachment.findUnique({ where: { id } });
  if (!a) return bad("Attachment not found", 404);
  if (a.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: a.refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
    const departmentDenied = await departmentAttachmentAccessError(user, id);
    if (departmentDenied) return departmentDenied;
  }
  let bytes: Buffer;
  try {
    bytes = await readStored(a.storedName);
  } catch {
    return bad("File missing on disk", 404);
  }
  const disposition = req.nextUrl.searchParams.get("dl") ? "attachment" : "inline";
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": MIME_BY_EXT[extOf(a.storedName)] || "application/octet-stream",
      "content-disposition": `${disposition}; filename="${safeDownloadName(a.filename)}"`,
      "content-length": String(bytes.length),
      "cache-control": "private, max-age=3600",
    },
  });
}

async function deleteAttachment(user: any, id: number): Promise<Response> {
  if (user.role === "DEPARTMENT_HEAD") return bad("Only Admin, Manager or the Project Engineer can delete project drawings", 403);
  const a = await P.attachment.findUnique({ where: { id }, include: { assignments: true } });
  if (!a) return bad("Attachment not found", 404);
  if (a.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: a.refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
    const departmentDenied = await departmentAttachmentAccessError(user, id);
    if (departmentDenied) return departmentDenied;
  }
  const open = a.assignments.filter((x: any) => !["COMPLETED", "CANCELLED"].includes(x.status));
  if (open.length) {
    return bad(`${open.length} assignment(s) on this file are still open — finish or cancel them before deleting it`);
  }
  await P.assignment.deleteMany({ where: { attachmentId: id } });
  await P.attachment.delete({ where: { id } });
  await removeStored(a.storedName);
  await audit(user.email, "DELETE", `Attachment:${a.refType}`, a.refId);
  return ok({ ok: true });
}

async function listAssignments(req: NextRequest, user: any): Promise<Response> {
  const sp = req.nextUrl.searchParams;
  const status = sp.get("status");
  const scope = sp.get("scope"); // "to" | "by"
  // oversight tier sees everything; the Project Engineer initiates every chain,
  // so they see it all the way through (UTech isElevated)
  const elevated = ["ADMIN", "MANAGER", "PROJECT_ENGINEER"].includes(user.role);
  const where: any = {};
  if (status) where.status = status;
  if (!elevated) {
    where.OR = [{ assignedToId: user.id }, { assignedById: user.id }];
  } else if (scope === "to") {
    where.assignedToId = user.id;
  } else if (scope === "by") {
    where.assignedById = user.id;
  }
  const items = await P.assignment.findMany({
    where, orderBy: { createdAt: "desc" }, include: ASSIGNMENT_INCLUDE,
  });
  return ok(items);
}

async function createAssignment(body: any, user: any): Promise<Response> {
  if (!["ADMIN", "MANAGER", "PROJECT_ENGINEER", "DEPARTMENT_HEAD"].includes(user.role)) {
    return bad("Only Admin, Manager, Project Engineer or Department Head can delegate drawing work", 403);
  }
  const attachmentId = num(body.attachmentId);
  const att = await P.attachment.findUnique({ where: { id: attachmentId } });
  if (!att) return bad("Attachment not found", 404);
  if (att.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: att.refId } });
    if (!jc) return bad("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc);
    if (denied) return denied;
    if (jc.status === "COMPLETED") return bad("Revert the job card before assigning or reopening work", 409);
    if (jc.status === "CANCELLED") return bad("Cannot assign or reopen work on a cancelled job card", 409);
  }

  const assignee = await P.user.findUnique({ where: { id: num(body.assignedToId) } });
  if (!assignee || !assignee.isActive) return bad("Assignee not found or inactive");
  if (assignee.id === user.id) return bad("You cannot assign a drawing to yourself");
  if (body.departmentId && assignee.departmentId !== num(body.departmentId)) return bad("Selected department does not match the assignee's department");
  const me = await P.user.findUnique({ where: { id: user.id } });
  let departmentId: number | null = body.departmentId ? num(body.departmentId) : null;
  let parentAssignmentId: number | null = null;

  if (["ADMIN", "MANAGER"].includes(user.role) && ["ADMIN", "MANAGER"].includes(assignee.role)) {
    return bad("Assign work to a project or shop-floor role, not another Admin/Manager", 422);
  }
  if (user.role === "PROJECT_ENGINEER") {
    if (assignee.role !== "DEPARTMENT_HEAD") return bad("Project Engineers may hand drawings only to a Department Head", 403);
  } else if (user.role === "DEPARTMENT_HEAD") {
    if (me?.departmentId == null) return bad("Your account is not assigned to a department", 403);
    if (assignee.departmentId !== me.departmentId) return bad("You can only assign work within your department", 403);
    if (!["OPERATOR", "STAFF"].includes(assignee.role)) return bad("Department Heads may delegate only to operators or staff in their department", 403);
    departmentId = me.departmentId;

    // Delegation must descend from an active assignment received by this Head.
    // This prevents a Head from inventing work or handing out pages outside their scope.
    const parentId = num(body.parentAssignmentId);
    if (!parentId) return bad("Choose the incoming Project Engineer assignment this work is being delegated from", 422);
    const parent = await P.assignment.findUnique({ where: { id: parentId } });
    if (!parent || parent.attachmentId !== att.id || parent.assignedToId !== user.id) {
      return bad("The selected source assignment does not belong to you or this drawing", 403);
    }
    if (["COMPLETED", "CANCELLED"].includes(parent.status)) return bad("This source assignment is closed; reopen it before delegating more work", 409);
    parentAssignmentId = parent.id;
  }
  if (departmentId == null && assignee.departmentId != null) departmentId = assignee.departmentId;

  let pages: number[] | null = null;
  if (body.pageNumbers !== undefined && body.pageNumbers !== null) {
    if (!Array.isArray(body.pageNumbers)) return bad("Pages must be a list of positive whole numbers");
    if (body.pageNumbers.length > 5000) return bad("A page assignment cannot contain more than 5,000 page numbers");
    if (body.pageNumbers.some((p: any) => !Number.isSafeInteger(Number(p)) || Number(p) < 1)) {
      return bad("Page numbers must be positive whole numbers (page numbering starts at 1)");
    }
    pages = Array.from(new Set<number>(body.pageNumbers.map((p: any) => Number(p)))).sort((x, y) => x - y);
    if (pages.length === 0) pages = null;
  }

  if (parentAssignmentId) {
    const parent = await P.assignment.findUnique({ where: { id: parentAssignmentId }, select: { pageNumbers: true } });
    const allowedPages = parent?.pageNumbers ? JSON.parse(parent.pageNumbers) as number[] : null;
    if (allowedPages && (!pages || pages.some((p) => !allowedPages.includes(p)))) {
      return bad(`This source assignment covers pages ${allowedPages.join(", ")}; choose only those pages to delegate`, 422);
    }
  }

  // Permit one person to receive separate, non-overlapping page ranges. A whole-file
  // assignment conflicts with every other active range for the same assignee.
  const existing = await P.assignment.findMany({
    where: { attachmentId: att.id, assignedToId: assignee.id, status: { not: "CANCELLED" } },
    select: { id: true, pageNumbers: true },
  });
  const overlaps = existing.some((row: any) => {
    const oldPages = row.pageNumbers ? JSON.parse(row.pageNumbers) as number[] : null;
    if (!oldPages || !pages) return true;
    return pages.some((p) => oldPages.includes(p));
  });
  if (overlaps) return bad("These pages (or the whole PDF) are already assigned to this person. Choose a different page range or assignee.", 409);
  if (parentAssignmentId) {
    const siblings = await P.assignment.findMany({
      where: { parentAssignmentId, status: { not: "CANCELLED" } }, select: { pageNumbers: true },
    });
    const siblingOverlap = siblings.some((row: any) => {
      const otherPages = row.pageNumbers ? JSON.parse(row.pageNumbers) as number[] : null;
      return !otherPages || !pages || pages.some((p) => otherPages.includes(p));
    });
    if (siblingOverlap) return bad("Those pages have already been delegated from this source assignment. Choose a non-overlapping range.", 409);
  }

  const row = await P.assignment.create({
    data: {
      attachmentId: att.id, assignedToId: assignee.id, assignedById: user.id,
      parentAssignmentId,
      instructions: String(body.instructions || "").trim() || null,
      priority: ["LOW", "MEDIUM", "HIGH", "URGENT"].includes(body.priority) ? body.priority : "MEDIUM",
      dueDate: body.dueDate ? new Date(body.dueDate) : null,
      pageNumbers: pages ? JSON.stringify(pages) : null, departmentId, status: "ASSIGNED",
    },
    include: ASSIGNMENT_INCLUDE,
  });
  await audit(user.email, "ASSIGN", "Assignment", row.id);
  await notifyUsers([assignee.id], {
    type: "ASSIGNMENT",
    title: `Drawing assigned to you: ${att.filename}`,
    body: `${body.instructions || ""}${pages ? ` Pages ${pages.join(", ")}.` : " Entire PDF."}`.trim(),
    link: att.refType === "JOBCARD" ? `/jobcards/${att.refId}` : "/my-work",
  });
  return ok({ id: row.id, assignment: row }, 201);
}

async function assignmentTransition(
  user: any, id: number, action: "start" | "complete" | "cancel",
  fromStatuses: string[], toStatus: string, timestampField: string | null,
  byAssigner = false, body: any = {},
): Promise<Response> {
  const a = await P.assignment.findUnique({ where: { id } });
  if (!a) return bad("Assignment not found", 404);
  const owner = byAssigner ? a.assignedById : a.assignedToId;
  if (owner !== user.id) {
    return bad(byAssigner ? "Only the person who assigned this can act on it" : "This assignment is not assigned to you", 403);
  }
  if (!fromStatuses.includes(a.status)) {
    return bad(`Cannot ${action} an assignment in ${a.status} status`, 409);
  }
  if (action === "complete" || action === "cancel") {
    const openChildren = await P.assignment.count({
      where: { parentAssignmentId: id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
    });
    if (openChildren) return bad(`${openChildren} delegated task(s) are still open. Close or cancel them before ${action === "complete" ? "completing" : "cancelling"} this assignment.`, 409);
    if (action === "complete" && user.role === "DEPARTMENT_HEAD") {
      const children = await P.assignment.findMany({
        where: { parentAssignmentId: id, status: { not: "CANCELLED" } }, select: { pageNumbers: true },
      });
      if (!children.length) return bad("Delegate this work to at least one Operator/Staff member before completing your Department Head assignment", 409);
      if (a.pageNumbers) {
        const required = JSON.parse(a.pageNumbers) as number[];
        const covered = new Set<number>(children.flatMap((child: any) => child.pageNumbers ? JSON.parse(child.pageNumbers) as number[] : []));
        const missing = required.filter((page) => !covered.has(page));
        if (missing.length) return bad(`Pages ${missing.join(", ")} have not been delegated yet`, 409);
      }
    }
  }
  const data: any = { status: toStatus };
  if (timestampField) data[timestampField] = new Date();
  if (action === "complete") data.completionRemarks = String(body.completionRemarks || "").trim() || null;
  const claim = await P.assignment.updateMany({
    where: { id, [byAssigner ? "assignedById" : "assignedToId"]: user.id, status: { in: fromStatuses } },
    data,
  });
  if (claim.count !== 1) return bad("Assignment changed before this action completed; refresh and try again", 409);
  await audit(user.email, action.toUpperCase(), "Assignment", id);
  if (action === "complete") {
    await notifyUsers([a.assignedById], {
      type: "ASSIGNMENT",
      title: `Assignment #${a.id} marked completed`,
      body: "The assignee closed this drawing assignment.",
      link: "/my-work",
    });
  }
  return ok({ id });
}

async function assignmentReopen(user: any, id: number): Promise<Response> {
  const a = await P.assignment.findUnique({ where: { id }, include: { attachment: true } });
  if (!a) return bad("Assignment not found", 404);
  if (a.assignedById !== user.id) return bad("Only the person who assigned this can reopen it", 403);
  if (a.status !== "COMPLETED") return bad(`Cannot reopen an assignment in ${a.status} status`, 409);
  if (a.attachment.refType === "JOBCARD") {
    const jc = await P.jobcard.findUnique({ where: { id: a.attachment.refId } });
    if (jc && jc.status === "COMPLETED") return bad("Revert the job card before reopening work on it", 409);
  }
  const claim = await P.assignment.updateMany({
    where: { id, assignedById: user.id, status: "COMPLETED" },
    data: { status: "REOPENED", completedAt: null },
  });
  if (claim.count !== 1) return bad("Assignment changed before it could be reopened; refresh and try again", 409);
  await audit(user.email, "REOPEN", "Assignment", id);
  // If a completed child is reopened later, reopen its completed ancestors too so
  // the parent chain and the jobcard cannot falsely appear finished.
  let parentId = a.parentAssignmentId as number | null;
  while (parentId) {
    const parent = await P.assignment.findUnique({ where: { id: parentId } });
    if (!parent) break;
    const reopened = await P.assignment.updateMany({
      where: { id: parent.id, status: "COMPLETED" },
      data: { status: "REOPENED", completedAt: null },
    });
    if (reopened.count) {
      await audit(user.email, "REOPEN", "Assignment", parent.id);
      await notifyUsers([parent.assignedById], {
        type: "ASSIGNMENT", title: `Assignment #${parent.id} reopened`,
        body: `A delegated drawing task was reopened by ${user.name}.`, link: "/my-projects",
      });
    }
    parentId = parent.parentAssignmentId as number | null;
  }
  return ok({ id });
}

/* ─────────────── DELETE (attachments) ─────────────── */

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  return guard(async (user) => {
    const [a, b, c] = path;
    if (a === "attachments" && b === "file" && c) return deleteAttachment(user, num(c));
    return bad(`Unknown delete: /${path.join("/")}`, 404);
  });
}


/* ─────────────── expenses (UTech port) ─────────────── */

const EXPENSE_ACCOUNT: Record<string, string> = {
  Material: "5100", Travel: "5500", Salary: "5200", Utility: "5400",
  Office: "5600", Tax: "5900", Other: "5700",
};
const CASH_ACCOUNT = "1005";

/** UTech expense create + the ERPNext discipline UTech lacked: a balanced GL
 *  journal (Dr expense category account, Cr cash/bank by mode). */
async function createExpense(body: any, user: any): Promise<Response> {
  const description = String(body.description ?? "").trim();
  if (!description) return bad("Description is required");
  const amount = num(body.amount);
  if (amount <= 0) return bad("Amount must be greater than 0");
  const category = ["Material", "Travel", "Salary", "Utility", "Office", "Tax", "Other"].includes(body.category)
    ? body.category : "Other";
  const mode = ["CASH", "BANK", "UPI", "CHEQUE"].includes(body.mode) ? body.mode : "CASH";
  const date = dateOf(body.date);
  const number = await nextNumber("EXP");
  const taxAmount = num(body.taxAmount);

  const expCode = EXPENSE_ACCOUNT[category] ?? "5700";
  const acc = await P.account.findUnique({ where: { code: expCode } });
  const cashAcc = await P.account.findUnique({ where: { code: mode === "CASH" ? CASH_ACCOUNT : "1200" } });
  if (!acc || !cashAcc) return bad("Chart of accounts is missing expense/payment accounts — run the flow seed");

  const e = await P.expense.create({
    data: {
      number, date, category, description, amount, taxAmount,
      paymentMode: mode, partyId: body.partyId ? num(body.partyId) : null,
      reference: body.reference || null, notes: body.notes || null, createdById: user.id,
    },
  });

  // balanced GL posting: Dr expense (+input tax) / Cr cash-or-bank
  const debit = amount + taxAmount;
  await P.journalEntry.create({
    data: {
      number: await nextNumber("JE"),
      date, narration: `Expense ${number} — ${description}`,
      status: "POSTED", totalDebit: debit, totalCredit: debit,
      lines: {
        create: [
          { accountId: acc.id, debit, credit: 0, notes: `${category} expense ${number}` },
          { accountId: cashAcc.id, debit: 0, credit: debit, notes: `${mode} ${number}` },
        ],
      },
    },
  });
  await audit(user.email, "CREATE", "Expense", e.id);
  return ok({ id: e.id }, 201);
}

/* ─────────────── search, notifications, customer material, back orders ─────────────── */

const SEARCH_SOURCES: { model: string; label: string; href: string; fields: string[] }[] = [
  { model: "party", label: "Party", href: "/parties", fields: ["code", "name", "gstin", "city"] },
  { model: "item", label: "Item", href: "/items", fields: ["code", "name", "hsnCode", "metal"] },
  { model: "salesInvoice", label: "Invoice", href: "/invoices", fields: ["number"] },
  { model: "salesOrder", label: "Sales order", href: "/sales-orders", fields: ["number"] },
  { model: "quotation", label: "Quotation", href: "/quotations", fields: ["number"] },
  { model: "purchaseOrder", label: "Purchase order", href: "/purchase-orders", fields: ["number"] },
  { model: "jobcard", label: "Jobcard", href: "/jobcards", fields: ["number", "projectNumber", "itemDescription", "assemblyNumber", "drawingNumber"] },
  { model: "gRN", label: "GRN", href: "/grn", fields: ["number"] },
  { model: "vendorBill", label: "Vendor bill", href: "/vendor-bills", fields: ["number"] },
  { model: "machine", label: "Machine", href: "/machines", fields: ["code", "name"] },
];

/** Global search (UTech 49-global-search parity): one query, grouped results. */
async function searchAll(req: NextRequest): Promise<Response> {
  const q = (req.nextUrl.searchParams.get("q") || "").trim();
  if (q.length < 2) return ok({ groups: [] });
  const groups: { label: string; results: { id: number; title: string; sub?: string; href: string }[] }[] = [];
  for (const src of SEARCH_SOURCES) {
    // DB-side contains filter — on SQLite this maps to LIKE (case-insensitive
    // for ASCII), so big tables are covered, not just the first rows.
    const where = {
      OR: src.fields.map((f) => ({ [f]: { contains: q } })),
    };
    let rows: any[] = [];
    try {
      rows = await (P as any)[src.model].findMany({ where, take: 6 });
    } catch {
      rows = [];
    }
    if (rows.length) {
      groups.push({
        label: src.label,
        results: rows.map((r: any) => {
          const titleField = ["number", "code", "name"].find((f) => f in r) ?? "id";
          const subField = src.model === "party" ? "name" : src.model === "item" ? "code" : src.model === "jobcard" ? "itemDescription" : null;
          return {
            id: r.id,
            title: String(r[titleField] ?? r.id),
            sub: subField && r[subField] !== r[titleField] ? String(r[subField] ?? "") : undefined,
            href: `${src.href}/${r.id}`,
          };
        }),
      });
    }
  }
  return ok({ groups });
}

async function listNotifications(user: any): Promise<Response> {
  await runReminderEngine().catch(() => {}); // sweep HSN + jobwork reminder schedules
  const rows = await P.notification.findMany({ where: { userId: user.id }, orderBy: { createdAt: "desc" }, take: 100 });
  return ok(rows);
}

async function unreadCount(user: any): Promise<Response> {
  const count = await P.notification.count({ where: { userId: user.id, isRead: false } });
  return ok({ count });
}

async function markNotificationsRead(user: any, id: number | null): Promise<Response> {
  if (id) {
    const claim = await P.notification.updateMany({ where: { id, userId: user.id, isRead: false }, data: { isRead: true } });
    if (claim.count !== 1) return bad("Notification not found (or not yours / already read)", 404);
  } else {
    await P.notification.updateMany({ where: { userId: user.id, isRead: false }, data: { isRead: true } });
  }
  return ok({ ok: true });
}

/** UTech customer material: a separate ledger of customer-supplied stock that
 *  never touches the Item stock ledger. OUT may never exceed IN for a party. */
async function createCustomerMaterial(body: any, user: any): Promise<Response> {
  const partyId = num(body.partyId);
  const party = await P.party.findUnique({ where: { id: partyId } });
  if (!party) return bad("Select the customer who owns the material");
  const kind = ["IN", "OUT", "RETURN"].includes(body.kind) ? body.kind : null;
  if (!kind) return bad("Kind must be IN, OUT or RETURN");
  const qty = num(body.qty);
  if (qty <= 0) return bad("Quantity must be positive");
  const itemDescription = String(body.itemDescription || "").trim();
  if (!itemDescription) return bad("Describe the material");
  const sign = kind === "IN" ? 1 : -1; // RETURN gives material back to the customer's ledger
  if (sign < 0) {
    const rows = await P.customerMaterialMovement.findMany({ where: { partyId } });
    const balance = rows.reduce((s: number, r: any) => s + (r.kind === "IN" ? Number(r.qty) : -Number(r.qty)), 0);
    if (balance - qty < -0.001) {
      return bad(`Customer material balance for ${party.name} would go negative: available ${balance}, issuing ${qty}`);
    }
  }
  const jobcardId = body.jobcardId ? num(body.jobcardId) : null;
  const row = await P.customerMaterialMovement.create({
    data: { partyId, jobcardId, date: dateOf(body.date), kind, itemDescription, qty, uom: body.uom || "KG", refNo: body.refNo || null, remarks: body.remarks || null },
  });
  await audit(user.email, `${kind} MATERIAL`, "CustomerMaterialMovement", row.id);
  return ok({ id: row.id }, 201);
}

/* ─────────── Credit / Debit notes ─────────── */

/** Journal mapping for a note depends on the party side: suppliers settle
 *  through creditors + jobwork charges, customers through debtors + sales. */
function noteJournalLines(kind: "CREDIT" | "DEBIT", isSupplier: boolean, amount: number) {
  const CREDITORS = "2100", JOBWORK = "5110", DEBTORS = "1100", SALES = "4100";
  if (kind === "CREDIT") {
    return isSupplier
      ? [{ accountCode: CREDITORS, debit: amount }, { accountCode: JOBWORK, credit: amount }]
      : [{ accountCode: SALES, debit: amount }, { accountCode: DEBTORS, credit: amount }];
  }
  return isSupplier
    ? [{ accountCode: JOBWORK, debit: amount }, { accountCode: CREDITORS, credit: amount }]
    : [{ accountCode: DEBTORS, debit: amount }, { accountCode: SALES, credit: amount }];
}

/** Shared creation path for auto (jobwork) and manual notes — writes the
 *  note and posts its balanced journal in one go. Returns the note number. */
async function createNoteRecord(input: {
  kind: "CREDIT" | "DEBIT"; partyId: number; refType: string; refId?: number | null;
  refNo?: string | null; qty?: number; amount: number; reason?: string | null;
}): Promise<string> {
  const party = await P.party.findUnique({ where: { id: input.partyId } });
  if (!party) throw new Error("Party not found for note");
  const isSupplier = party.type !== "CUSTOMER";
  const number = await nextNumber(input.kind === "CREDIT" ? "CN" : "DN");
  await P.creditDebitNote.create({
    data: {
      number, kind: input.kind, date: new Date(), partyId: input.partyId,
      refType: input.refType, refId: input.refId ?? null, refNo: input.refNo ?? null,
      qty: input.qty ?? 0, amount: input.amount, reason: input.reason ?? null, status: "POSTED",
    },
  });
  await postJournal(new Date(), `${input.kind === "CREDIT" ? "Credit" : "Debit"} note ${number} (${input.refType}${input.refNo ? " " + input.refNo : ""})`,
    noteJournalLines(input.kind, isSupplier, input.amount));
  return number;
}

/** POST /credit-notes — manual note (Admin/Manager). */
async function createCreditDebitNote(body: any, user: any): Promise<Response> {
  if (!isManager(user)) return bad("Only Admin/Manager can raise credit/debit notes", 403);
  const partyId = num(body.partyId);
  if (!partyId) return bad("Select the party");
  const kind = body.kind === "DEBIT" ? "DEBIT" : "CREDIT";
  const amount = num(body.amount);
  if (amount <= 0) return bad("Amount must be positive", 422);
  const qty = num(body.qty);
  const number = await createNoteRecord({
    kind, partyId, refType: String(body.refType || "OTHER"),
    refId: body.refId ? num(body.refId) : null, refNo: body.refNo || null,
    qty, amount, reason: body.reason || null,
  });
  await audit(user.email, "CREATE", kind === "CREDIT" ? "CreditNote" : "DebitNote", undefined);
  return ok({ number });
}

/* ─────────── Issue slips (store → bay) ─────────── */

/** POST /issue-slips — material issued to a shop-floor bay for a project/BOM.
 *  Stock moves WH-MAIN → WH-BAY so bay holdings stay queryable and the
 *  consume action later clears them out of WH-BAY. */
async function createIssueSlip(body: any, user: any): Promise<Response> {
  const warehouseId = num(body.warehouseId);
  const wh = await P.warehouse.findUnique({ where: { id: warehouseId } });
  if (!wh) return bad("Select the issuing warehouse", 422);
  const bay = String(body.bay || "").trim();
  if (!bay) return bad("Select the bay", 422);
  const ls = (Array.isArray(body.lines) ? body.lines : [])
    .filter((l: any) => l.itemId && num(l.qty) > 0)
    .map((l: any) => ({ itemId: num(l.itemId), qty: num(l.qty), remarks: l.remarks || null }));
  if (!ls.length) return bad("An issue slip needs at least one line", 422);
  const date = dateOf(body.date);
  const number = await nextNumber("IS");
  const doc = await P.issueSlip.create({
    data: {
      number, date, warehouseId, bay, equipment: body.equipment || null,
      jobcardId: body.jobcardId ? num(body.jobcardId) : null,
      bomId: body.bomId ? num(body.bomId) : null,
      issuedTo: body.issuedTo || null, status: "ISSUED", notes: body.notes || null,
      lines: { create: ls },
    },
  });
  const bayWh = await P.warehouse.findFirst({ where: { code: "WH-BAY" } });
  if (bayWh) {
    for (const l of ls) {
      await postMovement({ itemId: l.itemId, warehouseId: wh.id, date, refType: "ISSUE_SLIP_OUT", refId: doc.id, refNo: number, qtyOut: Number(l.qty), notes: `Issued to ${bay}` });
      await postMovement({ itemId: l.itemId, warehouseId: bayWh.id, date, refType: "ISSUE_SLIP_IN", refId: doc.id, refNo: number, qtyIn: Number(l.qty), notes: `Issued to ${bay}${body.equipment ? " · " + body.equipment : ""}` });
    }
  }
  await audit(user.email, "CREATE", "IssueSlip", doc.id);
  return ok({ id: doc.id });
}

/* ─────────── Lazy reminder engine ─────────── */

/** No cron in the sandbox, so reminders ride on the notifications read:
 *  every poll sweeps two schedules — (1) HSN tasks a week old (then weekly),
 *  (2) jobwork returns 3 days past their expected return date (then weekly).
 *  Idempotent via the notified markers, safe to call concurrently. */
async function runReminderEngine(): Promise<void> {
  const now = new Date();
  const WEEK = 7 * 86400000;

  // 1) HSN one-week reminders (urgent/optional)
  const dueTasks = await P.hsnTask.findMany({
    where: { status: { in: ["PENDING", "SUBMITTED"] }, dueAt: { lte: now } },
    include: { item: true },
  });
  for (const t of dueTasks) {
    const last = t.notifiedAt ? new Date(t.notifiedAt).getTime() : 0;
    if (now.getTime() - last < WEEK) continue;
    const urgent = t.urgency === "URGENT";
    await notifyRoles(["ADMIN", "MANAGER"], {
      type: urgent ? "APPROVAL" : "INFO",
      title: urgent
        ? `URGENT: HSN code still missing — ${t.item.code} · ${t.item.name}`
        : `Optional: HSN code still missing — ${t.item.name}`,
      body: `Send the HSN code from the dropdown on the HSN Approvals screen and approve it.`,
      link: "/hsn-approvals",
    });
    await P.hsnTask.update({ where: { id: t.id }, data: { notifiedAt: now } });
  }

  // 2) Jobwork returns — 3 days past the expected return date
  const openChallans = await P.jobworkChallan.findMany({
    where: { status: { in: ["ISSUED", "PARTIAL_RECEIVED"] }, expectedReturnDate: { not: null } },
    include: { party: true, lines: true },
  });
  for (const j of openChallans) {
    const dueOn = new Date(j.expectedReturnDate as Date);
    dueOn.setDate(dueOn.getDate() + 3);
    if (dueOn > now) continue;
    const last = j.returnNotifiedAt ? new Date(j.returnNotifiedAt).getTime() : 0;
    if (now.getTime() - last < WEEK) continue;
    const pending = j.lines.reduce((s: number, l: any) =>
      s + Math.max(0, Number(l.qtySent) - Number(l.qtyUsed) - Number(l.qtyReceived) - Number(l.qtyReturned)), 0);
    if (pending <= 0.001) continue;
    await notifyRoles(["ADMIN", "MANAGER"], {
      type: "STOCK",
      title: `Return pending at ${j.party.name} — ${j.number}`,
      body: `${pending} still to come back (sent − used − received). Expected by ${new Date(j.expectedReturnDate as Date).toDateString()}.`,
      link: `/jobwork/${j.id}`,
    });
    await P.jobworkChallan.update({ where: { id: j.id }, data: { returnNotifiedAt: now } });
  }
}

/** Mapsoft/UTech back orders: after a dispatch, whatever remains open on the
 *  sales order lines becomes a tracked back order row (one per item). */
async function createBackOrdersFor(dc: any): Promise<void> {
  const so = await P.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: { include: { item: true } } } });
  if (!so) return;
  for (const l of so.lines) {
    const short = Number(l.qty) - Number(l.qtyDispatched);
    if (short <= 0.001) continue;
    const existing = await P.backOrder.findFirst({ where: { salesOrderId: so.id, itemId: l.itemId, status: "OPEN" } });
    if (existing) continue; // keep the first recorded shortfall; it is fulfilled as a whole
    await P.backOrder.create({
      data: {
        salesOrderId: so.id, itemId: l.itemId,
        description: l.item?.name || l.description || `Item ${l.itemId}`,
        qtyOrdered: Number(l.qty), qtyShipped: Number(l.qtyDispatched), qtyShort: short,
        status: "OPEN", dispatchId: dc.id,
        notes: `Auto-created on dispatch ${dc.number}`,
      },
    });
  }
}
