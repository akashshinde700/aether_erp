/**
 * Round 3 · B5 salesGates: quotation lifecycle (draft edit, send, customer approval, reject, revise,
 * expiry), sales-order header fields, the credit-limit gate on confirm / convert, salesperson carry
 * forward, sales-order close and the optional auto-created project.
 *
 * Entry points (documents.ts / actions.ts delegate to them, the salesFlow ext serves the new routes):
 *   createQuotation      createDoc("quotations")
 *   createSalesOrder     createDoc("sales-orders")
 *   invoiceHeaderDefaults  createDoc("invoices") — salespersonId / customerPoNo defaults
 *   convertQuotation     POST /quotations/:id/convert       (runAction)
 *   confirmSalesOrder    POST /sales-orders/:id/confirm     (runAction)
 *   updateQuotation      PUT  /quotations/:id               (DRAFT only)
 *   quotationAction      POST /quotations/:id/send|approve|reject|revise
 *   closeSalesOrder      POST /sales-orders/:id/close {reason}
 *   quotationCredit / salesOrderCredit  GET /quotations|sales-orders/:id/credit
 *
 * Status rules:
 * - Quotation create: SENT (unchanged), or DRAFT when Company.requireQuotationApproval is on.
 *   DRAFT --send--> SENT --approve--> APPROVED --convert--> CONVERTED; DRAFT/SENT/APPROVED --reject-->
 *   REJECTED; SENT/APPROVED/REJECTED --revise--> SUPERSEDED (+ a new revision "<root>-R<n>").
 * - Expiry (always on, only when validTill is set): an open quotation whose validTill (IST day) is
 *   before today is expired — it cannot be sent, approved or converted. A customer approval recorded
 *   on or before validTill keeps the offer convertible afterwards.
 * - Convert: SUPERSEDED / expired give 409; with requireQuotationApproval only APPROVED converts;
 *   without it DRAFT, SENT and APPROVED convert as before.
 * - Credit limit (always on when Party.creditLimit > 0): see lib/creditExposure.ts.
 */
import type { DocStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, num, ok, optionalStr, posInt } from "@/lib/api";
import { allocateDocNumber, nextNumber } from "@/lib/numbering";
import { computeTotals } from "@/lib/tax";
import { businessDay, fmtDate, fmtMoney, todayISO } from "@/lib/format";
import { can } from "@/lib/permissions";
import { getControls, istDayOf } from "@/lib/controls";
import { projectForSalesOrder } from "@/lib/projectGate";
import { checkCredit, CreditLimitError, enforceCreditLimit, type CreditGateResult } from "@/lib/creditExposure";
import { notifyUsers } from "@/lib/notify";
import { releaseFor } from "@/lib/reservations";
import { diffFields } from "@/lib/auditTrail";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { markDealsWonForQuotation } from "./crm";
import { itemGstMap, linesOf, r2, r3, resolveGstRate, sumQtyByItem } from "./helpers";
import { lineAmount, type DocCharges } from "@/lib/salesPricing";
import { chargeColumns, lineDiscountPct, parsePricing, resolveShipTo, termsFor } from "./salesPricing";

/* ───────────────────────── shared rules (also used by the pages) ───────────────────────── */

/** Quotation statuses that are still a live offer (expiry applies to them). */
export const OPEN_QUOTATION_STATUSES = ["DRAFT", "SENT", "APPROVED"] as const;
/** Statuses a quotation may be revised from (a draft is edited in place instead). */
export const REVISABLE_QUOTATION_STATUSES = ["SENT", "APPROVED", "REJECTED"] as const;
/** Sales-order statuses POST /sales-orders/:id/close accepts. */
export const CLOSABLE_SO_STATUSES = ["CONFIRMED", "PROCESSING", "DISPATCHED"] as const;

export const QUOTATION_STATUS_LABEL: Record<string, string> = {
  DRAFT: "draft",
  SENT: "sent",
  APPROVED: "approved by the customer",
  REJECTED: "rejected",
  CONVERTED: "converted",
  SUPERSEDED: "superseded",
  EXPIRED: "expired",
};

type Validity = { validTill: Date | string | null; customerApprovedOn?: Date | string | null; status?: string };

const dayOf = (d: Date | string | null | undefined): string | null => (d ? istDayOf(d) : null);

/**
 * True when the validity has lapsed: validTill (IST day) is before `today`, unless the customer's
 * approval was recorded on or before validTill. No validTill = never expires. A legacy APPROVED
 * quotation (approved before round 3, so no customerApprovedOn) counts as accepted in time: every
 * approval recorded since stores its date, so only older rows lack it.
 */
export function isQuotationExpired(q: Validity, today: string = todayISO()): boolean {
  const until = dayOf(q.validTill);
  if (!until || until >= today) return false;
  const approved = dayOf(q.customerApprovedOn ?? null);
  if (!approved && q.status === "APPROVED") return false;
  return !(approved && approved <= until);
}

/** Status to show: EXPIRED for an open quotation past its validity, else the stored status. */
export function quotationDisplayStatus(q: Validity & { status: string }, today: string = todayISO()): string {
  if ((OPEN_QUOTATION_STATUSES as readonly string[]).includes(q.status) && isQuotationExpired(q, today)) return "EXPIRED";
  return q.status;
}

/** Days of validity left (negative once expired); null without validTill. */
export function quotationDaysLeft(validTill: Date | string | null | undefined, today: string = todayISO()): number | null {
  const until = dayOf(validTill);
  if (!until) return null;
  return Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** "QTN-26-00005-R2" → "QTN-26-00005": the number of revision 0. */
export function quotationRootNumber(q: { number: string; revisionNo: number }): string {
  return q.revisionNo > 0 ? q.number.replace(/-R\d+$/, "") : q.number;
}

/** Number of revision `n` of a quotation chain. */
export function quotationRevisionNumber(root: string, n: number): string {
  return `${root}-R${n}`;
}

/** "Rev 2" (empty for the original). */
export function revisionLabel(revisionNo: number | null | undefined): string {
  return revisionNo && revisionNo > 0 ? `Rev ${revisionNo}` : "";
}

/** A confirmed / processing order whose promised delivery date has passed. */
export function isDeliveryOverdue(so: { status: string; deliveryDate: Date | string | null }, today: string = todayISO()): boolean {
  const due = dayOf(so.deliveryDate);
  return !!due && due < today && ["CONFIRMED", "PROCESSING"].includes(so.status);
}

/* ───────────────────────── input parsing ───────────────────────── */

const FIELD_LABEL: Record<string, string> = {
  partyId: "Customer",
  date: "Date",
  validTill: "Valid till",
  notes: "Notes",
  salespersonId: "Salesperson",
  customerPoNo: "Customer PO no.",
  customerPoDate: "Customer PO date",
  deliveryDate: "Delivery date",
  approvedOn: "Approved on",
  customerRef: "Customer reference",
  reason: "Reason",
  creditOverrideReason: "Credit override reason",
  asDraft: "Save as draft",
};

const text = (max: number) =>
  z.union([z.string(), z.number(), z.null()]).optional()
    .transform((v) => (v === undefined ? undefined : v === null ? null : String(v).trim() || null))
    .refine((v) => v === undefined || v === null || v.length <= max, { message: `must be at most ${max} characters` });

const dateField = z.union([z.string(), z.date(), z.null()]).optional()
  .transform((v): Date | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    if (v instanceof Date) return v;
    const s = v.trim();
    if (!s) return null;
    // A bare day is the house date-only form: UTC midnight of that (IST) calendar day.
    return new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : s);
  })
  .refine((v) => v === undefined || v === null || !Number.isNaN(v.getTime()), { message: "is not a valid date" });

