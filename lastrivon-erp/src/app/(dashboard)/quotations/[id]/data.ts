/**
 * Round 3 · C4 salesDocsUi: everything the quotation detail page shows, loaded in one place so the
 * page stays declarative and tests/sales-docs-ui.test.ts can check it against a real database.
 * The action rules mirror the server (src/server/api/salesFlow.ts); the server stays the authority.
 */
import type { SessionUser } from "@/lib/auth";
import { prisma, type DbClient } from "@/lib/db";
import { can } from "@/lib/permissions";
import { getControls, istDayOf } from "@/lib/controls";
import { hasGrant } from "@/lib/grants";
import { checkCredit, type CreditCheck } from "@/lib/creditExposure";
import { fmtDate, todayISO } from "@/lib/format";
import {
  OPEN_QUOTATION_STATUSES,
  REVISABLE_QUOTATION_STATUSES,
  quotationDaysLeft,
  quotationDisplayStatus,
} from "@/server/api/salesFlow";

export type RevisionRow = {
  id: number;
  number: string;
  revisionNo: number;
  date: Date;
  status: string;
  displayStatus: string;
  total: number;
  current: boolean;
};

export type QuotationActionInput = {
  status: string;
  displayStatus: string;
  requireApproval: boolean;
  canWrite: boolean;
  canConvert: boolean;
  canProforma: boolean;
  partyActive: boolean;
  lineCount: number;
  linesWithoutItem: number;
  validTillText?: string | null;
};

export type QuotationActionFlags = {
  edit: boolean;
  send: boolean;
  approve: boolean;
  reject: boolean;
  revise: boolean;
  /** Convert is offered (enabled). */
  convert: boolean;
  /** Convert would be relevant but is not possible yet: why (shown on a disabled button). */
  convertBlocked: string | null;
  proforma: boolean;
};

const isOpen = (s: string) => (OPEN_QUOTATION_STATUSES as readonly string[]).includes(s);

/** Which quotation actions the page offers (mirrors salesFlow.ts; the server re-checks everything). */
export function quotationActionFlags(i: QuotationActionInput): QuotationActionFlags {
  const expired = i.displayStatus === "EXPIRED";
  const edit = i.canWrite && i.status === "DRAFT";
  const send = i.canWrite && i.status === "DRAFT" && !expired && i.partyActive;
  // A sent quotation past its validity may still be approved with an approval date on or before
  // validTill (the customer accepted in time); the form caps the date.
  const approve = i.canWrite && i.status === "SENT";
  const reject = i.canWrite && isOpen(i.status);
  const revise = i.canWrite && (REVISABLE_QUOTATION_STATUSES as readonly string[]).includes(i.status);
  const proforma = i.canProforma && i.status !== "REJECTED" && i.status !== "SUPERSEDED";

  let convert = false;
  let convertBlocked: string | null = null;
  // salesFlow.convertQuotation: with requireQuotationApproval only APPROVED converts; without it
  // DRAFT, SENT and APPROVED convert as before (round-1 behaviour, flag off).
  const convertible = i.requireApproval ? ["APPROVED"] : ["DRAFT", "SENT", "APPROVED"];
  if (i.canConvert && (isOpen(i.status))) {
    if (expired) convertBlocked = `The offer expired${i.validTillText ? ` on ${i.validTillText}` : ""} — revise it with a new validity to re-offer`;
    else if (!convertible.includes(i.status)) {
      convertBlocked = i.status === "DRAFT"
        ? "Send it and record the customer's approval before converting (company policy)"
        : "Record the customer's approval before converting (company policy)";
    } else if (!i.partyActive) convertBlocked = "The customer is inactive — reactivate it before converting";
    else if (!i.lineCount) convertBlocked = "The quotation has no lines to convert";
    else if (i.linesWithoutItem > 0) {
      convertBlocked = `${i.linesWithoutItem} line${i.linesWithoutItem === 1 ? " has" : "s have"} no item linked — ${i.status === "DRAFT" ? "edit the draft" : "revise the quotation"} and pick an item for every line`;
    } else convert = true;
  }
  return { edit, send, approve, reject, revise, convert, convertBlocked, proforma };
}