const idField = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, { message: "is not a valid id" });

const flag = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => v === true || v === 1 || v === "1" || v === "true" || v === "on" || v === "yes");

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const res = schema.safeParse(input);
  if (res.success) return res.data;
  const first = res.error.issues[0];
  const key = first?.path?.[0];
  const where = key !== undefined ? `${FIELD_LABEL[String(key)] ?? String(key)}: ` : "";
  throw new HttpError(`${where}${first?.message ?? "invalid value"}`, 400);
}

const quotationHeaderSchema = z.object({ validTill: dateField, salespersonId: idField });
const quotationEditSchema = z.object({
  partyId: idField,
  date: dateField,
  validTill: dateField,
  notes: text(2000),
  salespersonId: idField,
});
const reviseSchema = z.object({
  date: dateField,
  validTill: dateField,
  notes: text(2000),
  salespersonId: idField,
  asDraft: flag,
});
const approveSchema = z.object({ approvedOn: dateField, customerRef: text(120) });
const reasonSchema = z.object({ reason: text(500) });
const soHeaderSchema = z.object({
  customerPoNo: text(60),
  customerPoDate: dateField,
  deliveryDate: dateField,
  salespersonId: idField,
});
const convertSchema = z.object({
  customerPoNo: text(60),
  customerPoDate: dateField,
  deliveryDate: dateField,
  creditOverrideReason: text(500),
});
const confirmSchema = z.object({ creditOverrideReason: text(500) });
const invoiceHeaderSchema = z.object({ salespersonId: idField, customerPoNo: text(60) });

/* ───────────────────────── small helpers ───────────────────────── */

const MIN_REASON = 3;

function requireReason(reason: string | null | undefined, what: string): string {
  const r = (reason ?? "").trim();
  if (r.length < MIN_REASON) throw new HttpError(`Give a reason for ${what} (at least ${MIN_REASON} characters)`, 422);
  return r;
}

/** The session user's id when that User row exists (FK-safe for CRM notes); else null. */
async function existingUserId(db: DbClient, id: number): Promise<number | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const u = await db.user.findUnique({ where: { id }, select: { id: true } });
  return u ? u.id : null;
}

/**
 * The salesperson to store: an explicit id must be an active internal user (422 otherwise);
 * blank / not given falls back (party's or order's salesperson). An explicit id equal to the
 * fallback or to one of `carried` (the salesperson the source document already holds, e.g. the
 * order's on an invoice prefilled from it) is kept as it is, even if that user was deactivated
 * since — re-saving a prefilled form must not fail on a value the user never chose.
 */
async function resolveSalesperson(
  db: DbClient,
  explicit: number | null | undefined,
  fallback: number | null,
  carried: readonly (number | null | undefined)[] = [],
): Promise<number | null> {
  if (explicit === undefined || explicit === null) return fallback;
  if (explicit === fallback || carried.includes(explicit)) return explicit;
  const u = await db.user.findFirst({ where: { id: explicit, isActive: true, role: { not: "VENDOR" } }, select: { id: true } });
  if (!u) throw new HttpError("Salesperson must be an active internal user", 422);
  return u.id;
}

type CustomerRow = { id: number; name: string; type: string; isActive: boolean; salespersonId: number | null; creditLimit: Prisma.Decimal | null };

async function customerOf(db: DbClient, partyId: number, missingMessage: string, verb: string): Promise<CustomerRow> {
  const party = await db.party.findUnique({
    where: { id: partyId },
    select: { id: true, name: true, type: true, isActive: true, salespersonId: true, creditLimit: true },
  });
  if (!party || party.type === "SUPPLIER") throw new HttpError(missingMessage, 400);
  if (!party.isActive) throw new HttpError(`${party.name} is inactive — reactivate the customer before ${verb}`, 422);
  return party;
}

function assertValidity(date: Date, validTill: Date | null | undefined): void {
  if (!validTill) return;
  const from = istDayOf(date);
  const until = istDayOf(validTill);
  if (from && until && until < from) throw new HttpError("Valid till can't be before the quotation date", 422);
}

function assertDeliveryDate(date: Date, deliveryDate: Date | null | undefined): void {
  if (!deliveryDate) return;
  const from = istDayOf(date);
  const due = istDayOf(deliveryDate);
  if (from && due && due < from) throw new HttpError("The delivery date can't be before the order date", 422);
}

type ParsedQuoteLine = { itemId: number | null; description: string; qty: number; rate: number; rawGst: unknown; discountPct: number };

/** Quotation lines exactly as createDoc("quotations") always parsed them (free text allowed), plus the line discount %. */
function parseQuotationLines(body: Record<string, unknown>): ParsedQuoteLine[] {
  return linesOf(body)
    .map((l, index) => ({
      itemId: posInt(l.itemId),
      description: optionalStr(l.description) ?? "",
      qty: num(l.qty),
      rate: num(l.rate),
      rawGst: l.gstRate,
      discountPct: lineDiscountPct(l.discountPct, index) ?? 0,
    }))
    .filter((l) => l.qty > 0 && l.rate >= 0 && (l.itemId || l.description));
}

/**
 * GST-priced quotation lines and header totals (the GST rate each line is priced at is stored).
 * Round 6: line amount = qty × rate × (1 − discount %); freight / packing taxed at their own rate.
 */
async function priceQuotation(db: DbClient, partyId: number, parsed: ParsedQuoteLine[], discount: number, charges?: DocCharges) {
  const rates = await itemGstMap(parsed.map((l) => l.itemId), db);
  const gstRates = parsed.map((l) => resolveGstRate(l.rawGst, l.itemId, rates));
  const lines = parsed.map((l, i) => ({
    itemId: l.itemId,
    description: l.description,
    qty: r3(l.qty),
    rate: r2(l.rate),
    gstRate: gstRates[i],
    discountPct: l.discountPct,
    amount: lineAmount(r3(l.qty), r2(l.rate), l.discountPct),
  }));
  const t = await computeTotals(partyId, lines.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), discount, db, { charges });
  return { t, lines };
}

const QUOTE_AUDIT_KEYS = [
  "partyId", "date", "validTill", "notes", "salespersonId", "subtotal", "discount", "freight", "packing", "cgst", "sgst", "igst", "total", "terms",
] as const;

function statusWord(status: string): string {
  return QUOTATION_STATUS_LABEL[status] ?? status.toLowerCase();
}

async function newerRevision(db: DbClient, quotationId: number): Promise<{ id: number; number: string } | null> {
  return db.quotation.findFirst({ where: { supersedesId: quotationId }, select: { id: true, number: true } });
}

/** Admins / managers (except the actor) hear about every credit override. */
async function notifyCreditOverride(
  db: DbClient,
  so: { id: number; number: string },
  gate: CreditGateResult,
  user: SessionUser,
  link = `/sales-orders/${so.id}`,
): Promise<void> {
  if (!gate.override) return;
  const managers = await db.user.findMany({
    where: { isActive: true, role: { in: ["ADMIN", "MANAGER"] }, id: { not: user.id } },
    select: { id: true },
  });
  await notifyUsers(managers.map((m) => m.id), {
    type: "APPROVAL",
    title: `Credit limit overridden on ${so.number}`,
    body: `${gate.check.partyName}: ${fmtMoney(gate.check.excess)} over the ${fmtMoney(gate.check.limit)} limit — ${user.name || user.email}: ${gate.override.reason}`,
    link,
  }, db);
}

/**
 * Round 6: the credit-limit gate on a direct invoice (one not raised against a sales order, whose
 * value the order's confirmation already checked). Same rules as confirming an order
 * (enforceCreditLimit): over the limit → 409 CREDIT_LIMIT, or an override reason from a user with
 * the Credit override right. Runs inside the invoice's transaction, before the invoice is written.
 */
export async function directInvoiceCreditGate(
  tx: DbClient,
  partyId: number,
  invoiceTotal: number,
  overrideReason: string | null | undefined,
  user: SessionUser,
): Promise<CreditGateResult> {
  return enforceCreditLimit(tx, { party: partyId, orderTotal: invoiceTotal, overrideReason, user, docLabel: "this invoice" });
}

/** Audit + notify a credit override recorded on a direct invoice (the invoice has no override columns). */
export async function recordInvoiceCreditOverride(
  tx: DbClient,
  invoice: { id: number; number: string },
  gate: CreditGateResult,
  user: SessionUser,
): Promise<void> {
  if (!gate.override) return;
  await audit(user.email, "CREDIT_OVERRIDE", "SalesInvoice", invoice.id, tx, { userId: user.id, details: creditAuditDetails(gate) });
  await notifyCreditOverride(tx, invoice, gate, user, `/invoices/${invoice.id}`);
}

function creditAuditDetails(gate: CreditGateResult): Record<string, unknown> {
  const c = gate.check;
  return {
    party: c.partyName,
    limit: c.limit,
    receivable: c.receivable,
    openOrderValue: c.openOrderValue,
    exposure: c.exposure,
    orderTotal: c.orderTotal,
    excess: c.excess,
    reason: gate.override?.reason ?? null,
  };
}

function overrideData(gate: CreditGateResult) {
  return gate.override
    ? { creditOverrideReason: gate.override.reason, creditOverrideById: gate.override.byId, creditOverrideAt: gate.override.at }
    : {};
}

/* ───────────────────────── auto-created project ───────────────────────── */

type AutoProject = { project?: { id: number; code: string; existing?: boolean }; warnings?: string[] };

/**
 * With Company.autoCreateProjectOnSo on: after the confirm / convert commit, create the order's project
 * through round-2 pm createProject when it has none yet. A failure never undoes the confirmation; it
 * is returned as a warning (and audited).
 */
async function autoCreateProject(so: { id: number; number: string; partyId: number; partyName: string }, user: SessionUser): Promise<AutoProject> {
  // The order is already committed: nothing here may turn the response into an error.
  let enabled = false;
  try {
    enabled = (await getControls()).autoCreateProjectOnSo;
  } catch (err) {
    console.error("[salesFlow] could not read the workflow controls:", err);
  }
  if (!enabled) return {};
  let warning: string;
  try {
    const existing = await projectForSalesOrder(so.id);
    if (existing) return { project: { id: existing.id, code: existing.code, existing: true } };
    const { createProject } = await import("./pm");
    const name = `${so.number} — ${so.partyName}`.slice(0, 160);
    const res = await createProject({ name, salesOrderId: so.id, partyId: so.partyId }, user);
    const body = (await res.json().catch(() => ({}))) as { id?: unknown; code?: unknown; error?: unknown };
    if (res.ok && posInt(body.id)) return { project: { id: Number(body.id), code: String(body.code ?? "") } };
    warning = String(body.error ?? `project creation answered ${res.status}`);
  } catch (err) {
    if (err instanceof HttpError) warning = err.message;
    else {
      console.error("[salesFlow] auto project failed:", err);
      warning = "unexpected error";
    }
  }
  const text = `${so.number} is confirmed, but its project could not be created automatically (${warning}) — create it from Projects`;
  await audit(user.email, "AUTO_PROJECT_FAILED", "SalesOrder", so.id, prisma, { userId: user.id, details: { error: warning } }).catch(() => undefined);
  return { warnings: [text] };
}

/* ───────────────────────── quotations ───────────────────────── */

/** createDoc("quotations"): unchanged payload; adds the active-customer, validity, status, salesperson and creator rules. */
export async function createQuotation(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const partyId = posInt(body.partyId);
  const date = dateOf(body.date);
  if (!partyId) return bad("Select a customer");
  const parsed = parseQuotationLines(body);
  if (!parsed.length) return bad("Add at least one valid line");
  const discount = Math.max(0, num(body.discount));
  const h = parseInput(quotationHeaderSchema, body);
  // Round 6: freight / packing with their GST rate, and the offer terms (default: Company.quotationTerms).
  const pricing = parsePricing(body);
  const charges = chargeColumns(pricing);

  const doc = await prisma.$transaction(async (tx) => {
    const party = await customerOf(tx, partyId, "Select a customer for quotation", "quoting");
    const validTill = h.validTill ?? null;
    assertValidity(date, validTill);
    const controls = await getControls(tx);
    const status: DocStatus = controls.requireQuotationApproval ? "DRAFT" : "SENT";
    const salespersonId = await resolveSalesperson(tx, h.salespersonId, party.salespersonId);
    const { t, lines } = await priceQuotation(tx, partyId, parsed, discount, charges);
    const terms = await termsFor(tx, pricing.terms, "quotationTerms");
    const number = await allocateDocNumber("QTN", tx, {
      manual: body.number, role: user.role,
      exists: async (n) => !!(await tx.quotation.findUnique({ where: { number: n }, select: { id: true } })),
    });
    const created = await tx.quotation.create({
      data: {
        number,
        date,
        validTill,
        partyId,
        status,
        sentAt: status === "SENT" ? new Date() : null,
        subtotal: t.subtotal,
        cgst: t.cgst,
        sgst: t.sgst,
        igst: t.igst,
        discount: t.discount,
        ...charges,
        total: t.total,
        notes: optionalStr(body.notes),
        terms,
        salespersonId,
        createdById: user.id,
        // Persist the GST rate each line was priced at; converting must not re-derive a changed item rate.
        lines: { create: lines },
      },
    });
    await audit(user.email, "CREATE", "Quotation", created.id, tx, {
      userId: user.id,
      details: { number, status, total: t.total, partyId, validTill: validTill ? istDayOf(validTill) : null },
    });
    return created;
  });
  return ok({ id: doc.id, number: doc.number, status: doc.status });
}