/** The whole revision chain of a quotation (oldest first), walking supersedes / supersededBy. */
export async function revisionChain(db: DbClient, quotationId: number, today: string = todayISO()): Promise<RevisionRow[]> {
  const select = { id: true, number: true, revisionNo: true, date: true, status: true, validTill: true, customerApprovedOn: true, total: true, supersedesId: true } as const;
  type Row = { id: number; number: string; revisionNo: number; date: Date; status: string; validTill: Date | null; customerApprovedOn: Date | null; total: unknown; supersedesId: number | null };
  const self = (await db.quotation.findUnique({ where: { id: quotationId }, select })) as Row | null;
  if (!self) return [];
  const rows: Row[] = [self];
  const seen = new Set([self.id]);
  for (let cur = self.supersedesId, guard = 0; cur && guard < 100; guard++) {
    const r = (await db.quotation.findUnique({ where: { id: cur }, select })) as Row | null;
    if (!r || seen.has(r.id)) break;
    seen.add(r.id);
    rows.unshift(r);
    cur = r.supersedesId;
  }
  for (let cur = self.id, guard = 0; guard < 100; guard++) {
    const r = (await db.quotation.findFirst({ where: { supersedesId: cur }, select })) as Row | null;
    if (!r || seen.has(r.id)) break;
    seen.add(r.id);
    rows.push(r);
    cur = r.id;
  }
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    revisionNo: r.revisionNo,
    date: r.date,
    status: r.status,
    displayStatus: quotationDisplayStatus({ status: r.status, validTill: r.validTill, customerApprovedOn: r.customerApprovedOn }, today),
    total: Number(r.total),
    current: r.id === quotationId,
  }));
}

/** Latest approval date the "record approval" form accepts: today, capped by validTill. */
export function approvalDateBounds(q: { date: Date; validTill: Date | null }, today: string = todayISO()): { min: string; max: string; defaultValue: string } {
  const min = istDayOf(q.date) ?? today;
  const until = q.validTill ? istDayOf(q.validTill) : null;
  const max = until && until < today ? until : today;
  return { min, max, defaultValue: max < min ? min : max };
}