/** PUT /quotations/:id — edit a DRAFT (header fields; `lines` replaces every line). */
export async function updateQuotation(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const h = parseInput(quotationEditSchema, body);
  const replaceLines = Array.isArray(body.lines);
  const parsed = replaceLines ? parseQuotationLines(body) : null;
  if (parsed && !parsed.length) return bad("Add at least one valid line");
  if (h.partyId === null) return bad("Select a customer");
  const pricing = parsePricing(body);

  await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });
    if (!q) throw new HttpError("Quotation not found", 404);
    if (q.status !== "DRAFT") {
      const hint = (REVISABLE_QUOTATION_STATUSES as readonly string[]).includes(q.status) ? " — revise it to change the offer" : "";
      throw new HttpError(`Quotation ${q.number} is ${statusWord(q.status)}; only a draft can be edited${hint}`, 409);
    }
    const partyId = h.partyId ?? q.partyId;
    const party = partyId !== q.partyId
      ? await customerOf(tx, partyId, "Select a customer for quotation", "quoting")
      : await tx.party.findUnique({ where: { id: partyId }, select: { salespersonId: true } });
    const date = h.date ?? q.date;
    const validTill = h.validTill === undefined ? q.validTill : h.validTill;
    assertValidity(date, validTill);
    const discount = body.discount !== undefined ? Math.max(0, num(body.discount)) : Number(q.discount);
    const source: ParsedQuoteLine[] = parsed ?? q.lines.map((l) => ({
      itemId: l.itemId, description: l.description, qty: Number(l.qty), rate: Number(l.rate), rawGst: Number(l.gstRate), discountPct: Number(l.discountPct),
    }));
    // Round 6: charges and terms not given keep the draft's.
    const charges = chargeColumns(pricing, q);
    const { t, lines } = await priceQuotation(tx, partyId, source, discount, charges);
    const salespersonId = h.salespersonId === undefined
      ? q.salespersonId
      : await resolveSalesperson(tx, h.salespersonId, party?.salespersonId ?? null, [q.salespersonId]);
    const after = {
      partyId,
      date,
      validTill,
      notes: h.notes === undefined ? q.notes : h.notes,
      salespersonId,
      subtotal: t.subtotal,
      discount: t.discount,
      ...charges,
      cgst: t.cgst,
      sgst: t.sgst,
      igst: t.igst,
      total: t.total,
      terms: pricing.terms === undefined ? q.terms : pricing.terms,
    };
    const claim = await tx.quotation.updateMany({ where: { id, status: "DRAFT" }, data: after });
    if (claim.count !== 1) throw new HttpError("The quotation changed while you were editing it — refresh and try again", 409);
    if (parsed) {
      await tx.quotationLine.deleteMany({ where: { quotationId: id } });
      await tx.quotationLine.createMany({ data: lines.map((l) => ({ quotationId: id, ...l })) });
    }
    const changes = diffFields(q, after, QUOTE_AUDIT_KEYS);
    await audit(user.email, "UPDATE", "Quotation", id, tx, {
      userId: user.id,
      details: parsed ? { ...changes, lines: { from: q.lines.length, to: lines.length } } : changes,
    });
  });
  return ok({ id });
}

/** POST /quotations/:id/send|approve|reject|revise. */
export async function quotationAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  switch (action) {
    case "send":
      return sendQuotation(id, user);
    case "approve":
      return approveQuotation(id, body, user);
    case "reject":
      return rejectQuotation(id, body, user);
    case "revise":
      return reviseQuotation(id, body, user);
    default:
      return bad(`Unknown action: /quotations/${id}/${action}`, 404);
  }
}

async function sendQuotation(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id }, include: { party: { select: { name: true, isActive: true } } } });
    if (!q) throw new HttpError("Quotation not found", 404);
    if (q.status !== "DRAFT") throw new HttpError(`Quotation ${q.number} is ${statusWord(q.status)} — only a draft can be sent`, 409);
    if (!q.party.isActive) throw new HttpError(`${q.party.name} is inactive — reactivate the customer before sending`, 422);
    if (isQuotationExpired(q)) {
      throw new HttpError(`Quotation ${q.number} was valid till ${fmtDate(q.validTill)} — change "Valid till" before sending it`, 409);
    }
    const claim = await tx.quotation.updateMany({ where: { id, status: "DRAFT" }, data: { status: "SENT", sentAt: new Date() } });
    if (claim.count !== 1) throw new HttpError("The quotation changed — refresh and try again", 409);
    await audit(user.email, "SEND", "Quotation", id, tx, { userId: user.id, details: { from: "DRAFT", to: "SENT" } });
  });
  return ok({ id, status: "SENT" });
}

async function approveQuotation(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const h = parseInput(approveSchema, body);
  const approvedOn = h.approvedOn ?? businessDay();
  const approvedDay = istDayOf(approvedOn)!;
  const today = todayISO();
  if (approvedDay > today) return bad("The customer's approval date can't be in the future", 422);
  const approvedDate = new Date(`${approvedDay}T00:00:00.000Z`);

  await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id } });
    if (!q) throw new HttpError("Quotation not found", 404);
    if (q.status !== "SENT") {
      const hint = q.status === "DRAFT" ? " — send it to the customer first" : "";
      throw new HttpError(`Quotation ${q.number} is ${statusWord(q.status)}; only a sent quotation can be approved${hint}`, 409);
    }
    const quotedDay = istDayOf(q.date);
    if (quotedDay && approvedDay < quotedDay) throw new HttpError("The customer's approval date can't be before the quotation date", 422);
    const until = dayOf(q.validTill);
    if (until && approvedDay > until) {
      throw new HttpError(`Quotation ${q.number} expired on ${fmtDate(q.validTill)} — revise it with a new validity before recording the customer's approval`, 409);
    }
    const claim = await tx.quotation.updateMany({
      where: { id, status: "SENT" },
      data: { status: "APPROVED", customerApprovedOn: approvedDate, customerRef: h.customerRef ?? null, approvalRecordedById: user.id },
    });
    if (claim.count !== 1) throw new HttpError("The quotation changed — refresh and try again", 409);
    await audit(user.email, "APPROVE", "Quotation", id, tx, {
      userId: user.id,
      details: { from: "SENT", to: "APPROVED", approvedOn: approvedDay, customerRef: h.customerRef ?? null },
    });
  });
  return ok({ id, status: "APPROVED" });
}

async function rejectQuotation(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const reason = requireReason(parseInput(reasonSchema, body).reason, "rejecting the quotation");
  await prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id }, select: { id: true, number: true, status: true } });
    if (!q) throw new HttpError("Quotation not found", 404);
    if (!(OPEN_QUOTATION_STATUSES as readonly string[]).includes(q.status)) {
      throw new HttpError(`Quotation ${q.number} is ${statusWord(q.status)} — it can't be rejected`, 409);
    }
    const claim = await tx.quotation.updateMany({ where: { id, status: q.status }, data: { status: "REJECTED", rejectReason: reason } });
    if (claim.count !== 1) throw new HttpError("The quotation changed — refresh and try again", 409);
    await audit(user.email, "REJECT", "Quotation", id, tx, { userId: user.id, details: { from: q.status, to: "REJECTED", reason } });
  });
  return ok({ id, status: "REJECTED" });
}

/**
 * POST /quotations/:id/revise: the next revision "<root>-R<n>" (revisionNo + 1, supersedesId) — a copy,
 * or with `lines` / `validTill` / `date` / `notes` / `discount` / `salespersonId` changes. It is a
 * DRAFT under requireQuotationApproval (or with asDraft), else SENT like a new quotation. The old
 * quotation becomes SUPERSEDED and CRM deals quoting it follow the new revision. Without `validTill`
 * the revision keeps the same validity period from its new date.
 */
async function reviseQuotation(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const h = parseInput(reviseSchema, body);
  const parsed = Array.isArray(body.lines) ? parseQuotationLines(body) : null;
  if (parsed && !parsed.length) return bad("Add at least one valid line");
  const pricing = parsePricing(body);

  const created = await prisma.$transaction(async (tx) => {
    const old = await tx.quotation.findUnique({
      where: { id },
      include: { lines: { orderBy: { id: "asc" } }, salesOrder: { select: { number: true } } },
    });
    if (!old) throw new HttpError("Quotation not found", 404);
    if (old.status === "DRAFT") throw new HttpError(`Quotation ${old.number} is still a draft — edit it instead of revising it`, 409);
    if (old.status === "CONVERTED") {
      throw new HttpError(`Quotation ${old.number} is already converted${old.salesOrder ? ` into ${old.salesOrder.number}` : ""} — it can't be revised`, 409);
    }
    if (old.status === "SUPERSEDED") {
      const newer = await newerRevision(tx, old.id);
      throw new HttpError(`Quotation ${old.number} was already revised${newer ? ` as ${newer.number}` : ""} — revise the latest revision`, 409);
    }
    if (!(REVISABLE_QUOTATION_STATUSES as readonly string[]).includes(old.status)) {
      throw new HttpError(`Quotation ${old.number} is ${statusWord(old.status)} — it can't be revised`, 409);
    }
    const party = await customerOf(tx, old.partyId, "Select a customer for quotation", "revising the quotation");
    const claim = await tx.quotation.updateMany({ where: { id, status: old.status }, data: { status: "SUPERSEDED" } });
    if (claim.count !== 1) throw new HttpError("The quotation changed — refresh and try again", 409);

    const date = h.date ?? businessDay();
    let validTill: Date | null;
    if (h.validTill !== undefined) validTill = h.validTill;
    else if (old.validTill) {
      const from = istDayOf(old.date)!;
      const until = istDayOf(old.validTill)!;
      const days = Math.max(0, Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000));
      validTill = new Date(Date.parse(`${istDayOf(date)}T00:00:00Z`) + days * 86_400_000);
    } else validTill = null;
    assertValidity(date, validTill);

    const discount = body.discount !== undefined ? Math.max(0, num(body.discount)) : Number(old.discount);
    const source: ParsedQuoteLine[] = parsed ?? old.lines.map((l) => ({
      itemId: l.itemId, description: l.description, qty: Number(l.qty), rate: Number(l.rate), rawGst: Number(l.gstRate), discountPct: Number(l.discountPct),
    }));
    // Round 6: charges and terms not given are copied from the revised offer.
    const charges = chargeColumns(pricing, old);
    const { t, lines } = await priceQuotation(tx, old.partyId, source, discount, charges);
    const salespersonId = h.salespersonId === undefined
      ? old.salespersonId
      : await resolveSalesperson(tx, h.salespersonId, party.salespersonId, [old.salespersonId]);
    const controls = await getControls(tx);
    const status: DocStatus = controls.requireQuotationApproval || h.asDraft ? "DRAFT" : "SENT";
    const revisionNo = old.revisionNo + 1;
    const number = quotationRevisionNumber(quotationRootNumber(old), revisionNo);
    if (await tx.quotation.findUnique({ where: { number }, select: { id: true } })) {
      throw new HttpError(`Quotation ${number} already exists — refresh and revise the latest revision`, 409);
    }
    const row = await tx.quotation.create({
      data: {
        number,
        date,
        validTill,
        partyId: old.partyId,
        status,
        sentAt: status === "SENT" ? new Date() : null,
        subtotal: t.subtotal,
        cgst: t.cgst,
        sgst: t.sgst,
        igst: t.igst,
        discount: t.discount,
        ...charges,
        total: t.total,
        notes: h.notes === undefined ? old.notes : h.notes,
        terms: pricing.terms === undefined ? old.terms : pricing.terms,
        revisionNo,
        supersedesId: old.id,
        salespersonId,
        createdById: user.id,
        lines: { create: lines },
      },
    });

    // CRM: a deal quoting the old revision now quotes the new one.
    const deals = await tx.deal.findMany({ where: { quotationId: old.id }, select: { id: true, partyId: true } });
    if (deals.length) {
      await tx.deal.updateMany({ where: { quotationId: old.id }, data: { quotationId: row.id } });
      const actorId = await existingUserId(tx, user.id);
      for (const d of deals) {
        await tx.crmActivity.create({
          data: { type: "NOTE", subject: `Quotation ${old.number} revised → ${row.number}`, dealId: d.id, partyId: d.partyId, userId: actorId },
        });
      }
    }
    await audit(user.email, "REVISE", "Quotation", old.id, tx, {
      userId: user.id,
      details: { from: old.status, to: "SUPERSEDED", revision: row.number, total: { from: Number(old.total), to: t.total } },
    });
    await audit(user.email, "CREATE", "Quotation", row.id, tx, {
      userId: user.id,
      details: { number: row.number, status, revisionOf: old.number, revisionNo, total: t.total },
    });
    return row;
  });
  return ok({ id: created.id, number: created.number, status: created.status, supersededId: id });
}

/* ───────────────────────── convert / confirm (runAction delegates) ───────────────────────── */