async function userNames(db: DbClient, ids: (number | null | undefined)[]): Promise<Map<number, string>> {
  const list = [...new Set(ids.filter((x): x is number => typeof x === "number" && x > 0))];
  if (!list.length) return new Map();
  const users = await db.user.findMany({ where: { id: { in: list } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

export async function loadQuotationView(id: number, user: SessionUser, db: DbClient = prisma, today: string = todayISO()) {
  const q = await db.quotation.findUnique({
    where: { id },
    include: {
      party: true,
      lines: { include: { item: true }, orderBy: { id: "asc" } },
      salesOrder: { select: { id: true, number: true, status: true } },
      salesperson: { select: { id: true, name: true } },
      supersedes: { select: { id: true, number: true } },
      supersededBy: { select: { id: true, number: true } },
      deals: { select: { id: true, number: true, name: true } },
      proformaInvoices: { select: { id: true, number: true, status: true }, orderBy: { id: "asc" } },
    },
  });
  if (!q) return null;
  const controls = await getControls(db);
  const displayStatus = quotationDisplayStatus(q, today);
  const daysLeft = isOpen(q.status) && displayStatus !== "EXPIRED" ? quotationDaysLeft(q.validTill, today) : null;
  const acceptedInTime = isOpen(q.status) && displayStatus !== "EXPIRED" && daysLeft !== null && daysLeft < 0;
  const chain = q.revisionNo > 0 || q.supersededBy ? await revisionChain(db, q.id, today) : [];
  const names = await userNames(db, [q.createdById, q.approvalRecordedById]);

  const canWrite = can(user.role, "quotations", "write");
  const canConvert = can(user.role, "sales-orders", "write");
  const canProforma = can(user.role, "proforma-invoices", "write");
  const flags = quotationActionFlags({
    status: q.status,
    displayStatus,
    requireApproval: controls.requireQuotationApproval,
    canWrite,
    canConvert,
    canProforma,
    partyActive: q.party.isActive,
    lineCount: q.lines.length,
    linesWithoutItem: q.lines.filter((l) => !l.itemId).length,
    validTillText: q.validTill ? fmtDate(q.validTill) : null,
  });

  // Credit position a conversion would be checked against (money figures need invoices read).
  let credit: CreditCheck | null = null;
  let canOverride = false;
  if (isOpen(q.status) && can(user.role, "invoices", "read")) {
    credit = await checkCredit(db, q.party, Number(q.total));
    if (credit.over) canOverride = await hasGrant(user, "CREDIT_OVERRIDE", db);
  }

  return {
    q,
    displayStatus,
    daysLeft,
    acceptedInTime,
    chain,
    requireApproval: controls.requireQuotationApproval,
    createdByName: q.createdById ? names.get(q.createdById) ?? null : null,
    approvalRecordedByName: q.approvalRecordedById ? names.get(q.approvalRecordedById) ?? null : null,
    approvalBounds: approvalDateBounds(q, today),
    flags,
    credit,
    canOverride,
    canSeeProformas: can(user.role, "proforma-invoices", "read"),
    canSeeDeals: can(user.role, "crm", "read"),
  };
}

export type QuotationView = NonNullable<Awaited<ReturnType<typeof loadQuotationView>>>;

/* ───────── edit / revise form ───────── */

const dayISO = (d: Date | null | undefined): string => (d ? istDayOf(d) ?? "" : "");

/** Same validity period as the original offer, counted from `fromDay` (the server's revise default). */
export function shiftedValidity(q: { date: Date; validTill: Date | null }, fromDay: string): string {
  if (!q.validTill) return "";
  const from = istDayOf(q.date);
  const until = istDayOf(q.validTill);
  if (!from || !until) return "";
  const days = Math.max(0, Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000));
  return new Date(Date.parse(`${fromDay}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Quotation + pick lists for QuotationEditor (null: no such quotation). */
export async function loadQuotationEditor(id: number, db: DbClient = prisma) {
  const q = await db.quotation.findUnique({
    where: { id },
    include: {
      party: { select: { id: true, name: true, isActive: true } },
      lines: { orderBy: { id: "asc" } },
      supersededBy: { select: { id: true, number: true } },
      salesOrder: { select: { id: true, number: true } },
    },
  });
  if (!q) return null;
  const [parties, items, salespeople, controls, company] = await Promise.all([
    db.party.findMany({
      where: { OR: [{ type: "CUSTOMER" }, { type: "BOTH" }] }, orderBy: { name: "asc" },
      select: { id: true, name: true, isActive: true, stateCode: true, gstRegType: true, discountPct: true },
    }),
    db.item.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, saleRate: true, gstRate: true } }),
    db.user.findMany({
      where: { OR: [{ isActive: true, role: { not: "VENDOR" } }, ...(q.salespersonId ? [{ id: q.salespersonId }] : [])] },
      orderBy: { name: "asc" }, select: { id: true, name: true },
    }),
    getControls(db),
    db.company.findFirst({ select: { stateCode: true } }),
  ]);
  return {
    q,
    // Round 6: the customer's state / GST type drive the CGST+SGST vs IGST preview; its discount % new lines.
    parties: parties.map((p) => ({ ...p, discountPct: p.discountPct === null ? null : Number(p.discountPct) })),
    companyState: company?.stateCode ?? 27,
    items: items.map((i) => ({ id: i.id, code: i.code, name: i.name, saleRate: i.saleRate === null ? null : Number(i.saleRate), gstRate: i.gstRate === null ? null : Number(i.gstRate) })),
    salespeople,
    requireApproval: controls.requireQuotationApproval,
    initial: {
      partyId: q.partyId,
      date: dayISO(q.date),
      validTill: dayISO(q.validTill),
      salespersonId: q.salespersonId ? String(q.salespersonId) : "",
      discount: Number(q.discount) ? String(Number(q.discount)) : "",
      freight: Number(q.freight) ? String(Number(q.freight)) : "",
      freightGstRate: String(Number(q.freightGstRate)),
      packing: Number(q.packing) ? String(Number(q.packing)) : "",
      packingGstRate: String(Number(q.packingGstRate)),
      terms: q.terms ?? "",
      notes: q.notes ?? "",
      lines: q.lines.map((l) => ({
        itemId: l.itemId ? String(l.itemId) : "",
        description: l.description,
        qty: String(Number(l.qty)),
        rate: String(Number(l.rate)),
        gstRate: String(Number(l.gstRate)),
        discountPct: Number(l.discountPct) ? String(Number(l.discountPct)) : "",
      })),
    },
  };
}