/** POST /quotations/:id/convert → a CONFIRMED sales order (body optional: customerPoNo/Date, deliveryDate, creditOverrideReason). */
export async function convertQuotation(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const h = parseInput(convertSchema, body);
  let result: { id: number; number: string; partyId: number; partyName: string };
  try {
    result = await prisma.$transaction(async (tx) => {
      const q = await tx.quotation.findUnique({
        where: { id },
        include: { lines: true, party: { select: { id: true, name: true, isActive: true, creditLimit: true } } },
      });
      if (!q) throw new HttpError("Quotation not found", 404);
      if (q.status === "CONVERTED" || q.status === "REJECTED") {
        throw new HttpError("Quotation is not convertible", 409);
      }
      if (q.status === "SUPERSEDED") {
        const newer = await newerRevision(tx, q.id);
        throw new HttpError(`Quotation ${q.number} was revised${newer ? ` as ${newer.number}` : ""} — convert the latest revision`, 409);
      }
      const controls = await getControls(tx);
      if (controls.requireQuotationApproval && q.status !== "APPROVED") {
        throw new HttpError(`Company policy: record the customer's approval of ${q.number} before converting it (it is ${statusWord(q.status)})`, 409);
      }
      if (isQuotationExpired(q)) {
        throw new HttpError(`Quotation ${q.number} expired on ${fmtDate(q.validTill)} — revise it with a new validity before converting`, 409);
      }
      const claim = await tx.quotation.updateMany({
        where: { id, status: { notIn: ["CONVERTED", "REJECTED", "SUPERSEDED"] } },
        data: { status: "CONVERTED" },
      });
      if (claim.count !== 1) throw new HttpError("Quotation already converted", 409);

      // A sales order line requires an Item master link; refuse rather than
      // silently dropping free-text quotation lines from the converted order.
      if (!q.lines.length) throw new HttpError("Quotation has no lines to convert", 422);
      const missingItem = q.lines.find((l) => !l.itemId);
      if (missingItem) {
        throw new HttpError(
          `Quotation line "${missingItem.description}" has no item linked; link an item before converting to a sales order`,
          422,
        );
      }
      if (!q.party.isActive) throw new HttpError(`${q.party.name} is inactive — reactivate the customer before converting`, 422);
      const lines = q.lines.map((l) => ({
        itemId: l.itemId as number,
        description: l.description,
        qty: Number(l.qty),
        rate: Number(l.rate),
        // Use the GST rate stored on the quotation line, not the current item master.
        gstRate: Number(l.gstRate),
        // Round 6: the line discount goes with the line (amount is already net of it).
        discountPct: Number(l.discountPct),
        amount: Number(l.amount),
      }));
      // Round 6: the offer's header discount, freight and packing carry onto the order.
      const charges = chargeColumns({}, q);
      const t = await computeTotals(q.partyId, lines.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), Number(q.discount), tx, { charges });
      const terms = await termsFor(tx, undefined, "salesOrderTerms", q.terms);
      const date = businessDay();
      assertDeliveryDate(date, h.deliveryDate);
      const gate = await enforceCreditLimit(tx, {
        party: q.party,
        orderTotal: t.total,
        overrideReason: h.creditOverrideReason,
        user,
        docLabel: `this order from ${q.number}`,
      });
      const number = await nextNumber("SO", tx);
      const created = await tx.salesOrder.create({
        data: {
          number,
          date,
          partyId: q.partyId,
          quotationId: q.id,
          status: "CONFIRMED",
          subtotal: r2(t.subtotal - t.discount),
          discount: t.discount,
          ...charges,
          cgst: t.cgst,
          sgst: t.sgst,
          igst: t.igst,
          total: t.total,
          terms,
          salespersonId: q.salespersonId,
          customerPoNo: h.customerPoNo ?? q.customerRef ?? null,
          // The approval date is the date of the customer's reference, so it only goes with that
          // reference — never with a different PO number given at conversion.
          customerPoDate: h.customerPoDate ?? (!h.customerPoNo && q.customerRef ? q.customerApprovedOn : null),
          deliveryDate: h.deliveryDate ?? null,
          ...overrideData(gate),
          lines: { create: lines },
        },
      });
      // One row for the event: the audit trail shows "Quotation->SalesOrder" rows on the sales order
      // and, through SalesOrder.quotationId, on the quotation as well.
      await audit(user.email, "CONVERT", "Quotation->SalesOrder", created.id, tx, {
        userId: user.id,
        details: { quotation: q.number, quotationId: q.id, from: q.status, to: "CONVERTED", salesOrder: number, total: t.total },
      });
      if (gate.override) {
        await audit(user.email, "CREDIT_OVERRIDE", "SalesOrder", created.id, tx, { userId: user.id, details: creditAuditDetails(gate) });
        await notifyCreditOverride(tx, created, gate, user);
      }
      // CRM: a deal quoted with this quotation is won once the customer orders.
      await markDealsWonForQuotation(q.id, tx, user.id);
      return { id: created.id, number: created.number, partyId: q.partyId, partyName: q.party.name };
    });
  } catch (err) {
    if (err instanceof CreditLimitError) return ok(err.payload, 409);
    throw err;
  }
  const project = await autoCreateProject(result, user);
  return ok({ id: result.id, number: result.number, ...project });
}

/** POST /sales-orders/:id/confirm: DRAFT → CONFIRMED behind the credit gate (body: creditOverrideReason). */
export async function confirmSalesOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const h = parseInput(confirmSchema, body);
  let result: { id: number; number: string; partyId: number; partyName: string };
  try {
    result = await prisma.$transaction(async (tx) => {
      const so = await tx.salesOrder.findUnique({
        where: { id },
        select: { id: true, number: true, status: true, partyId: true, total: true, party: { select: { id: true, name: true, creditLimit: true } } },
      });
      if (!so) throw new HttpError("Sales order not found", 404);
      if (so.status !== "DRAFT") throw new HttpError(`Cannot confirm a ${so.status} sales order`, 409);
      const gate = await enforceCreditLimit(tx, {
        party: so.party,
        orderTotal: Number(so.total),
        excludeSoId: so.id,
        overrideReason: h.creditOverrideReason,
        user,
        docLabel: so.number,
      });
      const claim = await tx.salesOrder.updateMany({ where: { id, status: "DRAFT" }, data: { status: "CONFIRMED", ...overrideData(gate) } });
      if (claim.count !== 1) {
        const now = await tx.salesOrder.findUnique({ where: { id }, select: { status: true } });
        throw new HttpError(`Cannot confirm a ${now?.status ?? "changed"} sales order`, 409);
      }
      await audit(user.email, "CONFIRM", "SalesOrder", id, tx, {
        userId: user.id,
        details: gate.check.unlimited
          ? { from: "DRAFT", to: "CONFIRMED" }
          : { from: "DRAFT", to: "CONFIRMED", creditLimit: gate.check.limit, exposure: gate.check.exposure, orderTotal: gate.check.orderTotal },
      });
      if (gate.override) {
        await audit(user.email, "CREDIT_OVERRIDE", "SalesOrder", id, tx, { userId: user.id, details: creditAuditDetails(gate) });
        await notifyCreditOverride(tx, so, gate, user);
      }
      return { id: so.id, number: so.number, partyId: so.partyId, partyName: so.party.name };
    });
  } catch (err) {
    if (err instanceof CreditLimitError) return ok(err.payload, 409);
    throw err;
  }
  const project = await autoCreateProject(result, user);
  return ok({ id, ...project });
}

/* ───────────────────────── sales orders ───────────────────────── */

/** createDoc("sales-orders"): unchanged payload; adds the active customer, customer PO, delivery date and salesperson. */
export async function createSalesOrder(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const lines = linesOf(body);
  const partyId = posInt(body.partyId);
  const date = dateOf(body.date);
  if (!partyId) return bad("Select a customer");
  const parsed = lines
    .map((l, index) => ({
      itemId: posInt(l.itemId),
      description: optionalStr(l.description) ?? "",
      qty: num(l.qty),
      rate: num(l.rate),
      rawGst: l.gstRate,
      discountPct: lineDiscountPct(l.discountPct, index) ?? 0,
    }))
    .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0 && l.rate >= 0);
  if (!parsed.length) return bad("Add at least one valid line");
  const discount = Math.max(0, num(body.discount));
  const h = parseInput(soHeaderSchema, body);
  assertDeliveryDate(date, h.deliveryDate);
  // Round 6: header discount, freight / packing, terms (default Company.salesOrderTerms) and ship-to.
  const pricing = parsePricing(body);
  const charges = chargeColumns(pricing);

  const doc = await prisma.$transaction(async (tx) => {
    const party = await customerOf(tx, partyId, "Select a customer for sales order", "taking an order");
    const salespersonId = await resolveSalesperson(tx, h.salespersonId, party.salespersonId);
    const shipTo = await resolveShipTo(tx, partyId, pricing.shipToAddressId);
    const rates = await itemGstMap(parsed.map((l) => l.itemId), tx);
    const ls = parsed.map((l) => ({
      itemId: l.itemId,
      description: l.description,
      qty: r3(l.qty),
      rate: r2(l.rate),
      gstRate: resolveGstRate(l.rawGst, l.itemId, rates),
      discountPct: l.discountPct,
      amount: lineAmount(r3(l.qty), r2(l.rate), l.discountPct),
    }));
    const t = await computeTotals(partyId, ls.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), discount, tx, {
      charges,
      // Place of supply: the ship-to address's state, else the customer's.
      posStateCode: shipTo?.stateCode ?? null,
    });
    const terms = await termsFor(tx, pricing.terms, "salesOrderTerms");
    const number = await allocateDocNumber("SO", tx, {
      manual: body.number, role: user.role,
      exists: async (n) => !!(await tx.salesOrder.findUnique({ where: { number: n }, select: { id: true } })),
    });
    const created = await tx.salesOrder.create({
      data: {
        number,
        date,
        partyId,
        status: "DRAFT",
        // A sales order keeps its subtotal net of the header discount (as before); the discount itself beside it.
        subtotal: r2(t.subtotal - t.discount),
        discount: t.discount,
        ...charges,
        cgst: t.cgst,
        sgst: t.sgst,
        igst: t.igst,
        total: t.total,
        notes: optionalStr(body.notes),
        terms,
        shipToAddressId: shipTo?.id ?? null,
        customerPoNo: h.customerPoNo ?? null,
        customerPoDate: h.customerPoDate ?? null,
        deliveryDate: h.deliveryDate ?? null,
        salespersonId,
        lines: { create: ls },
      },
    });
    await audit(user.email, "CREATE", "SalesOrder", created.id, tx, {
      userId: user.id,
      details: { number, total: t.total, partyId, customerPoNo: h.customerPoNo ?? null, deliveryDate: h.deliveryDate ? istDayOf(h.deliveryDate) : null },
    });
    return created;
  });
  return ok({ id: doc.id, number: doc.number });
}

/**
 * POST /sales-orders/:id/close {reason}: short-close an open order (CONFIRMED / PROCESSING /
 * DISPATCHED) → COMPLETED with closedAt and closeReason. Open back orders are cancelled and the
 * order's ACTIVE stock reservations released. Refused while a dispatch challan is still a draft.
 * Already invoiced / dispatched documents are untouched; billing of shipped goods stays possible.
 */
export async function closeSalesOrder(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const reason = requireReason(parseInput(reasonSchema, body).reason, "closing the sales order");
  const result = await prisma.$transaction(async (tx) => {
    const so = await tx.salesOrder.findUnique({
      where: { id },
      select: { id: true, number: true, status: true, closedAt: true, lines: { select: { itemId: true, qty: true, qtyDispatched: true } } },
    });
    if (!so) throw new HttpError("Sales order not found", 404);
    if (so.status === "DRAFT") throw new HttpError(`${so.number} is still a draft — confirm it first; a draft has nothing to close`, 409);
    if (!(CLOSABLE_SO_STATUSES as readonly string[]).includes(so.status)) {
      throw new HttpError(`${so.number} is ${so.closedAt ? "already closed" : so.status.toLowerCase()} — it can't be closed`, 409);
    }
    const draft = await tx.dispatchChallan.findFirst({ where: { salesOrderId: id, status: "DRAFT" }, select: { number: true } });
    if (draft) throw new HttpError(`Dispatch challan ${draft.number} is still a draft — dispatch or cancel it before closing ${so.number}`, 409);
    const closedAt = new Date();
    const claim = await tx.salesOrder.updateMany({
      where: { id, status: { in: [...CLOSABLE_SO_STATUSES] } },
      data: { status: "COMPLETED", closedAt, closeReason: reason },
    });
    if (claim.count !== 1) throw new HttpError("The sales order changed — refresh and try again", 409);

    const backOrders = await tx.backOrder.findMany({ where: { salesOrderId: id, status: "OPEN" }, select: { id: true, notes: true } });
    let backOrdersCancelled = 0;
    for (const bo of backOrders) {
      const done = await tx.backOrder.updateMany({
        where: { id: bo.id, status: "OPEN" },
        data: { status: "CANCELLED", notes: `${bo.notes ? `${bo.notes}\n` : ""}Cancelled: ${so.number} closed — ${reason}` },
      });
      backOrdersCancelled += done.count;
    }
    const activeReservations = await tx.stockReservation.count({ where: { refType: "SALES_ORDER", refId: id, status: "ACTIVE" } });
    const reservationsReleased = activeReservations ? await releaseFor(tx, "SALES_ORDER", id, `Sales order ${so.number} closed: ${reason}`) : 0;
    const undeliveredQty = r3(so.lines.reduce((s, l) => s + Math.max(0, Number(l.qty) - Number(l.qtyDispatched)), 0));
    // Invoice-first orders: goods billed but never shipped stay billed (there is no invoice cancel) —
    // the closure is allowed, but say so, so the customer gets a credit note for them.
    const dispatched = sumQtyByItem(so.lines.map((l) => ({ itemId: l.itemId, qty: Number(l.qtyDispatched) })));
    const billedLines = await tx.salesInvoiceLine.findMany({
      where: { invoice: { salesOrderId: id, status: { not: "CANCELLED" } } },
      select: { itemId: true, qty: true },
    });
    const billedNotDispatched: { itemId: number; code: string; qty: number }[] = [];
    for (const [itemId, billed] of sumQtyByItem(billedLines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })))) {
      const extra = r3(billed - (dispatched.get(itemId) ?? 0));
      if (extra <= 0.001) continue;
      const item = await tx.item.findUnique({ where: { id: itemId }, select: { code: true } });
      billedNotDispatched.push({ itemId, code: item?.code ?? `item ${itemId}`, qty: extra });
    }
    const warnings = billedNotDispatched.length
      ? [`Invoiced but never dispatched: ${billedNotDispatched.map((b) => `${b.qty} × ${b.code}`).join(", ")} — issue a credit note to the customer for what will not be delivered`]
      : [];
    await audit(user.email, "CLOSE", "SalesOrder", id, tx, {
      userId: user.id,
      details: { from: so.status, to: "COMPLETED", reason, undeliveredQty, backOrdersCancelled, reservationsReleased, billedNotDispatched },
    });
    return { backOrdersCancelled, reservationsReleased, undeliveredQty, billedNotDispatched, warnings };
  });
  return ok({ id, status: "COMPLETED", ...result });
}

/* ───────────────────────── invoices ───────────────────────── */

/**
 * createDoc("invoices") header hook (inside its transaction, before the invoice row is written):
 * - defaults salespersonId (body → the sales order's → the customer's) and customerPoNo (body → the
 *   sales order's). Optional fields, so round-2 callers (proforma, service calls, delivery challans)
 *   stay valid;
 * - for a short-closed sales order, applies assertClosedOrderBillable (bill only what was dispatched).
 */
export async function invoiceHeaderDefaults(
  tx: DbClient,
  body: Record<string, unknown>,
  partyId: number,
  salesOrderId: number | null,
): Promise<{ salespersonId: number | null; customerPoNo: string | null }> {
  const h = parseInput(invoiceHeaderSchema, body);
  const so = salesOrderId
    ? await tx.salesOrder.findUnique({ where: { id: salesOrderId }, select: { salespersonId: true, customerPoNo: true, closedAt: true } })
    : null;
  const partySalesperson = (await tx.party.findUnique({ where: { id: partyId }, select: { salespersonId: true } }))?.salespersonId ?? null;
  const fallback = so?.salespersonId ?? partySalesperson;
  const salespersonId = await resolveSalesperson(tx, h.salespersonId, fallback, [so?.salespersonId, partySalesperson]);
  if (salesOrderId && so?.closedAt) await assertClosedOrderBillable(tx, salesOrderId, linesOf(body));
  return { salespersonId, customerPoNo: h.customerPoNo ?? so?.customerPoNo ?? null };
}

/**
 * A short-closed sales order (closedAt, set by POST /sales-orders/:id/close) delivers nothing more,
 * so it can only be billed for what was dispatched against it: per item, the dispatched quantity
 * minus what non-cancelled invoices already bill (422 otherwise). `rawLines` are the invoice body
 * lines, read the way createDoc("invoices") reads them. A no-op for an order that is not closed.
 */
export async function assertClosedOrderBillable(
  tx: DbClient,
  salesOrderId: number,
  rawLines: Record<string, unknown>[],
): Promise<void> {
  const so = await tx.salesOrder.findUnique({
    where: { id: salesOrderId },
    select: { number: true, closedAt: true, lines: { select: { itemId: true, qtyDispatched: true } } },
  });
  if (!so?.closedAt) return;
  const requested = sumQtyByItem(
    rawLines
      .map((l) => ({ itemId: posInt(l.itemId), qty: num(l.qty), rate: num(l.rate) }))
      .filter((l): l is { itemId: number; qty: number; rate: number } => Boolean(l.itemId) && l.qty > 0 && l.rate >= 0),
  );
  if (!requested.size) return;
  const dispatched = sumQtyByItem(so.lines.map((l) => ({ itemId: l.itemId, qty: Number(l.qtyDispatched) })));
  const prior = await tx.salesInvoiceLine.findMany({
    where: { invoice: { salesOrderId, status: { not: "CANCELLED" } } },
    select: { itemId: true, qty: true },
  });
  const invoiced = sumQtyByItem(prior.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })));
  for (const [itemId, qty] of requested) {
    const shipped = dispatched.get(itemId) ?? 0;
    const billed = invoiced.get(itemId) ?? 0;
    if (qty > shipped - billed + 0.001) {
      const item = await tx.item.findUnique({ where: { id: itemId }, select: { code: true } });
      const left = r3(Math.max(0, shipped - billed));
      throw new HttpError(
        `Sales order ${so.number} was closed on ${fmtDate(so.closedAt)}, so ${item?.code ?? `item ${itemId}`} can only be billed for what was dispatched: ` +
          `dispatched ${r3(shipped)}, already invoiced ${r3(billed)}, requested ${r3(qty)}` +
          (left > 0 ? ` — at most ${left} more` : " — nothing more"),
        422,
      );
    }
  }
}

/* ───────────────────────── credit status (read) ───────────────────────── */

function assertMoneyAccess(user: SessionUser): void {
  if (!can(user.role, "invoices", "read")) throw new HttpError(`Your role (${user.role}) cannot see customer balances`, 403);
}

/**
 * GET /sales-orders/:id/credit — for a DRAFT, the credit check a confirm would run now; for an open
 * order, the customer's current position with this order counted at its un-invoiced value (its
 * posted invoices are already in the receivable); a completed / cancelled order adds nothing.
 * Plus the recorded override, if any.
 */
export async function salesOrderCredit(id: number, user: SessionUser): Promise<Response> {
  assertMoneyAccess(user);
  const so = await prisma.salesOrder.findUnique({
    where: { id },
    select: {
      id: true, number: true, status: true, total: true, creditOverrideReason: true, creditOverrideById: true, creditOverrideAt: true,
      party: { select: { id: true, name: true, creditLimit: true } },
      invoices: { where: { status: { in: POSTED_INVOICE_STATUSES } }, select: { total: true } },
    },
  });
  if (!so) return bad("Sales order not found", 404);
  const total = Number(so.total);
  const invoiced = r2(so.invoices.reduce((s, i) => s + Number(i.total), 0));
  const basis = so.status === "DRAFT" ? "ORDER_TOTAL" : (CLOSABLE_SO_STATUSES as readonly string[]).includes(so.status) ? "OPEN_VALUE" : "NONE";
  const counted = basis === "ORDER_TOTAL" ? total : basis === "OPEN_VALUE" ? r2(Math.max(0, total - invoiced)) : 0;
  const check = await checkCredit(prisma, so.party, counted, { excludeSoId: so.id });
  return ok({
    salesOrderId: so.id,
    status: so.status,
    basis,
    invoiced,
    ...check,
    override: so.creditOverrideAt
      ? { reason: so.creditOverrideReason, byId: so.creditOverrideById, at: so.creditOverrideAt }
      : null,
  });
}

/** GET /quotations/:id/credit — the credit check converting this quotation would run now. */
export async function quotationCredit(id: number, user: SessionUser): Promise<Response> {
  assertMoneyAccess(user);
  const q = await prisma.quotation.findUnique({
    where: { id },
    select: { id: true, status: true, total: true, party: { select: { id: true, name: true, creditLimit: true } } },
  });
  if (!q) return bad("Quotation not found", 404);
  const check = await checkCredit(prisma, q.party, Number(q.total));
  return ok({ quotationId: q.id, status: q.status, ...check });
}
