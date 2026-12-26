import { z } from "zod";
import type { Prisma, SupplierQuoteStatus } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { businessDay, fmtDate, todayISO } from "@/lib/format";
import { can } from "@/lib/permissions";
import { notifyUsers } from "@/lib/notify";
import { vendorScorecard } from "@/lib/vendorScore";
import { getControls } from "@/lib/controls";
import { createDoc } from "./documents";
import { DEFAULT_CHARGE_GST_RATE, isStandardPoGstRate } from "@/lib/purchaseOrder";
import {
  MIN_REASON_LENGTH,
  NOT_SELECTED_PREFIX,
  RFQ_ACTIVE_STATUSES,
  RFQ_OPEN_STATUSES,
  buildPoBody,
  checkAwardPicks,
  compareQuotes,
  dayKey,
  groupBySupplier,
  isManuallyRejected,
  isPreferredVendor,
  linkIndentLines,
  netRate,
  priceQuote,
  quoteStatusAfterAward,
  r2,
  r3,
  rfqAllows,
  rfqStatusPhrase,
  unawardedRequisitionLines,
  type AwardPickInput,
  type CompareLine,
  type CompareQuote,
  type Comparison,
  type PoLineInput,
  type RfqActionName,
  type RfqStatusName,
} from "@/lib/rfq";

/**
 * RFQs → supplier quotes → line-wise comparison → award → one purchase order per awarded
 * supplier, plus the vendor price list (ItemVendor). Module "rfqs"; awarding also needs
 * purchase-orders write. Every mutation runs in a transaction that starts with a status claim,
 * so two concurrent requests cannot both move the same RFQ.
 */

type Tx = Prisma.TransactionClient;

/* ───────── input helpers ───────── */

const txt = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
  .refine((v) => v.length <= max, `must be at most ${max} characters`);
const idOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : -1;
  })
  .refine((v) => v !== -1, "invalid id");
const numOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? null : Number(v)))
  .refine((v) => v === null || Number.isFinite(v), "must be a number");
const boolOpt = z.union([z.boolean(), z.literal("true"), z.literal("false"), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? undefined : v === true || v === "true"));

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid request", 422);
  }
  return res.data;
}

/** "YYYY-MM-DD" (or an ISO timestamp) → UTC midnight of that calendar day. */
function dayValue(v: string, label: string): Date | null {
  if (!v) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(v);
  const d = new Date(m ? `${m[1]}T00:00:00.000Z` : v);
  if (Number.isNaN(d.getTime())) throw new HttpError(`Invalid ${label}`, 422);
  return m ? d : new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`);
}

const nul = (s: string | null | undefined) => (s ? s : null);
const has = (body: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_SUPPLIERS = 30;
const MAX_LINES = 100;

function wholeDays(v: number | null, label: string): number | null {
  if (v === null) return null;
  if (!Number.isInteger(v) || v < 0 || v > 3650) throw new HttpError(`${label} must be a whole number of days from 0 to 3650`, 422);
  return v;
}

function money(v: number | null, label: string): number {
  if (v === null) return 0;
  if (v < 0) throw new HttpError(`${label} cannot be negative`, 422);
  if (v > 1e9) throw new HttpError(`${label} is too large`, 422);
  return r2(v);
}

function statusError(number: string, status: string, action: RfqActionName): HttpError {
  const what: Record<RfqActionName, string> = {
    edit: "be edited",
    editLines: "have its lines changed",
    send: "be sent",
    suppliers: "have its supplier list changed",
    decline: "have a supplier marked declined",
    quote: "take quotes",
    linkItem: "have its lines relinked",
    award: "be awarded",
    createPos: "raise purchase orders",
    close: "be closed",
    cancel: "be cancelled",
    delete: "be deleted",
  };
  return new HttpError(`RFQ ${number} is ${rfqStatusPhrase(status)} — it cannot ${what[action]}`, 409);
}

function requireAllowed(rfq: { number: string; status: string }, action: RfqActionName): void {
  if (!rfqAllows(rfq.status, action)) throw statusError(rfq.number, rfq.status, action);
}

/**
 * An RFQ raised from a requisition only goes out (or gets awarded) while that requisition is still
 * approved and unordered — otherwise suppliers are asked for, or sent POs for, demand that is gone.
 */
function requireLiveRequisition(
  rfq: { requisition: { number: string; status: string } | null },
  doing: string,
  status: string | null = rfq.requisition?.status ?? null,
): void {
  const req = rfq.requisition;
  if (!req || status === null || status === "APPROVED") return;
  if (status === "CANCELLED") throw new HttpError(`Requisition ${req.number} was cancelled — cancel this RFQ instead of ${doing}`, 409);
  if (status === "ORDERED") {
    throw new HttpError(`Requisition ${req.number} has already been ordered — ${doing} would order it twice. Cancel the RFQ instead.`, 409);
  }
  throw new HttpError(`Requisition ${req.number} is ${status.replace(/_/g, " ").toLowerCase()} — it must be approved before ${doing}`, 409);
}

/* ───────── loading ───────── */

const partySelect = { id: true, code: true, name: true, type: true, isActive: true, email: true, phone: true, contactPerson: true, mobile: true, gstin: true, stateCode: true, addressLine: true, city: true, pincode: true } as const;

export const rfqInclude = {
  requisition: { select: { id: true, number: true, status: true, purpose: true, requestedById: true, purchaseOrderId: true, projectId: true, department: { select: { name: true } } } },
  lines: {
    orderBy: [{ sequence: "asc" as const }, { id: "asc" as const }],
    include: { item: { select: { id: true, code: true, name: true, gstRate: true, isActive: true, preferredVendorId: true, hsnCode: true, uom: { select: { code: true } } } } },
  },
  suppliers: {
    orderBy: { id: "asc" as const },
    include: {
      party: { select: partySelect },
      purchaseOrder: { select: { id: true, number: true, status: true, total: true, date: true } },
    },
  },
  quotes: {
    orderBy: { id: "asc" as const },
    include: { party: { select: { id: true, code: true, name: true, stateCode: true } }, lines: { orderBy: { id: "asc" as const } } },
  },
} satisfies Prisma.RfqInclude;

export type LoadedRfq = Prisma.RfqGetPayload<{ include: typeof rfqInclude }>;

export async function loadRfq(id: number, db: DbClient = prisma): Promise<LoadedRfq | null> {
  return db.rfq.findUnique({ where: { id }, include: rfqInclude });
}

async function requireRfq(id: number, db: DbClient = prisma): Promise<LoadedRfq> {
  const rfq = await loadRfq(id, db);
  if (!rfq) throw new HttpError("RFQ not found", 404);
  return rfq;
}

/** Day the comparison is judged on: today while open, the award day once awarded. */
export function comparisonDay(rfq: { status: string; awardedAt: Date | null }): string {
  return (rfq.status === "AWARDED" || rfq.status === "CLOSED") && rfq.awardedAt ? todayISO(rfq.awardedAt) : todayISO();
}

export function compareLinesOf(rfq: LoadedRfq): CompareLine[] {
  return rfq.lines.map((l) => ({
    id: l.id,
    sequence: l.sequence,
    itemId: l.itemId,
    itemCode: l.item?.code ?? null,
    description: l.description,
    qty: Number(l.qty),
    uom: l.uom,
    requiredBy: dayKey(l.requiredBy),
    fromRequisition: l.requisitionLineId !== null,
  }));
}

export function compareQuotesOf(rfq: LoadedRfq): CompareQuote[] {
  return rfq.quotes.map((q) => ({
    id: q.id,
    number: q.number,
    partyId: q.partyId,
    partyName: q.party.name,
    status: q.status,
    rejectionReason: q.rejectionReason,
    quoteDate: dayKey(q.quoteDate) ?? todayISO(),
    validUntil: dayKey(q.validUntil),
    deliveryDays: q.deliveryDays,
    freight: Number(q.freight),
    otherCharges: Number(q.otherCharges),
    lines: q.lines.map((l) => ({
      rfqLineId: l.rfqLineId,
      qty: l.qty === null ? null : Number(l.qty),
      rate: Number(l.rate),
      discountPct: Number(l.discountPct),
      gstRate: Number(l.gstRate),
      leadTimeDays: l.leadTimeDays,
      moq: l.moq === null ? null : Number(l.moq),
      make: l.make,
      remarks: l.remarks,
      awarded: l.awarded,
      awardedQty: l.awardedQty === null ? null : Number(l.awardedQty),
      awardReason: l.awardReason,
    })),
  }));
}

export function comparisonOf(rfq: LoadedRfq, asOf: string = comparisonDay(rfq)): Comparison {
  return compareQuotes(compareLinesOf(rfq), compareQuotesOf(rfq), asOf);
}

/* ───────── validation shared by create / update ───────── */

const rfqLineSchema = z.object({
  itemId: idOpt,
  description: txt(300),
  qty: numOpt,
  uom: txt(20),
  requiredBy: txt(40),
  specs: txt(1000),
  requisitionLineId: idOpt,
});
const supplierSchema = z.object({ partyId: idOpt, contactEmail: txt(200) });
const rfqSchema = z.object({
  date: txt(40),
  dueDate: txt(40),
  requisitionId: idOpt,
  terms: txt(2000),
  notes: txt(2000),
  lines: z.array(rfqLineSchema).max(200).optional(),
  suppliers: z.array(supplierSchema).max(100).optional(),
  supplierIds: z.array(idOpt).max(100).optional(),
  version: txt(40),
});
type LineInput = z.infer<typeof rfqLineSchema>;

type Requisition = Prisma.PurchaseRequisitionGetPayload<{ include: { lines: { include: { item: { select: { code: true } } } } } }>;

async function requireApprovedRequisition(requisitionId: number, tx: DbClient, exceptRfqId?: number): Promise<Requisition> {
  const req = await tx.purchaseRequisition.findUnique({ where: { id: requisitionId }, include: { lines: { include: { item: { select: { code: true } } } } } });
  if (!req) throw new HttpError("The requisition does not exist", 422);
  if (req.status !== "APPROVED") {
    throw new HttpError(`Requisition ${req.number} is ${req.status.replace(/_/g, " ").toLowerCase()} — only an approved requisition can go out for quotation`, 422);
  }
  const dup = await tx.rfq.findFirst({
    where: { requisitionId, status: { in: RFQ_ACTIVE_STATUSES }, ...(exceptRfqId ? { id: { not: exceptRfqId } } : {}) },
    select: { number: true },
  });
  if (dup) throw new HttpError(`Requisition ${req.number} already has an open RFQ (${dup.number}) — continue with that one`, 409);
  return req;
}

type PreparedLine = {
  sequence: number;
  itemId: number | null;
  description: string;
  qty: number;
  uom: string | null;
  requiredBy: Date | null;
  specs: string | null;
  requisitionLineId: number | null;
};

async function prepareLines(raw: LineInput[], tx: DbClient, ctx: { dateKey: string; requisition: Requisition | null }): Promise<PreparedLine[]> {
  const rows = raw.filter((l) => l.itemId || l.description || l.qty !== null || l.requisitionLineId);
  if (!rows.length) throw new HttpError("Add at least one line to the RFQ", 422);
  if (rows.length > MAX_LINES) throw new HttpError(`An RFQ can have at most ${MAX_LINES} lines`, 422);
  const reqLine = (id: number | null) => (id && ctx.requisition ? ctx.requisition.lines.find((x) => x.id === id) ?? null : null);
  const itemIds = [...new Set(rows.map((l) => l.itemId ?? reqLine(l.requisitionLineId)?.itemId ?? null).filter((x): x is number => Boolean(x)))];
  const items = itemIds.length
    ? await tx.item.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true, name: true, isActive: true, uom: { select: { code: true } } } })
    : [];
  const seenItems = new Map<number, number>();
  const seenReqLines = new Set<number>();
  return rows.map((l, i) => {
    const n = i + 1;
    let requisitionLineId: number | null = null;
    let itemId = l.itemId;
    let maxQty: number | null = null;
    if (l.requisitionLineId) {
      if (!ctx.requisition) throw new HttpError(`Line ${n} refers to a requisition line, but the RFQ is not raised from a requisition`, 422);
      const rl = reqLine(l.requisitionLineId);
      if (!rl) throw new HttpError(`Line ${n} is not on requisition ${ctx.requisition.number}`, 422);
      if (seenReqLines.has(rl.id)) throw new HttpError(`Requisition line ${rl.item.code} is used on two RFQ lines`, 422);
      seenReqLines.add(rl.id);
      if (itemId && itemId !== rl.itemId) throw new HttpError(`Line ${n}: the item differs from the requisition line (${rl.item.code})`, 422);
      itemId = rl.itemId;
      maxQty = Number(rl.qty);
      requisitionLineId = rl.id;
    }
    let description = l.description;
    let uom = l.uom || null;
    if (itemId) {
      const item = items.find((x) => x.id === itemId);
      if (!item) throw new HttpError(`Line ${n}: the item does not exist`, 422);
      if (!item.isActive) throw new HttpError(`Line ${n}: item ${item.code} is inactive`, 422);
      const dupAt = seenItems.get(item.id);
      if (dupAt) throw new HttpError(`Item ${item.code} is on lines ${dupAt} and ${n} — combine them into one line`, 422);
      seenItems.set(item.id, n);
      description = description || item.name;
      uom = uom || item.uom?.code || null;
    }
    if (!description) throw new HttpError(`Line ${n}: choose an item or describe what is needed`, 422);
    if (l.qty === null || !(l.qty > 0)) throw new HttpError(`Line ${n}: quantity must be more than zero`, 422);
    if (l.qty > 1e9) throw new HttpError(`Line ${n}: quantity is too large`, 422);
    const qty = r3(l.qty);
    if (maxQty !== null && qty > maxQty + 1e-9) {
      throw new HttpError(`Line ${n}: quantity ${qty} exceeds the requisition quantity ${maxQty}`, 422);
    }
    const requiredBy = dayValue(l.requiredBy, `line ${n} required-by date`);
    if (requiredBy && (dayKey(requiredBy) as string) < ctx.dateKey) {
      throw new HttpError(`Line ${n}: the required-by date cannot be before the RFQ date`, 422);
    }
    return { sequence: n, itemId: itemId ?? null, description, qty, uom, requiredBy, specs: l.specs || null, requisitionLineId };
  });
}

type PreparedSupplier = { partyId: number; contactEmail: string | null; name: string };

async function prepareSuppliers(input: { suppliers?: { partyId: number | null; contactEmail: string }[]; supplierIds?: (number | null)[] }, tx: DbClient): Promise<PreparedSupplier[]> {
  const wanted = new Map<number, string>();
  for (const s of input.suppliers ?? []) if (s.partyId && !wanted.has(s.partyId)) wanted.set(s.partyId, s.contactEmail);
  for (const id of input.supplierIds ?? []) if (id && !wanted.has(id)) wanted.set(id, "");
  if (wanted.size > MAX_SUPPLIERS) throw new HttpError(`Invite at most ${MAX_SUPPLIERS} suppliers to one RFQ`, 422);
  if (!wanted.size) return [];
  const parties = await tx.party.findMany({ where: { id: { in: [...wanted.keys()] } }, select: { id: true, name: true, type: true, isActive: true, email: true } });
  return [...wanted.entries()].map(([partyId, email]) => {
    const p = parties.find((x) => x.id === partyId);
    if (!p) throw new HttpError("A selected supplier does not exist", 422);
    if (p.type === "CUSTOMER") throw new HttpError(`${p.name} is a customer — only suppliers can be asked to quote`, 422);
    if (!p.isActive) throw new HttpError(`${p.name} is not an active supplier`, 422);
    if (email && !EMAIL_RE.test(email)) throw new HttpError(`${p.name}: the contact email is not valid`, 422);
    return { partyId, contactEmail: email || p.email || null, name: p.name };
  });
}

function checkDates(dateKey: string, dueDate: Date | null, { required }: { required: boolean }): void {
  if (dateKey > todayISO()) throw new HttpError("The RFQ date cannot be in the future", 422);
  if (!dueDate) {
    if (required) throw new HttpError("A sent RFQ needs a quotation due date", 422);
    return;
  }
  const due = dayKey(dueDate) as string;
  if (due < dateKey) throw new HttpError("The quotation due date cannot be before the RFQ date", 422);
  if (due < todayISO()) throw new HttpError("The quotation due date has already passed — pick today or a later date", 422);
}

/* ───────── RFQ create / update / delete ───────── */

export async function createRfq(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(rfqSchema, body);
  const created = await prisma.$transaction(async (tx) => {
    const date = dayValue(input.date, "RFQ date") ?? businessDay();
    const dateKey = dayKey(date) as string;
    const dueDate = dayValue(input.dueDate, "quotation due date");
    checkDates(dateKey, dueDate, { required: false });
    const requisition = input.requisitionId ? await requireApprovedRequisition(input.requisitionId, tx) : null;
    const lines = await prepareLines(input.lines ?? [], tx, { dateKey, requisition });
    const suppliers = await prepareSuppliers(input, tx);
    const number = await nextNumber("RFQ", tx);
    const rfq = await tx.rfq.create({
      data: {
        number,
        date,
        dueDate,
        requisitionId: requisition?.id ?? null,
        terms: nul(input.terms),
        notes: nul(input.notes),
        createdById: user.id,
        lines: { create: lines },
        suppliers: { create: suppliers.map((s) => ({ partyId: s.partyId, contactEmail: s.contactEmail })) },
      },
    });
    await audit(user.email, "CREATE", "Rfq", rfq.id, tx);
    return rfq;
  });
  return ok({ id: created.id, number: created.number }, 201);
}

export async function updateRfq(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(rfqSchema, body);
  const current = await requireRfq(id);
  requireAllowed(current, "edit");
  if (input.version && input.version !== current.updatedAt.toISOString()) {
    throw new HttpError(`RFQ ${current.number} was changed by someone else since you opened it — reload and try again`, 409);
  }
  if (input.requisitionId && input.requisitionId !== current.requisitionId) {
    throw new HttpError("The requisition link cannot be changed — cancel this RFQ and raise a new one", 422);
  }
  const draft = current.status === "DRAFT";
  const touchesLines = has(body, "lines");
  const touchesSuppliers = has(body, "suppliers") || has(body, "supplierIds");
  if (!draft && (touchesLines || touchesSuppliers)) {
    throw new HttpError(`RFQ ${current.number} has been sent — its lines and suppliers are locked. Add suppliers from the RFQ page, or cancel it and raise a new one.`, 409);
  }

  const date = has(body, "date") ? dayValue(input.date, "RFQ date") ?? businessDay() : current.date;
  const dateKey = dayKey(date) as string;
  if (!draft && dateKey !== dayKey(current.date)) throw new HttpError("The RFQ date cannot change after the RFQ was sent", 409);
  const dueDate = has(body, "dueDate") ? dayValue(input.dueDate, "quotation due date") : current.dueDate;
  const dueChanged = (dayKey(dueDate) ?? "") !== (dayKey(current.dueDate) ?? "");
  if (dueChanged || dateKey !== dayKey(current.date)) checkDates(dateKey, dueDate, { required: !draft });

  await prisma.$transaction(async (tx) => {
    // Claim on status AND the row version read above: any change in between (a quote, a supplier,
    // another edit) makes this save fail instead of overwriting it with stale values.
    const claim = await tx.rfq.updateMany({
      where: { id, status: current.status, updatedAt: current.updatedAt },
      data: {
        date,
        dueDate,
        terms: has(body, "terms") ? nul(input.terms) : current.terms,
        notes: has(body, "notes") ? nul(input.notes) : current.notes,
        updatedAt: new Date(),
      },
    });
    if (claim.count !== 1) throw new HttpError(`RFQ ${current.number} changed while saving — reload and try again`, 409);
    const requisition = current.requisitionId && touchesLines ? await tx.purchaseRequisition.findUnique({
      where: { id: current.requisitionId },
      include: { lines: { include: { item: { select: { code: true } } } } },
    }) : null;
    if (draft && touchesLines) {
      const lines = await prepareLines(input.lines ?? [], tx, { dateKey, requisition });
      await tx.rfqLine.deleteMany({ where: { rfqId: id } });
      await tx.rfqLine.createMany({ data: lines.map((l) => ({ ...l, rfqId: id })) });
    } else if (dateKey !== dayKey(current.date)) {
      const early = current.lines.find((l) => l.requiredBy && (dayKey(l.requiredBy) as string) < dateKey);
      if (early) throw new HttpError(`Line ${early.sequence}: the required-by date cannot be before the RFQ date`, 422);
    }
    if (draft && touchesSuppliers) {
      const suppliers = await prepareSuppliers(input, tx);
      await tx.rfqSupplier.deleteMany({ where: { rfqId: id } });
      if (suppliers.length) {
        await tx.rfqSupplier.createMany({ data: suppliers.map((s) => ({ rfqId: id, partyId: s.partyId, contactEmail: s.contactEmail })) });
      }
    }
    await audit(user.email, "UPDATE", "Rfq", id, tx);
  });
  return ok({ id });
}

export async function deleteRfq(id: number, user: SessionUser): Promise<Response> {
  const rfq = await requireRfq(id);
  if (rfq.status !== "DRAFT") throw new HttpError(`Only a draft RFQ can be deleted — ${rfq.number} is ${rfqStatusPhrase(rfq.status)}, cancel it instead`, 409);
  await prisma.$transaction(async (tx) => {
    const res = await tx.rfq.deleteMany({ where: { id, status: "DRAFT" } });
    if (res.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed while deleting — reload and try again`, 409);
    await audit(user.email, "DELETE", "Rfq", id, tx);
  });
  return ok({ ok: true });
}

/* ───────── send / suppliers / decline / link item ───────── */

const sendSchema = z.object({ partyIds: z.array(idOpt).max(100).optional(), resend: boolOpt });

export async function sendRfq(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(sendSchema, body);
  const rfq = await requireRfq(id);
  requireAllowed(rfq, "send");
  if (!rfq.lines.length) throw new HttpError("Add at least one line before sending the RFQ", 422);
  const active = rfq.suppliers.filter((s) => s.status !== "DECLINED");
  if (!active.length) throw new HttpError("Invite at least one supplier before sending the RFQ", 422);
  if (!rfq.dueDate) throw new HttpError("Set the quotation due date before sending the RFQ", 422);
  if ((dayKey(rfq.dueDate) as string) < todayISO()) {
    throw new HttpError(`The quotation due date ${fmtDate(rfq.dueDate)} has passed — extend it before sending`, 422);
  }
  requireLiveRequisition(rfq, "sending it to suppliers");
  const ids = (input.partyIds ?? []).filter((x): x is number => Boolean(x));
  for (const pid of ids) {
    if (!active.some((s) => s.partyId === pid)) throw new HttpError("A chosen supplier is not invited to this RFQ (or has declined)", 422);
  }
  const targets = ids.length
    ? active.filter((s) => ids.includes(s.partyId))
    : input.resend ? active.filter((s) => s.status === "INVITED") : active.filter((s) => !s.sentAt);
  if (!targets.length) {
    throw new HttpError("Every invited supplier has already been sent this RFQ — use “Send again” to resend it", 409);
  }
  const now = new Date();
  const nextStatus: RfqStatusName = rfq.status === "DRAFT" ? "SENT" : rfq.status;
  await prisma.$transaction(async (tx) => {
    const claim = await tx.rfq.updateMany({ where: { id, status: rfq.status }, data: { status: nextStatus, sentAt: rfq.sentAt ?? now, updatedAt: now } });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed while sending — reload and try again`, 409);
    await tx.rfqSupplier.updateMany({ where: { id: { in: targets.map((t) => t.id) } }, data: { sentAt: now } });
    await audit(user.email, "SEND", "Rfq", id, tx);
    for (const t of targets) await audit(user.email, "SEND", "RfqSupplier", t.id, tx);
  });
  return ok({ id, status: nextStatus, sent: targets.length });
}

const addSuppliersSchema = z.object({
  suppliers: z.array(supplierSchema).max(100).optional(),
  supplierIds: z.array(idOpt).max(100).optional(),
  send: boolOpt,
});

export async function addRfqSuppliers(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(addSuppliersSchema, body);
  const rfq = await requireRfq(id);
  requireAllowed(rfq, "suppliers");
  const prepared = await prepareSuppliers(input, prisma);
  if (!prepared.length) throw new HttpError("Choose at least one supplier to add", 422);
  const fresh = prepared.filter((p) => !rfq.suppliers.some((s) => s.partyId === p.partyId));
  if (!fresh.length) throw new HttpError(`${prepared.map((p) => p.name).join(", ")} ${prepared.length === 1 ? "is" : "are"} already invited`, 409);
  if (rfq.suppliers.length + fresh.length > MAX_SUPPLIERS) throw new HttpError(`Invite at most ${MAX_SUPPLIERS} suppliers to one RFQ`, 422);
  const now = new Date();
  const sendNow = rfq.status !== "DRAFT" && input.send === true;
  if (sendNow) {
    // Same rules as "Send": a live due date and a requisition that still needs the goods.
    if (!rfq.dueDate || (dayKey(rfq.dueDate) as string) < todayISO()) {
      throw new HttpError(`The quotation due date ${rfq.dueDate ? `${fmtDate(rfq.dueDate)} ` : ""}has passed — extend it before sending the RFQ to new suppliers`, 422);
    }
    requireLiveRequisition(rfq, "sending it to suppliers");
  }
  const created = await prisma.$transaction(async (tx) => {
    const claim = await tx.rfq.updateMany({ where: { id, status: rfq.status }, data: { updatedAt: now } });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed — reload and try again`, 409);
    const rows = [];
    for (const s of fresh) {
      const row = await tx.rfqSupplier.create({ data: { rfqId: id, partyId: s.partyId, contactEmail: s.contactEmail, sentAt: sendNow ? now : null } });
      await audit(user.email, "ADD_SUPPLIER", "RfqSupplier", row.id, tx);
      if (sendNow) await audit(user.email, "SEND", "RfqSupplier", row.id, tx);
      rows.push(row.id);
    }
    return rows;
  });
  return ok({ id, added: created.length });
}

export async function removeRfqSupplier(id: number, partyId: number, user: SessionUser): Promise<Response> {
  const rfq = await requireRfq(id);
  requireAllowed(rfq, "suppliers");
  const sup = rfq.suppliers.find((s) => s.partyId === partyId);
  if (!sup) throw new HttpError("That supplier is not on this RFQ", 404);
  if (rfq.quotes.some((q) => q.partyId === partyId)) throw new HttpError(`${sup.party.name} has already quoted — withdraw the quote first`, 409);
  // Declined suppliers do not count: a sent RFQ must keep someone who can still quote.
  if (rfq.status !== "DRAFT" && !rfq.suppliers.some((s) => s.id !== sup.id && s.status !== "DECLINED")) {
    throw new HttpError("A sent RFQ must keep at least one supplier who has not declined — cancel the RFQ instead", 409);
  }
  await prisma.$transaction(async (tx) => {
    const claim = await tx.rfq.updateMany({ where: { id, status: rfq.status }, data: { updatedAt: new Date() } });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed — reload and try again`, 409);
    const quoted = await tx.supplierQuote.count({ where: { rfqId: id, partyId } });
    if (quoted) throw new HttpError(`${sup.party.name} has already quoted — withdraw the quote first`, 409);
    await tx.rfqSupplier.deleteMany({ where: { id: sup.id } });
    await audit(user.email, "REMOVE_SUPPLIER", "Rfq", id, tx);
  });
  return ok({ id });
}

const declineSchema = z.object({ partyId: idOpt, reason: txt(500) });

export async function declineRfqSupplier(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(declineSchema, body);
  if (!input.partyId) throw new HttpError("Choose the supplier who declined", 422);
  if (input.reason.length < 3) throw new HttpError("Give the reason the supplier declined (for example “no stock”)", 422);
  const rfq = await requireRfq(id);
  requireAllowed(rfq, "decline");
  const sup = rfq.suppliers.find((s) => s.partyId === input.partyId);
  if (!sup) throw new HttpError("That supplier is not on this RFQ", 404);
  if (sup.status === "DECLINED") throw new HttpError(`${sup.party.name} is already marked as declined`, 409);
  if (rfq.quotes.some((q) => q.partyId === sup.partyId)) {
    throw new HttpError(`${sup.party.name} has quoted — withdraw the quote before marking them declined`, 409);
  }
  await prisma.$transaction(async (tx) => {
    const claim = await tx.rfq.updateMany({ where: { id, status: { in: RFQ_OPEN_STATUSES } }, data: { updatedAt: new Date() } });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed — reload and try again`, 409);
    const res = await tx.rfqSupplier.updateMany({
      where: { id: sup.id, status: "INVITED" },
      data: { status: "DECLINED", declineReason: input.reason, respondedAt: new Date() },
    });
    if (res.count !== 1) throw new HttpError(`${sup.party.name} has already responded — reload the RFQ`, 409);
    await audit(user.email, "DECLINE", "RfqSupplier", sup.id, tx);
  });
  return ok({ id });
}

const linkItemSchema = z.object({ itemId: idOpt });

export async function linkRfqLineItem(id: number, lineId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(linkItemSchema, body);
  if (!input.itemId) throw new HttpError("Choose the item to link this line to", 422);
  const rfq = await requireRfq(id);
  requireAllowed(rfq, "linkItem");
  const line = rfq.lines.find((l) => l.id === lineId);
  if (!line) throw new HttpError("That line is not on this RFQ", 404);
  if (line.itemId === input.itemId) return ok({ id, lineId });
  if (line.itemId && rfq.status !== "DRAFT") throw new HttpError(`This line is already linked to ${line.item?.code ?? "an item"}`, 409);
  if (line.requisitionLineId) throw new HttpError("Lines from the requisition keep the requisition's item", 409);
  const item = await prisma.item.findUnique({ where: { id: input.itemId }, select: { id: true, code: true, isActive: true, uom: { select: { code: true } } } });
  if (!item || !item.isActive) throw new HttpError("Choose an active item", 422);
  const other = rfq.lines.find((l) => l.id !== lineId && l.itemId === item.id);
  if (other) throw new HttpError(`Item ${item.code} is already on line ${other.sequence}`, 422);
  await prisma.$transaction(async (tx) => {
    const claim = await tx.rfq.updateMany({ where: { id, status: rfq.status }, data: { updatedAt: new Date() } });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed — reload and try again`, 409);
    await tx.rfqLine.update({ where: { id: lineId }, data: { itemId: item.id, uom: line.uom ?? item.uom?.code ?? null } });
    await audit(user.email, "LINK_ITEM", "RfqLine", lineId, tx);
  });
  return ok({ id, lineId });
}

/* ───────── vendor price list sync ───────── */

type VendorPrice = {
  itemId: number;
  partyId: number;
  rate: number;
  quotedAt: Date;
  refNo: string;
  leadTimeDays: number | null;
  moq: number | null;
  validUntil: Date | null;
  preferredVendorId: number | null;
  /** Awarded lines overwrite even a newer price. */
  force: boolean;
};

/** Upsert the vendor price list row for a quoted line; a newer price is kept unless the line was awarded. */
export async function recordVendorPrice(tx: DbClient, p: VendorPrice): Promise<"created" | "updated" | "kept"> {
  const existing = await tx.itemVendor.findUnique({ where: { itemId_partyId: { itemId: p.itemId, partyId: p.partyId } } });
  if (!existing) {
    await tx.itemVendor.create({
      data: {
        itemId: p.itemId,
        partyId: p.partyId,
        lastRate: p.rate,
        lastQuotedAt: p.quotedAt,
        lastSource: "QUOTE",
        lastRefNo: p.refNo,
        leadTimeDays: p.leadTimeDays,
        moq: p.moq,
        validUntil: p.validUntil,
        isPreferred: p.preferredVendorId === p.partyId,
      },
    });
    return "created";
  }
  const newer = existing.lastQuotedAt !== null && existing.lastQuotedAt.getTime() > p.quotedAt.getTime();
  if (newer && !p.force) {
    const fill: Prisma.ItemVendorUpdateInput = {};
    if (existing.leadTimeDays === null && p.leadTimeDays !== null) fill.leadTimeDays = p.leadTimeDays;
    if (existing.moq === null && p.moq !== null) fill.moq = p.moq;
    if (Object.keys(fill).length) await tx.itemVendor.update({ where: { id: existing.id }, data: fill });
    return "kept";
  }
  await tx.itemVendor.update({
    where: { id: existing.id },
    data: {
      lastRate: p.rate,
      lastQuotedAt: p.quotedAt,
      lastSource: "QUOTE",
      lastRefNo: p.refNo,
      leadTimeDays: p.leadTimeDays ?? existing.leadTimeDays,
      moq: p.moq ?? existing.moq,
      validUntil: p.validUntil ?? existing.validUntil,
    },
  });
  return "updated";
}

/* ───────── supplier quotes ───────── */

const quoteLineSchema = z.object({
  rfqLineId: idOpt,
  qty: numOpt,
  rate: numOpt,
  discountPct: numOpt,
  gstRate: numOpt,
  make: txt(120),
  leadTimeDays: numOpt,
  moq: numOpt,
  remarks: txt(500),
});
const quoteSchema = z.object({
  rfqId: idOpt,
  partyId: idOpt,
  quoteRef: txt(60),
  quoteDate: txt(40),
  validUntil: txt(40),
  deliveryDays: numOpt,
  freight: numOpt,
  otherCharges: numOpt,
  paymentTerms: txt(300),
  deliveryTerms: txt(300),
  warranty: txt(300),
  notes: txt(2000),
  lines: z.array(quoteLineSchema).max(200).optional(),
  version: txt(40),
});
type QuoteInput = z.infer<typeof quoteSchema>;

type RfqForQuote = Prisma.RfqGetPayload<{ include: { lines: { include: { item: { select: { id: true; gstRate: true; preferredVendorId: true } } } } } }>;

function prepareQuote(input: QuoteInput, rfq: RfqForQuote) {
  const today = todayISO();
  const quoteDate = dayValue(input.quoteDate, "quote date") ?? businessDay();
  const qd = dayKey(quoteDate) as string;
  if (qd > today) throw new HttpError("The quote date cannot be in the future", 422);
  if (qd < (dayKey(rfq.date) as string)) throw new HttpError("The quote date cannot be before the RFQ date", 422);
  const validUntil = dayValue(input.validUntil, "quote validity date");
  if (validUntil && (dayKey(validUntil) as string) < qd) throw new HttpError("The quote validity cannot end before the quote date", 422);
  const deliveryDays = wholeDays(input.deliveryDays, "Delivery period");
  const freight = money(input.freight, "Freight");
  const otherCharges = money(input.otherCharges, "Other charges");

  const rows = (input.lines ?? []).filter((l) => l.rate !== null);
  if (!rows.length) throw new HttpError("Enter a rate for at least one line", 422);
  const seen = new Set<number>();
  const lines = rows.map((l) => {
    const rl = l.rfqLineId ? rfq.lines.find((x) => x.id === l.rfqLineId) : undefined;
    if (!rl) throw new HttpError("A quoted line is not on this RFQ", 422);
    const n = rl.sequence;
    if (seen.has(rl.id)) throw new HttpError(`Line ${n} is entered twice`, 422);
    seen.add(rl.id);
    const rate = l.rate as number;
    if (rate < 0) throw new HttpError(`Line ${n}: the rate cannot be negative`, 422);
    if (rate > 1e9) throw new HttpError(`Line ${n}: the rate is too large`, 422);
    const discountPct = l.discountPct ?? 0;
    if (discountPct < 0 || discountPct > 100) throw new HttpError(`Line ${n}: the discount must be between 0 and 100%`, 422);
    const gstRate = l.gstRate ?? (rl.item ? Number(rl.item.gstRate) : 18);
    if (gstRate < 0 || gstRate > 100) throw new HttpError(`Line ${n}: the GST rate must be between 0 and 100%`, 422);
    if (l.qty !== null && !(l.qty > 0)) throw new HttpError(`Line ${n}: the quoted quantity must be more than zero`, 422);
    if (l.qty !== null && l.qty > 1e9) throw new HttpError(`Line ${n}: the quoted quantity is too large`, 422);
    if (l.moq !== null && !(l.moq > 0)) throw new HttpError(`Line ${n}: the minimum order quantity must be more than zero`, 422);
    return {
      rfqLineId: rl.id,
      itemId: rl.itemId,
      preferredVendorId: rl.item?.preferredVendorId ?? null,
      qty: l.qty === null ? null : r3(l.qty),
      effectiveQty: l.qty === null ? Number(rl.qty) : r3(l.qty),
      rate: r2(rate),
      discountPct: r2(discountPct),
      gstRate: r2(gstRate),
      make: nul(l.make),
      leadTimeDays: wholeDays(l.leadTimeDays, `Line ${n}: lead time`),
      moq: l.moq === null ? null : r3(l.moq),
      remarks: nul(l.remarks),
    };
  });
  const priced = priceQuote(lines.map((l) => ({ key: l.rfqLineId, qty: l.effectiveQty, rate: l.rate, discountPct: l.discountPct, gstRate: l.gstRate })), freight, otherCharges);
  return {
    header: {
      quoteRef: nul(input.quoteRef),
      quoteDate,
      validUntil,
      deliveryDays,
      freight,
      otherCharges,
      subtotal: priced.subtotal,
      taxAmount: priced.taxAmount,
      landedTotal: priced.landedTotal,
      paymentTerms: nul(input.paymentTerms),
      deliveryTerms: nul(input.deliveryTerms),
      warranty: nul(input.warranty),
      notes: nul(input.notes),
    },
    lines,
    rows: lines.map((l) => ({
      rfqLineId: l.rfqLineId,
      qty: l.qty,
      rate: l.rate,
      discountPct: l.discountPct,
      gstRate: l.gstRate,
      amount: priced.lines.find((p) => p.key === l.rfqLineId)?.amount ?? 0,
      make: l.make,
      leadTimeDays: l.leadTimeDays,
      moq: l.moq,
      remarks: l.remarks,
    })),
  };
}

async function claimOpenRfq(tx: Tx, rfqId: number): Promise<RfqForQuote> {
  const claim = await tx.rfq.updateMany({ where: { id: rfqId, status: { in: RFQ_OPEN_STATUSES } }, data: { updatedAt: new Date() } });
  const rfq = await tx.rfq.findUnique({ where: { id: rfqId }, include: { lines: { orderBy: [{ sequence: "asc" }, { id: "asc" }], include: { item: { select: { id: true, gstRate: true, preferredVendorId: true } } } } } });
  if (!rfq) throw new HttpError("RFQ not found", 404);
  if (claim.count !== 1) {
    throw new HttpError(`Quotes can only be recorded, revised or withdrawn while the RFQ is open (sent or quoted) — ${rfq.number} is ${rfqStatusPhrase(rfq.status)}`, 409);
  }
  return rfq;
}

async function syncQuotePrices(tx: Tx, quote: { number: string; partyId: number; quoteDate: Date; validUntil: Date | null; deliveryDays: number | null }, lines: ReturnType<typeof prepareQuote>["lines"]): Promise<void> {
  for (const l of lines) {
    if (!l.itemId) continue;
    await recordVendorPrice(tx, {
      itemId: l.itemId,
      partyId: quote.partyId,
      rate: r2(netRate(l.rate, l.discountPct)),
      quotedAt: quote.quoteDate,
      refNo: quote.number,
      leadTimeDays: l.leadTimeDays ?? quote.deliveryDays,
      moq: l.moq,
      validUntil: quote.validUntil,
      preferredVendorId: l.preferredVendorId,
      force: false,
    });
  }
}

export async function createSupplierQuote(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(quoteSchema, body);
  if (!input.rfqId) throw new HttpError("Choose the RFQ this quote answers", 422);
  if (!input.partyId) throw new HttpError("Choose the supplier who quoted", 422);
  const rfqId = input.rfqId;
  const partyId = input.partyId;
  const created = await prisma.$transaction(async (tx) => {
    const rfq = await claimOpenRfq(tx, rfqId);
    const sup = await tx.rfqSupplier.findUnique({ where: { rfqId_partyId: { rfqId, partyId } }, include: { party: { select: { name: true } } } });
    if (!sup) {
      const party = await tx.party.findUnique({ where: { id: partyId }, select: { name: true } });
      throw new HttpError(`${party?.name ?? "That supplier"} was not invited to ${rfq.number} — add them as a supplier first`, 422);
    }
    const existing = await tx.supplierQuote.findUnique({ where: { rfqId_partyId: { rfqId, partyId } }, select: { number: true } });
    if (existing) throw new HttpError(`${sup.party.name} has already quoted (${existing.number}) — revise that quote instead`, 409);
    const p = prepareQuote(input, rfq);
    const number = await nextNumber("SQ", tx);
    const quote = await tx.supplierQuote.create({
      data: { number, rfqId, partyId, ...p.header, createdById: user.id, lines: { create: p.rows } },
    });
    await tx.rfqSupplier.update({ where: { id: sup.id }, data: { status: "RESPONDED", respondedAt: new Date(), declineReason: null } });
    if (rfq.status === "SENT") await tx.rfq.update({ where: { id: rfqId }, data: { status: "QUOTED" } });
    await syncQuotePrices(tx, { number, partyId, quoteDate: p.header.quoteDate, validUntil: p.header.validUntil, deliveryDays: p.header.deliveryDays }, p.lines);
    await audit(user.email, "CREATE", "SupplierQuote", quote.id, tx);
    return quote;
  });
  return ok({ id: created.id, number: created.number, rfqId }, 201);
}

export async function updateSupplierQuote(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(quoteSchema, body);
  await prisma.$transaction(async (tx) => {
    const q = await tx.supplierQuote.findUnique({ where: { id } });
    if (!q) throw new HttpError("Supplier quote not found", 404);
    if (input.rfqId && input.rfqId !== q.rfqId) throw new HttpError("A quote cannot move to another RFQ", 422);
    if (input.partyId && input.partyId !== q.partyId) throw new HttpError("The supplier of a quote cannot change — withdraw it and record a new quote", 422);
    if (input.version && input.version !== q.updatedAt.toISOString()) {
      throw new HttpError(`Quote ${q.number} was changed by someone else since you opened it — reload and try again`, 409);
    }
    const rfq = await claimOpenRfq(tx, q.rfqId);
    const p = prepareQuote(input, rfq);
    await tx.supplierQuoteLine.deleteMany({ where: { quoteId: id } });
    await tx.supplierQuote.update({ where: { id }, data: { ...p.header, lines: { create: p.rows } } });
    await syncQuotePrices(tx, { number: q.number, partyId: q.partyId, quoteDate: p.header.quoteDate, validUntil: p.header.validUntil, deliveryDays: p.header.deliveryDays }, p.lines);
    await audit(user.email, "REVISE", "SupplierQuote", id, tx);
  });
  return ok({ id });
}

export async function deleteSupplierQuote(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const q = await tx.supplierQuote.findUnique({ where: { id } });
    if (!q) throw new HttpError("Supplier quote not found", 404);
    await claimOpenRfq(tx, q.rfqId);
    await tx.supplierQuote.delete({ where: { id } });
    await tx.rfqSupplier.updateMany({ where: { rfqId: q.rfqId, partyId: q.partyId }, data: { status: "INVITED", respondedAt: null } });
    const remaining = await tx.supplierQuote.count({ where: { rfqId: q.rfqId } });
    if (remaining === 0) await tx.rfq.updateMany({ where: { id: q.rfqId, status: "QUOTED" }, data: { status: "SENT" } });
    await audit(user.email, "WITHDRAW", "SupplierQuote", id, tx);
    // The quote row is gone, so the RFQ history reads the withdrawal from the supplier row.
    const sup = await tx.rfqSupplier.findUnique({ where: { rfqId_partyId: { rfqId: q.rfqId, partyId: q.partyId } }, select: { id: true } });
    if (sup) await audit(user.email, "WITHDRAW", "RfqSupplier", sup.id, tx);
  });
  return ok({ ok: true });
}

const reasonSchema = z.object({ reason: txt(500) });

export async function rejectSupplierQuote(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parse(reasonSchema, body);
  if (reason.length < MIN_REASON_LENGTH) throw new HttpError(`Give the reason for rejecting this quote (at least ${MIN_REASON_LENGTH} characters)`, 422);
  await prisma.$transaction(async (tx) => {
    const q = await tx.supplierQuote.findUnique({ where: { id } });
    if (!q) throw new HttpError("Supplier quote not found", 404);
    await claimOpenRfq(tx, q.rfqId);
    if (q.status !== "RECEIVED") throw new HttpError(`Quote ${q.number} is ${q.status.toLowerCase()} — only a received quote can be rejected`, 409);
    const text = reason.startsWith(NOT_SELECTED_PREFIX) ? `Rejected: ${reason}` : reason;
    await tx.supplierQuote.update({ where: { id }, data: { status: "REJECTED", rejectionReason: text } });
    await audit(user.email, "REJECT", "SupplierQuote", id, tx);
  });
  return ok({ id });
}

export async function reinstateSupplierQuote(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const q = await tx.supplierQuote.findUnique({ where: { id } });
    if (!q) throw new HttpError("Supplier quote not found", 404);
    await claimOpenRfq(tx, q.rfqId);
    if (q.status !== "REJECTED") throw new HttpError(`Quote ${q.number} is not rejected`, 409);
    await tx.supplierQuote.update({ where: { id }, data: { status: "RECEIVED", rejectionReason: null } });
    await audit(user.email, "REINSTATE", "SupplierQuote", id, tx);
  });
  return ok({ id });
}

/* ───────── award → purchase orders ───────── */

const awardSchema = z.object({
  mode: z.union([z.literal("L1"), z.literal("manual"), z.literal(""), z.null()]).optional(),
  picks: z.array(z.object({ rfqLineId: idOpt, quoteId: idOpt, qty: numOpt, reason: txt(500) })).max(200).optional(),
  reason: txt(1000),
  version: txt(40),
});

function requirePurchasing(user: SessionUser): void {
  if (!can(user.role, "purchase-orders", "write")) {
    throw new HttpError(`Your role (${user.role}) cannot raise purchase orders — ask purchasing to award this RFQ`, 403);
  }
}

export type RaisedPos = {
  created: { id: number; number: string; partyId: number; partyName: string; total: number }[];
  failed: { partyId: number; partyName: string; error: string }[];
  requisitionOrdered: boolean;
};

export async function awardRfq(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  requirePurchasing(user);
  const input = parse(awardSchema, body);
  const rfq = await requireRfq(id);
  if (rfq.status === "AWARDED" || rfq.status === "CLOSED") throw new HttpError(`RFQ ${rfq.number} is already awarded`, 409);
  if (!rfqAllows(rfq.status, "award")) {
    throw new HttpError(`RFQ ${rfq.number} is ${rfqStatusPhrase(rfq.status)} — only an RFQ with supplier quotes can be awarded`, 409);
  }
  if (input.version && input.version !== rfq.updatedAt.toISOString()) {
    throw new HttpError("Quotes on this RFQ changed since you opened the comparison — reload and check the prices again", 409);
  }
  requireLiveRequisition(rfq, "awarding this RFQ");

  const cmp = comparisonOf(rfq, todayISO());
  const pickInput: AwardPickInput[] = input.mode === "L1"
    ? cmp.suggested.map((s) => ({ rfqLineId: s.rfqLineId, quoteId: s.quoteId }))
    : (input.picks ?? []).map((p) => ({ rfqLineId: p.rfqLineId ?? 0, quoteId: p.quoteId ?? 0, qty: p.qty, reason: p.reason || null }));
  if (input.mode === "L1" && !pickInput.length) throw new HttpError("There is no valid quote to award — every quote is expired or rejected", 422);
  const check = checkAwardPicks(cmp, pickInput);
  if (!check.ok) throw new HttpError(check.error, check.status);
  const picks = check.picks;
  // The requisition is marked ordered after the award, so its lines left out here are not bought
  // by this RFQ: that needs a recorded reason (and the requester is told which lines were left out).
  const leftOut = unawardedRequisitionLines(cmp, picks);
  const ordersRequisition = picks.some((p) => p.line.fromRequisition);
  if (ordersRequisition && leftOut.length && (nul(input.reason)?.length ?? 0) < MIN_REASON_LENGTH) {
    throw new HttpError(
      `${leftOut.length === 1 ? "Line" : "Lines"} ${leftOut.map((r) => r.lineNo).join(", ")} of requisition ${rfq.requisition?.number ?? ""} ${leftOut.length === 1 ? "is" : "are"} not awarded — the requisition is marked ordered after this award, so give the reason in the award note (at least ${MIN_REASON_LENGTH} characters)`,
      422,
    );
  }
  // Company policy (requireIndentForPo): every PO line comes from an approved indent, so an award
  // can buy requisition lines only, up to what is still unordered on them — checked before the
  // award is recorded rather than failing every purchase order afterwards.
  if ((await getControls()).requireIndentForPo) await assertIndentAward(rfq, picks);

  const groups = groupBySupplier(picks);
  const nameOf = (partyId: number) => rfq.quotes.find((q) => q.partyId === partyId)?.party.name ?? "the chosen supplier";
  const winners = groups.map((g) => nameOf(g.partyId)).join(", ");
  const overall = nul(input.reason) ?? (picks.every((p) => p.isL1)
    ? "Awarded to L1 (lowest landed cost)"
    : `Line-wise award: ${picks.filter((p) => !p.isL1).map((p) => `line ${p.lineNo} — ${p.reason}`).join("; ")}`);
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    // Claim on status and on the version the comparison was built from: a supplier added, a line
    // relinked or a quote revised since then makes the award fail instead of using stale prices.
    const claim = await tx.rfq.updateMany({
      where: { id, status: "QUOTED", updatedAt: rfq.updatedAt },
      data: { status: "AWARDED", awardedAt: now, awardedById: user.id, awardReason: overall.slice(0, 1000), updatedAt: now },
    });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} was just awarded or changed by someone else — reload it`, 409);
    if (rfq.requisition) {
      const req = await tx.purchaseRequisition.findUnique({ where: { id: rfq.requisition.id }, select: { status: true } });
      requireLiveRequisition(rfq, "awarding this RFQ", req?.status ?? null);
    }
    // A quote revised between loading and claiming would make the comparison stale.
    const fresh = await tx.supplierQuote.findMany({ where: { rfqId: id }, select: { id: true, updatedAt: true } });
    const stale = fresh.length !== rfq.quotes.length || fresh.some((f) => rfq.quotes.find((q) => q.id === f.id)?.updatedAt.getTime() !== f.updatedAt.getTime());
    if (stale) throw new HttpError("A quote changed while awarding — reload the comparison and try again", 409);

    await tx.supplierQuoteLine.updateMany({ where: { quote: { rfqId: id } }, data: { awarded: false, awardedQty: null, awardReason: null } });
    for (const p of picks) {
      await tx.supplierQuoteLine.update({
        where: { quoteId_rfqLineId: { quoteId: p.quoteId, rfqLineId: p.rfqLineId } },
        data: { awarded: true, awardedQty: p.qty, awardReason: p.reason },
      });
    }
    for (const q of rfq.quotes) {
      const won = picks.filter((p) => p.quoteId === q.id).length;
      if (won === 0 && isManuallyRejected(q)) continue;
      const status = quoteStatusAfterAward(q.lines.length, won);
      const rejectionReason = status === "REJECTED"
        ? `${NOT_SELECTED_PREFIX} — awarded to ${winners}${input.reason ? `: ${input.reason}` : ""}`.slice(0, 500)
        : null;
      await tx.supplierQuote.update({ where: { id: q.id }, data: { status, rejectionReason } });
      await audit(user.email, status === "REJECTED" ? "NOT_SELECTED" : "AWARD", "SupplierQuote", q.id, tx);
    }
    // Vendor price list: every quoted line; the awarded price wins over any newer quote.
    for (const q of rfq.quotes) {
      for (const l of q.lines) {
        const rl = rfq.lines.find((x) => x.id === l.rfqLineId);
        if (!rl?.itemId) continue;
        await recordVendorPrice(tx, {
          itemId: rl.itemId,
          partyId: q.partyId,
          rate: r2(netRate(Number(l.rate), Number(l.discountPct))),
          quotedAt: q.quoteDate,
          refNo: q.number,
          leadTimeDays: l.leadTimeDays ?? q.deliveryDays,
          moq: l.moq === null ? null : Number(l.moq),
          validUntil: q.validUntil,
          preferredVendorId: rl.item?.preferredVendorId ?? null,
          force: picks.some((p) => p.quoteId === q.id && p.rfqLineId === l.rfqLineId),
        });
      }
    }
    await audit(user.email, "AWARD", "Rfq", id, tx, {
      userId: user.id,
      details: {
        mode: input.mode || "manual",
        reason: overall.slice(0, 300),
        picks: picks.map((p) => ({ line: p.lineNo, quoteId: p.quoteId, qty: p.qty, l1: p.isL1 })),
        requisition: rfq.requisition?.number ?? null,
        leftOut: leftOut.map((r) => r.lineNo),
      },
    });
  });

  const raised = await raisePurchaseOrders(id, user);
  return ok({ id, status: "AWARDED", purchaseOrders: raised.created, failed: raised.failed, requisitionOrdered: raised.requisitionOrdered });
}

/** requireIndentForPo pre-check of an award (see awardRfq): 422 with the line and the quantity left. */
async function assertIndentAward(rfq: LoadedRfq, picks: { rfqLineId: number; lineNo: number; qty: number }[]): Promise<void> {
  const policy = "Company policy: purchase orders are raised from approved indents";
  const rfqLine = new Map(rfq.lines.map((l) => [l.id, l]));
  const free = picks.filter((p) => !rfqLine.get(p.rfqLineId)?.requisitionLineId);
  if (free.length) {
    const which = free.map((p) => `line ${p.lineNo}`).join(", ");
    throw new HttpError(
      `${policy} — ${which} ${free.length === 1 ? "is" : "are"} not on a requisition. Leave ${free.length === 1 ? "it" : "them"} out of the award, or raise an indent first`,
      422,
    );
  }
  const ids = [...new Set(picks.map((p) => rfqLine.get(p.rfqLineId)!.requisitionLineId as number))];
  const rows = await prisma.purchaseRequisitionLine.findMany({ where: { id: { in: ids } }, select: { id: true, qty: true, orderedQty: true } });
  const leftOf = new Map(rows.map((r) => [r.id, r3(Math.max(0, Number(r.qty) - Number(r.orderedQty)))]));
  for (const p of picks) {
    const left = leftOf.get(rfqLine.get(p.rfqLineId)!.requisitionLineId as number) ?? 0;
    if (p.qty > left + 0.0005) {
      throw new HttpError(
        `${policy} — line ${p.lineNo} awards ${r3(p.qty)} but only ${left} is left on requisition ${rfq.requisition?.number ?? ""}. Award at most ${left}, or raise an indent for the rest`,
        422,
      );
    }
  }
}

/** A supplier claim older than this with no linked PO is treated as abandoned (its request died). */
const PO_CLAIM_STALE_MS = 2 * 60 * 1000;

/**
 * A purchase order already raised for this quote but not linked to any RFQ supplier — left behind
 * when a request created the PO and then failed (or died) before linking it. Its notes carry
 * "quote SQ-…" followed by "." or " (supplier ref …)" (see buildPoBody).
 */
async function findUnlinkedPo(partyId: number, quoteNumber: string): Promise<{ id: number } | null> {
  const needle = `quote ${quoteNumber}`;
  const rows = await prisma.purchaseOrder.findMany({
    where: { partyId, status: { not: "CANCELLED" }, notes: { contains: needle }, rfqSuppliers: { none: {} } },
    orderBy: { id: "desc" },
    select: { id: true, notes: true },
    take: 10,
  });
  const exact = new RegExp(`${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[. ]|$)`);
  return rows.find((r) => exact.test(r.notes ?? "")) ?? null;
}

/** Link a raised PO to the supplier row and record the ordered price on the vendor price list. */
async function linkPurchaseOrder(
  sup: { id: number },
  q: { partyId: number; party: { name: string } },
  poId: number,
  poLines: PoLineInput[],
  user: SessionUser,
): Promise<RaisedPos["created"][number] | null> {
  return prisma.$transaction(async (tx) => {
    const res = await tx.rfqSupplier.updateMany({ where: { id: sup.id, purchaseOrderId: null }, data: { purchaseOrderId: poId, status: "AWARDED" } });
    if (res.count !== 1) return null; // linked meanwhile by another request
    const order = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, select: { id: true, number: true, total: true } });
    for (const l of poLines) {
      await tx.itemVendor.updateMany({
        where: { itemId: l.itemId, partyId: q.partyId },
        data: { lastSource: "PO", lastRefNo: order.number, lastRate: r2(netRate(l.rate, l.discountPct)) },
      });
    }
    await audit(user.email, "CREATE_PO", "RfqSupplier", sup.id, tx);
    return { id: order.id, number: order.number, partyId: q.partyId, partyName: q.party.name, total: Number(order.total) };
  });
}

/**
 * Round 6: the PO charges of an awarded quote. Freight billed with the goods is part of a composite
 * supply (lib/rfq.ts), so freight and the other charges (packing & forwarding) take the GST rate of the
 * awarded lines — the highest when they differ — or 18 % when that is not a standard PO rate.
 */
export function awardCharges(freight: number, otherCharges: number, lineGstRates: number[]): {
  freight?: number; freightGstRate?: number; pnf?: number; pnfGstRate?: number;
} {
  const top = lineGstRates.filter((r) => Number.isFinite(r) && r >= 0).reduce((m, r) => Math.max(m, r), -1);
  const gst = top >= 0 && isStandardPoGstRate(top) ? top : DEFAULT_CHARGE_GST_RATE;
  return {
    ...(freight > 0 ? { freight: r2(freight), freightGstRate: gst } : {}),
    ...(otherCharges > 0 ? { pnf: r2(otherCharges), pnfGstRate: gst } : {}),
  };
}

/**
 * One purchase order per awarded supplier through createDoc("purchase-orders"). Each supplier is
 * claimed first (RESPONDED → AWARDED with no PO yet, plus a PO_CLAIM audit row) so a double click
 * raises one PO; a failed PO releases the claim so "Create purchase orders" can retry. A PO that
 * was raised but never linked (the request failed or died after createDoc) is found and linked
 * instead of raising a second one, and a claim abandoned for over two minutes is released.
 * Afterwards an approved requisition is marked ORDERED with the first PO that carries its lines.
 */
export async function raisePurchaseOrders(rfqId: number, user: SessionUser): Promise<RaisedPos> {
  const rfq = await requireRfq(rfqId);
  const today = todayISO();
  const created: RaisedPos["created"] = [];
  const failed: RaisedPos["failed"] = [];
  const lineNo = new Map(rfq.lines.map((l, i) => [l.id, i + 1]));
  const rfqLineByNo = new Map(rfq.lines.map((l, i) => [i + 1, l]));

  for (const q of rfq.quotes) {
    const won = q.lines.filter((l) => l.awarded);
    if (!won.length) continue;
    const sup = rfq.suppliers.find((s) => s.partyId === q.partyId);
    if (!sup || sup.purchaseOrderId) continue;
    const fail = (error: string) => failed.push({ partyId: q.partyId, partyName: q.party.name, error });

    const poLines: PoLineInput[] = won.map((l) => {
      const rl = rfq.lines.find((x) => x.id === l.rfqLineId);
      return {
        lineNo: lineNo.get(l.rfqLineId) ?? 0,
        itemId: rl?.itemId ?? 0,
        description: rl?.description ?? "",
        make: l.make,
        qty: Number(l.awardedQty ?? l.qty ?? rl?.qty ?? 0),
        rate: Number(l.rate),
        discountPct: Number(l.discountPct),
        gstRate: Number(l.gstRate),
        leadTimeDays: l.leadTimeDays,
        requiredBy: dayKey(rl?.requiredBy),
        reason: l.awardReason,
      };
    }).sort((a, b) => a.lineNo - b.lineNo);

    // A PO already raised for this quote but left unlinked: link it rather than raise another.
    const orphan = await findUnlinkedPo(q.partyId, q.number);
    if (orphan) {
      try {
        const linked = await linkPurchaseOrder(sup, q, orphan.id, poLines, user);
        if (linked) created.push(linked);
      } catch (e) {
        fail(`The purchase order was raised but could not be linked to the RFQ (${e instanceof Error ? e.message : "database busy"}) — use “Create purchase orders” again`);
      }
      continue;
    }
    if (sup.status === "AWARDED") {
      // Claimed by an earlier request that has not linked a PO: still running, or died mid-way.
      const lastClaim = await prisma.auditLog.findFirst({
        where: { entity: "RfqSupplier", entityId: sup.id, action: "PO_CLAIM" },
        orderBy: { id: "desc" },
        select: { createdAt: true },
      });
      if (lastClaim && Date.now() - lastClaim.createdAt.getTime() < PO_CLAIM_STALE_MS) {
        fail("A purchase order for this supplier is being raised by another request — reload the RFQ in a minute");
        continue;
      }
      await prisma.rfqSupplier.updateMany({ where: { id: sup.id, status: "AWARDED", purchaseOrderId: null }, data: { status: "RESPONDED" } });
    }
    const claimed = await prisma.$transaction(async (tx) => {
      const claim = await tx.rfqSupplier.updateMany({ where: { id: sup.id, status: "RESPONDED", purchaseOrderId: null }, data: { status: "AWARDED" } });
      if (claim.count !== 1) return false;
      await audit(user.email, "PO_CLAIM", "RfqSupplier", sup.id, tx);
      return true;
    });
    if (!claimed) {
      fail("A purchase order for this supplier is being raised by another request — reload the RFQ in a minute");
      continue;
    }

    let poId: number | null = null;
    let error = "";
    if (poLines.some((l) => !l.itemId)) {
      error = "An awarded line is not linked to an item";
    } else {
      const body = buildPoBody({
        rfqNumber: rfq.number,
        requisitionNumber: rfq.requisition?.number ?? null,
        quote: {
          number: q.number,
          quoteRef: q.quoteRef,
          partyId: q.partyId,
          deliveryDays: q.deliveryDays,
          freight: Number(q.freight),
          otherCharges: Number(q.otherCharges),
          paymentTerms: q.paymentTerms,
          deliveryTerms: q.deliveryTerms,
          warranty: q.warranty,
        },
        lines: poLines,
        today,
      });
      // Round 3: a line bought for a requisition line claims it (orderedQty), which also meets
      // Company.requireIndentForPo; a quantity above what is left goes on a line without the link.
      const links = poLines.map((p) => rfqLineByNo.get(p.lineNo)?.requisitionLineId ?? null);
      const reqLineIds = [...new Set(links.filter((x): x is number => typeof x === "number"))];
      const left = new Map<number, number>();
      if (reqLineIds.length) {
        const rows = await prisma.purchaseRequisitionLine.findMany({ where: { id: { in: reqLineIds } }, select: { id: true, qty: true, orderedQty: true } });
        for (const r of rows) left.set(r.id, r3(Math.max(0, Number(r.qty) - Number(r.orderedQty))));
      }
      const poBody = {
        ...linkIndentLines(body, links, left),
        ...(rfq.requisition?.projectId ? { projectId: rfq.requisition.projectId } : {}),
        // Round 6: the quote's freight and other (packing & forwarding) charges become PO charges.
        ...awardCharges(Number(q.freight), Number(q.otherCharges), poLines.map((l) => l.gstRate)),
      };
      try {
        const res = await createDoc("purchase-orders", poBody as unknown as Record<string, unknown>, user, { rfqId: rfq.id });
        const data = (await res.json().catch(() => ({}))) as { id?: unknown; error?: unknown };
        const newId = posInt(data.id);
        if (res.ok && newId) poId = newId;
        else error = typeof data.error === "string" ? data.error : `Purchase order failed (HTTP ${res.status})`;
      } catch (e) {
        error = e instanceof Error ? e.message : "Purchase order could not be created";
      }
    }

    if (!poId) {
      await prisma.$transaction(async (tx) => {
        await tx.rfqSupplier.updateMany({ where: { id: sup.id, status: "AWARDED", purchaseOrderId: null }, data: { status: "RESPONDED" } });
        await audit(user.email, "PO_FAILED", "RfqSupplier", sup.id, tx, { userId: user.id, details: { partyId: q.partyId, error: error.slice(0, 500) } });
      });
      fail(error);
      continue;
    }
    try {
      const linked = await linkPurchaseOrder(sup, q, poId, poLines, user);
      if (linked) created.push(linked);
    } catch (e) {
      // The PO exists; the supplier stays claimed and the next "Create purchase orders" links it.
      fail(`The purchase order was raised but could not be linked to the RFQ (${e instanceof Error ? e.message : "database busy"}) — use “Create purchase orders” again`);
    }
  }

  let requisitionOrdered = false;
  const req = rfq.requisition;
  if (req && req.status === "APPROVED") {
    // Only POs carrying requisition lines order the requisition (a PO for a free-text extra does not).
    const reqLineIds = new Set(rfq.lines.filter((l) => l.requisitionLineId !== null).map((l) => l.id));
    const reqWinners = new Set(rfq.quotes.filter((q) => q.lines.some((l) => l.awarded && reqLineIds.has(l.rfqLineId))).map((q) => q.partyId));
    const linked = (await prisma.rfqSupplier.findMany({
      where: { rfqId, purchaseOrderId: { not: null } },
      orderBy: { purchaseOrderId: "asc" },
      select: { partyId: true, purchaseOrderId: true, purchaseOrder: { select: { number: true } } },
    })).filter((l) => reqWinners.has(l.partyId));
    if (linked.length) {
      // Requisition lines nobody won are not ordered by this RFQ: tell the requester which.
      const awardedLineIds = new Set(rfq.quotes.flatMap((q) => q.lines.filter((l) => l.awarded).map((l) => l.rfqLineId)));
      const leftOut = rfq.lines.filter((l) => l.requisitionLineId !== null && !awardedLineIds.has(l.id));
      const notOrdered = leftOut.length
        ? `. Not ordered: ${leftOut.map((l) => l.item?.code ?? l.description).join(", ")}${rfq.awardReason ? ` (${rfq.awardReason})` : ""} — raise a new requisition if still needed`
        : "";
      // Lines left out of the award were closed with the award note; every other requisition line
      // must be on order in full (orderedQty) before the requisition counts as ORDERED.
      const closedByNote = new Set(leftOut.map((l) => l.requisitionLineId as number));
      await prisma.$transaction(async (tx) => {
        const lines = await tx.purchaseRequisitionLine.findMany({ where: { requisitionId: req.id }, select: { id: true, qty: true, orderedQty: true } });
        if (lines.some((l) => !closedByNote.has(l.id) && Number(l.orderedQty) < Number(l.qty) - 0.0005)) return;
        const res = await tx.purchaseRequisition.updateMany({
          where: { id: req.id, status: "APPROVED" },
          data: { status: "ORDERED", purchaseOrderId: linked[0].purchaseOrderId },
        });
        if (res.count !== 1) return;
        requisitionOrdered = true;
        await audit(user.email, "CONVERT", "PurchaseRequisition", req.id, tx, {
          userId: user.id,
          details: { rfq: rfq.number, purchaseOrders: linked.map((l) => l.purchaseOrder?.number).filter(Boolean), leftOut: leftOut.map((l) => l.item?.code ?? l.description) },
        });
        if (req.requestedById && req.requestedById !== user.id) {
          await notifyUsers([req.requestedById], {
            type: "INFO",
            title: `Requisition ${req.number} ordered`,
            body: `RFQ ${rfq.number} was awarded — ${linked.map((l) => l.purchaseOrder?.number).filter(Boolean).join(", ")} raised${notOrdered}`.slice(0, 1000),
            link: `/requisitions/${req.id}`,
          }, tx);
        }
      });
    }
  }
  return { created, failed, requisitionOrdered };
}

/** Suppliers that won lines but have no purchase order yet. */
function pendingPoSuppliers(rfq: LoadedRfq) {
  return rfq.suppliers.filter((s) => !s.purchaseOrderId && rfq.quotes.some((q) => q.partyId === s.partyId && q.lines.some((l) => l.awarded)));
}

export async function createRfqPurchaseOrders(id: number, user: SessionUser): Promise<Response> {
  requirePurchasing(user);
  const rfq = await requireRfq(id);
  requireAllowed(rfq, "createPos");
  if (!pendingPoSuppliers(rfq).length) throw new HttpError("Every awarded supplier already has a purchase order", 409);
  const raised = await raisePurchaseOrders(id, user);
  return ok({ id, purchaseOrders: raised.created, failed: raised.failed, requisitionOrdered: raised.requisitionOrdered });
}

export async function closeRfq(id: number, user: SessionUser): Promise<Response> {
  const rfq = await requireRfq(id);
  requireAllowed(rfq, "close");
  const pending = pendingPoSuppliers(rfq);
  if (pending.length) {
    throw new HttpError(`${pending.map((s) => s.party.name).join(", ")} ${pending.length === 1 ? "has" : "have"} no purchase order yet — create the purchase orders first`, 409);
  }
  await prisma.$transaction(async (tx) => {
    const claim = await tx.rfq.updateMany({ where: { id, status: "AWARDED" }, data: { status: "CLOSED", closedAt: new Date() } });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed — reload and try again`, 409);
    await audit(user.email, "CLOSE", "Rfq", id, tx);
  });
  return ok({ id, status: "CLOSED" });
}

export async function cancelRfq(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parse(reasonSchema, body);
  const rfq = await requireRfq(id);
  if (rfq.status === "CANCELLED") throw new HttpError(`RFQ ${rfq.number} is already cancelled`, 409);
  requireAllowed(rfq, "cancel");
  if (reason.length < MIN_REASON_LENGTH) throw new HttpError(`Give a reason for cancelling the RFQ (at least ${MIN_REASON_LENGTH} characters)`, 422);
  const livePoError = (numbers: string[]) =>
    new HttpError(`Purchase orders ${numbers.join(", ")} were raised from this RFQ — cancel those purchase orders instead`, 409);
  const livePos = rfq.suppliers.filter((s) => s.purchaseOrder && s.purchaseOrder.status !== "CANCELLED");
  if (livePos.length) throw livePoError(livePos.map((s) => s.purchaseOrder?.number ?? ""));
  if (rfq.status === "AWARDED") {
    // A PO raised for an awarded quote but never linked (its request failed after createDoc) is live too.
    for (const q of rfq.quotes) {
      if (!q.lines.some((l) => l.awarded)) continue;
      const orphan = await findUnlinkedPo(q.partyId, q.number);
      if (orphan) {
        const po = await prisma.purchaseOrder.findUnique({ where: { id: orphan.id }, select: { number: true } });
        throw livePoError([po?.number ?? `#${orphan.id}`]);
      }
    }
  }
  await prisma.$transaction(async (tx) => {
    const claim = await tx.rfq.updateMany({ where: { id, status: rfq.status }, data: { status: "CANCELLED", cancelReason: reason } });
    if (claim.count !== 1) throw new HttpError(`RFQ ${rfq.number} changed — reload and try again`, 409);
    if (rfq.status === "AWARDED") {
      // Re-check under the claim: a PO raised (or being raised) since the checks above blocks the cancel.
      const raised = await tx.rfqSupplier.findMany({
        where: { rfqId: id, purchaseOrder: { status: { not: "CANCELLED" } } },
        select: { purchaseOrder: { select: { number: true } } },
      });
      if (raised.length) throw livePoError(raised.map((s) => s.purchaseOrder?.number ?? ""));
      const claimedIds = (await tx.rfqSupplier.findMany({ where: { rfqId: id, status: "AWARDED", purchaseOrderId: null }, select: { id: true } })).map((s) => s.id);
      if (claimedIds.length) {
        const recent = await tx.auditLog.count({
          where: { entity: "RfqSupplier", entityId: { in: claimedIds }, action: "PO_CLAIM", createdAt: { gte: new Date(Date.now() - PO_CLAIM_STALE_MS) } },
        });
        if (recent) throw new HttpError("A purchase order is being raised from this RFQ right now — wait a minute, reload and try again", 409);
      }
      await tx.supplierQuoteLine.updateMany({ where: { quote: { rfqId: id } }, data: { awarded: false, awardedQty: null, awardReason: null } });
      await tx.supplierQuote.updateMany({ where: { rfqId: id, status: { in: ["AWARDED", "PARTIALLY_AWARDED"] } }, data: { status: "RECEIVED" } });
      await tx.supplierQuote.updateMany({ where: { rfqId: id, status: "REJECTED", rejectionReason: { startsWith: NOT_SELECTED_PREFIX } }, data: { status: "RECEIVED", rejectionReason: null } });
      await tx.rfqSupplier.updateMany({ where: { rfqId: id, status: "AWARDED" }, data: { status: "RESPONDED" } });
    }
    await audit(user.email, "CANCEL", "Rfq", id, tx);
  });
  return ok({ id, status: "CANCELLED" });
}

/* ───────── vendor price list (ItemVendor) ───────── */

const itemVendorSchema = z.object({
  itemId: idOpt,
  partyId: idOpt,
  vendorItemCode: txt(60),
  lastRate: numOpt,
  leadTimeDays: numOpt,
  moq: numOpt,
  isPreferred: boolOpt,
  isActive: boolOpt,
  validUntil: txt(40),
  notes: txt(500),
});

/**
 * Make a vendor the item's one preferred vendor (Item.preferredVendorId, which MRP reads first, and
 * the row flags kept in step), or stop it being preferred. Unticking the preferred vendor leaves the
 * item with none — a stale flag on another row must not silently become the preferred vendor.
 */
async function setPreferred(tx: Tx, itemId: number, partyId: number, preferred: boolean): Promise<void> {
  if (preferred) {
    await tx.itemVendor.updateMany({ where: { itemId, partyId: { not: partyId }, isPreferred: true }, data: { isPreferred: false } });
    await tx.itemVendor.updateMany({ where: { itemId, partyId }, data: { isPreferred: true } });
    await tx.item.update({ where: { id: itemId }, data: { preferredVendorId: partyId } });
    return;
  }
  await tx.itemVendor.updateMany({ where: { itemId, partyId }, data: { isPreferred: false } });
  const cleared = await tx.item.updateMany({ where: { id: itemId, preferredVendorId: partyId }, data: { preferredVendorId: null } });
  const item = await tx.item.findUnique({ where: { id: itemId }, select: { preferredVendorId: true } });
  if (cleared.count || !item?.preferredVendorId) {
    await tx.itemVendor.updateMany({ where: { itemId, isPreferred: true }, data: { isPreferred: false } });
  }
}

export async function createItemVendor(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(itemVendorSchema, body);
  if (!input.itemId) throw new HttpError("Choose the item", 422);
  if (!input.partyId) throw new HttpError("Choose the vendor", 422);
  const itemId = input.itemId;
  const partyId = input.partyId;
  const [item, party] = await Promise.all([
    prisma.item.findUnique({ where: { id: itemId }, select: { id: true, code: true, isActive: true, preferredVendorId: true } }),
    prisma.party.findUnique({ where: { id: partyId }, select: { id: true, name: true, type: true, isActive: true } }),
  ]);
  if (!item || !item.isActive) throw new HttpError("Choose an active item", 422);
  if (!party || party.type === "CUSTOMER" || !party.isActive) throw new HttpError("Choose an active supplier", 422);
  const isActive = input.isActive ?? true;
  // The item master already naming this vendor keeps it preferred (an unticked box on a new row
  // must not clear the item's preferred vendor).
  const isPreferred = input.isPreferred === true || item.preferredVendorId === partyId;
  if (isPreferred && !isActive) throw new HttpError("An inactive vendor cannot be the preferred vendor", 422);
  const lastRate = input.lastRate === null ? null : money(input.lastRate, "Rate");
  if (input.moq !== null && !(input.moq > 0)) throw new HttpError("The minimum order quantity must be more than zero", 422);
  const created = await prisma.$transaction(async (tx) => {
    const dup = await tx.itemVendor.findUnique({ where: { itemId_partyId: { itemId, partyId } }, select: { id: true } });
    if (dup) throw new HttpError(`${party.name} is already on the price list for ${item.code} — edit that row`, 409);
    const row = await tx.itemVendor.create({
      data: {
        itemId,
        partyId,
        vendorItemCode: nul(input.vendorItemCode),
        lastRate,
        lastQuotedAt: lastRate === null ? null : businessDay(),
        lastSource: lastRate === null ? null : "MANUAL",
        leadTimeDays: wholeDays(input.leadTimeDays, "Lead time"),
        moq: input.moq === null ? null : r3(input.moq),
        isPreferred,
        isActive,
        validUntil: dayValue(input.validUntil, "valid-until date"),
        notes: nul(input.notes),
      },
    });
    if (isPreferred) await setPreferred(tx, itemId, partyId, true);
    await audit(user.email, "CREATE", "ItemVendor", row.id, tx);
    return row;
  });
  return ok({ id: created.id }, 201);
}

export async function updateItemVendor(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(itemVendorSchema, body);
  const row = await prisma.itemVendor.findUnique({ where: { id }, include: { item: { select: { code: true, preferredVendorId: true } }, party: { select: { name: true } } } });
  if (!row) throw new HttpError("Price list row not found", 404);
  if ((input.itemId && input.itemId !== row.itemId) || (input.partyId && input.partyId !== row.partyId)) {
    throw new HttpError("The item and vendor of a price list row cannot change — add a new row instead", 422);
  }
  // The item master is the source of truth; a row flag left behind when the master changed elsewhere
  // (the item form) is stale and is normalised by this save instead of overriding the master.
  const wasPreferred = isPreferredVendor(row, row.item.preferredVendorId);
  const isActive = has(body, "isActive") ? input.isActive ?? true : row.isActive;
  const isPreferred = has(body, "isPreferred") ? input.isPreferred ?? false : wasPreferred;
  if (isPreferred && !isActive) throw new HttpError("An inactive vendor cannot be the preferred vendor — untick preferred first", 422);
  const data: Prisma.ItemVendorUpdateInput = { isActive, isPreferred };
  if (has(body, "vendorItemCode")) data.vendorItemCode = nul(input.vendorItemCode);
  if (has(body, "leadTimeDays")) data.leadTimeDays = wholeDays(input.leadTimeDays, "Lead time");
  if (has(body, "moq")) {
    if (input.moq !== null && !(input.moq > 0)) throw new HttpError("The minimum order quantity must be more than zero", 422);
    data.moq = input.moq === null ? null : r3(input.moq);
  }
  if (has(body, "validUntil")) data.validUntil = dayValue(input.validUntil, "valid-until date");
  if (has(body, "notes")) data.notes = nul(input.notes);
  if (has(body, "lastRate")) {
    const rate = input.lastRate === null ? null : money(input.lastRate, "Rate");
    const before = row.lastRate === null ? null : Number(row.lastRate);
    if (rate !== before) {
      data.lastRate = rate;
      data.lastSource = rate === null ? null : "MANUAL";
      data.lastQuotedAt = rate === null ? null : businessDay();
      data.lastRefNo = null;
    }
  }
  await prisma.$transaction(async (tx) => {
    await tx.itemVendor.update({ where: { id }, data });
    if (isPreferred !== wasPreferred || (isPreferred && row.item.preferredVendorId !== row.partyId)) await setPreferred(tx, row.itemId, row.partyId, isPreferred);
    await audit(user.email, "UPDATE", "ItemVendor", id, tx);
  });
  return ok({ id });
}

export async function deleteItemVendor(id: number, user: SessionUser): Promise<Response> {
  const row = await prisma.itemVendor.findUnique({ where: { id }, include: { item: { select: { code: true, preferredVendorId: true } }, party: { select: { name: true } } } });
  if (!row) throw new HttpError("Price list row not found", 404);
  if (isPreferredVendor(row, row.item.preferredVendorId)) {
    throw new HttpError(`${row.party.name} is the preferred vendor for ${row.item.code} — make another vendor preferred (or untick preferred) first`, 409);
  }
  await prisma.$transaction(async (tx) => {
    await tx.itemVendor.delete({ where: { id } });
    await audit(user.email, "DELETE", "ItemVendor", id, tx);
  });
  return ok({ ok: true });
}

/* ───────── reads (API + pages) ───────── */

const RFQ_STATUS_SET = new Set<string>(["DRAFT", "SENT", "QUOTED", "AWARDED", "CLOSED", "CANCELLED"]);
const QUOTE_STATUS_SET = new Set<string>(["RECEIVED", "AWARDED", "PARTIALLY_AWARDED", "REJECTED"]);

export type RfqListRow = {
  id: number;
  number: string;
  date: string;
  dueDate: string | null;
  status: RfqStatusName;
  requisition: string | null;
  requisitionId: number | null;
  lines: number;
  firstLine: string;
  suppliers: number;
  quoted: number;
  declined: number;
  lowestLanded: number | null;
  lowestSupplier: string | null;
  supplierNames: string[];
  purchaseOrders: string[];
};

export async function listRfqs(params: URLSearchParams): Promise<RfqListRow[]> {
  const status = params.get("status") ?? "";
  const supplierId = posInt(params.get("supplierId"));
  const requisitionId = posInt(params.get("requisitionId"));
  const q = (params.get("q") ?? "").trim();
  const where: Prisma.RfqWhereInput = {
    ...(RFQ_STATUS_SET.has(status) ? { status: status as RfqStatusName } : {}),
    ...(supplierId ? { suppliers: { some: { partyId: supplierId } } } : {}),
    ...(requisitionId ? { requisitionId } : {}),
    ...(q ? {
      OR: [
        { number: { contains: q } },
        { notes: { contains: q } },
        { lines: { some: { description: { contains: q } } } },
        { suppliers: { some: { party: { name: { contains: q } } } } },
      ],
    } : {}),
  };
  const rows = await prisma.rfq.findMany({
    where,
    orderBy: { id: "desc" },
    take: 1000,
    include: {
      requisition: { select: { id: true, number: true } },
      lines: { orderBy: [{ sequence: "asc" }, { id: "asc" }], select: { description: true, item: { select: { code: true } } } },
      suppliers: { select: { status: true, party: { select: { name: true } }, purchaseOrder: { select: { number: true } } } },
      quotes: { select: { id: true, status: true, rejectionReason: true, landedTotal: true, validUntil: true, party: { select: { name: true } }, _count: { select: { lines: true } } } },
    },
  });
  const today = todayISO();
  return rows.map((r) => {
    // Like the comparison's "lowest": valid quotes that price every line — a partial quote is not
    // cheaper just because it leaves lines out.
    const valid = r.quotes.filter((x) => !isManuallyRejected(x)
      && !(x.validUntil && (dayKey(x.validUntil) as string) < today && (r.status === "SENT" || r.status === "QUOTED"))
      && r.lines.length > 0 && x._count.lines >= r.lines.length);
    const best = [...valid].sort((a, b) => Number(a.landedTotal) - Number(b.landedTotal) || a.id - b.id)[0];
    const first = r.lines[0];
    return {
      id: r.id,
      number: r.number,
      date: dayKey(r.date) as string,
      dueDate: dayKey(r.dueDate),
      status: r.status,
      requisition: r.requisition?.number ?? null,
      requisitionId: r.requisition?.id ?? null,
      lines: r.lines.length,
      firstLine: first ? `${first.item?.code ? `${first.item.code} · ` : ""}${first.description}${r.lines.length > 1 ? ` +${r.lines.length - 1} more` : ""}` : "-",
      suppliers: r.suppliers.length,
      quoted: r.quotes.length,
      declined: r.suppliers.filter((s) => s.status === "DECLINED").length,
      lowestLanded: best ? Number(best.landedTotal) : null,
      lowestSupplier: best?.party.name ?? null,
      supplierNames: r.suppliers.map((s) => s.party.name),
      purchaseOrders: r.suppliers.map((s) => s.purchaseOrder?.number).filter((x): x is string => Boolean(x)),
    };
  });
}

export async function listSupplierQuotes(params: URLSearchParams) {
  const rfqId = posInt(params.get("rfqId"));
  const partyId = posInt(params.get("partyId"));
  const status = params.get("status") ?? "";
  return prisma.supplierQuote.findMany({
    where: {
      ...(rfqId ? { rfqId } : {}),
      ...(partyId ? { partyId } : {}),
      ...(QUOTE_STATUS_SET.has(status) ? { status: status as SupplierQuoteStatus } : {}),
    },
    orderBy: { id: "desc" },
    take: 1000,
    include: { party: { select: { id: true, code: true, name: true } }, rfq: { select: { id: true, number: true, status: true } } },
  });
}

export async function getSupplierQuote(id: number) {
  return prisma.supplierQuote.findUnique({
    where: { id },
    include: {
      party: { select: partySelect },
      rfq: { include: { lines: { orderBy: [{ sequence: "asc" }, { id: "asc" }], include: { item: { select: { id: true, code: true, name: true, gstRate: true, hsnCode: true } } } } } },
      lines: { orderBy: { id: "asc" } },
    },
  });
}

const itemVendorInclude = {
  item: { select: { id: true, code: true, name: true, preferredVendorId: true, purchaseRate: true, uom: { select: { code: true } } } },
  party: { select: { id: true, code: true, name: true, isActive: true } },
} satisfies Prisma.ItemVendorInclude;

/**
 * Vendor price list rows, each with `preferred` worked out from the item master (see
 * isPreferredVendor), ordered by item, the preferred vendor first, then the cheapest rate.
 */
export async function listItemVendors(params: URLSearchParams) {
  const itemId = posInt(params.get("itemId"));
  const partyId = posInt(params.get("partyId"));
  const q = (params.get("q") ?? "").trim();
  const preferredOnly = params.get("preferred") === "1";
  const rows = await prisma.itemVendor.findMany({
    where: {
      AND: [
        itemId ? { itemId } : {},
        partyId ? { partyId } : {},
        // Narrowed further below: the item master decides which of these rows is preferred.
        preferredOnly ? { OR: [{ isPreferred: true }, { item: { preferredVendorId: { not: null } } }] } : {},
        params.get("active") === "1" ? { isActive: true } : {},
        q ? { OR: [{ item: { code: { contains: q } } }, { item: { name: { contains: q } } }, { party: { name: { contains: q } } }, { vendorItemCode: { contains: q } }] } : {},
      ],
    },
    orderBy: [{ item: { code: "asc" } }, { lastRate: "asc" }, { id: "asc" }],
    take: 2000,
    include: itemVendorInclude,
  });
  const out = rows
    .map((r) => ({ ...r, preferred: isPreferredVendor(r, r.item.preferredVendorId) }))
    .filter((r) => !preferredOnly || r.preferred);
  const rateOf = (r: { lastRate: Prisma.Decimal | null }) => (r.lastRate === null ? Infinity : Number(r.lastRate));
  return out.sort((a, b) =>
    (a.item.code < b.item.code ? -1 : a.item.code > b.item.code ? 1 : 0)
    || Number(b.preferred) - Number(a.preferred)
    || rateOf(a) - rateOf(b)
    || a.id - b.id);
}

export async function getItemVendor(id: number) {
  const row = await prisma.itemVendor.findUnique({ where: { id }, include: itemVendorInclude });
  return row ? { ...row, preferred: isPreferredVendor(row, row.item.preferredVendorId) } : null;
}

/** Items and suppliers for the RFQ form. */
export async function rfqFormOptions() {
  const [items, suppliers] = await Promise.all([
    prisma.item.findMany({
      where: { isActive: true },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, gstRate: true, purchaseRate: true, preferredVendorId: true, size: true, metal: true, drawingNo: true, brand: true, uom: { select: { code: true } } },
    }),
    prisma.party.findMany({
      where: { isActive: true, type: { in: ["SUPPLIER", "BOTH"] } },
      orderBy: { name: "asc" },
      select: { id: true, code: true, name: true, email: true, city: true, stateCode: true },
    }),
  ]);
  return {
    items: items.map((i) => ({
      id: i.id,
      code: i.code,
      name: i.name,
      uom: i.uom?.code ?? null,
      gstRate: Number(i.gstRate),
      purchaseRate: i.purchaseRate === null ? null : Number(i.purchaseRate),
      preferredVendorId: i.preferredVendorId,
      spec: [i.metal, i.size ? `size ${i.size}` : null, i.drawingNo ? `drawing ${i.drawingNo}` : null, i.brand ? `make ${i.brand}` : null].filter(Boolean).join(" · "),
    })),
    suppliers: suppliers.map((s) => ({ id: s.id, code: s.code, name: s.name, email: s.email, city: s.city, stateCode: s.stateCode })),
  };
}

export type SupplierSuggestion = { partyId: number; reasons: string[] };

/** Suppliers worth inviting for these items: line vendors, preferred vendors and the vendor price list. */
export async function suggestSuppliers(itemIds: number[], lineVendors: { itemId: number; vendorId: number | null }[] = []): Promise<SupplierSuggestion[]> {
  const ids = [...new Set(itemIds.filter((x) => x > 0))];
  if (!ids.length) return [];
  const [items, priceRows] = await Promise.all([
    prisma.item.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, preferredVendorId: true } }),
    prisma.itemVendor.findMany({ where: { itemId: { in: ids }, isActive: true }, select: { itemId: true, partyId: true, lastRate: true, isPreferred: true, item: { select: { code: true } } } }),
  ]);
  const map = new Map<number, Set<string>>();
  const add = (partyId: number | null | undefined, reason: string) => {
    if (!partyId) return;
    if (!map.has(partyId)) map.set(partyId, new Set());
    map.get(partyId)!.add(reason);
  };
  for (const lv of lineVendors) add(lv.vendorId, `vendor named on the requisition for ${items.find((i) => i.id === lv.itemId)?.code ?? "an item"}`);
  for (const i of items) add(i.preferredVendorId, `preferred vendor for ${i.code}`);
  for (const r of priceRows) add(r.partyId, r.lastRate !== null ? `on the price list for ${r.item.code} at ₹${Number(r.lastRate).toLocaleString("en-IN")}` : `on the price list for ${r.item.code}`);
  const active = await prisma.party.findMany({ where: { id: { in: [...map.keys()] }, isActive: true, type: { in: ["SUPPLIER", "BOTH"] } }, select: { id: true } });
  const ok2 = new Set(active.map((p) => p.id));
  return [...map.entries()].filter(([id]) => ok2.has(id)).map(([partyId, reasons]) => ({ partyId, reasons: [...reasons] }));
}

export type RequisitionPrefill = {
  requisition: { id: number; number: string; status: string; purpose: string | null; department: string | null; requiredBy: string | null } | null;
  error: string | null;
  lines: { itemId: number; description: string; qty: number; uom: string | null; requiredBy: string | null; specs: string; requisitionLineId: number }[];
  suggestions: SupplierSuggestion[];
};

/** Lines and supplier suggestions for /rfqs/new?requisitionId=ID. */
export async function requisitionPrefill(requisitionId: number): Promise<RequisitionPrefill> {
  const req = await prisma.purchaseRequisition.findUnique({
    where: { id: requisitionId },
    include: {
      department: { select: { name: true } },
      lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true, size: true, metal: true, drawingNo: true, uom: { select: { code: true } } } } } },
      rfqs: { where: { status: { in: RFQ_ACTIVE_STATUSES } }, select: { id: true, number: true } },
    },
  });
  if (!req) return { requisition: null, error: "That requisition does not exist.", lines: [], suggestions: [] };
  const head = { id: req.id, number: req.number, status: req.status, purpose: req.purpose, department: req.department?.name ?? null, requiredBy: dayKey(req.requiredBy) };
  if (req.status !== "APPROVED") {
    return { requisition: head, error: `Requisition ${req.number} is ${req.status.replace(/_/g, " ").toLowerCase()} — only an approved requisition can go out for quotation.`, lines: [], suggestions: [] };
  }
  if (req.rfqs.length) {
    return { requisition: head, error: `Requisition ${req.number} already has an open RFQ (${req.rfqs[0].number}).`, lines: [], suggestions: [] };
  }
  const lines = req.lines.map((l) => ({
    itemId: l.itemId,
    description: l.item.name,
    qty: Number(l.qty),
    uom: l.item.uom?.code ?? null,
    requiredBy: dayKey(req.requiredBy),
    specs: [l.item.metal, l.item.size ? `size ${l.item.size}` : null, l.item.drawingNo ? `drawing ${l.item.drawingNo}` : null, l.remarks].filter(Boolean).join(" · "),
    requisitionLineId: l.id,
  }));
  const suggestions = await suggestSuppliers(req.lines.map((l) => l.itemId), req.lines.map((l) => ({ itemId: l.itemId, vendorId: l.vendorId })));
  return { requisition: head, error: null, lines, suggestions };
}

export type RfqHistoryRow = { id: number; at: string; user: string; action: string; entity: string; subject: string | null };

/** Audit trail of an RFQ, its suppliers, lines and quotes. */
export async function rfqHistory(rfq: LoadedRfq): Promise<RfqHistoryRow[]> {
  const supplierIds = rfq.suppliers.map((s) => s.id);
  const quoteIds = rfq.quotes.map((q) => q.id);
  const lineIds = rfq.lines.map((l) => l.id);
  const rows = await prisma.auditLog.findMany({
    where: {
      // PO_CLAIM is the internal "PO being raised" marker; CREATE_PO / PO_FAILED tell the story.
      action: { not: "PO_CLAIM" },
      OR: [
        { entity: "Rfq", entityId: rfq.id },
        ...(supplierIds.length ? [{ entity: "RfqSupplier", entityId: { in: supplierIds } }] : []),
        ...(quoteIds.length ? [{ entity: "SupplierQuote", entityId: { in: quoteIds } }] : []),
        ...(lineIds.length ? [{ entity: "RfqLine", entityId: { in: lineIds } }] : []),
        ...(rfq.requisitionId ? [{ entity: "PurchaseRequisition", entityId: rfq.requisitionId, action: "CONVERT" }] : []),
      ],
    },
    orderBy: { id: "desc" },
    take: 200,
  });
  const emails = [...new Set(rows.map((r) => r.userEmail).filter((e): e is string => Boolean(e)))];
  const users = emails.length ? await prisma.user.findMany({ where: { email: { in: emails } }, select: { email: true, name: true } }) : [];
  return rows.map((r) => {
    let subject: string | null = null;
    if (r.entity === "RfqSupplier") subject = rfq.suppliers.find((s) => s.id === r.entityId)?.party.name ?? null;
    if (r.entity === "SupplierQuote") {
      const q = rfq.quotes.find((x) => x.id === r.entityId);
      subject = q ? `${q.number} · ${q.party.name}` : null;
    }
    if (r.entity === "RfqLine") {
      const l = rfq.lines.find((x) => x.id === r.entityId);
      subject = l ? `line ${l.sequence} · ${l.description}` : null;
    }
    if (r.entity === "PurchaseRequisition") subject = rfq.requisition?.number ?? null;
    return {
      id: r.id,
      at: r.createdAt.toISOString(),
      user: users.find((u) => u.email === r.userEmail)?.name ?? r.userEmail ?? "system",
      action: r.action,
      entity: r.entity,
      subject,
    };
  });
}

export type SupplierRatingInfo = { label: string; tone: "green" | "amber" | "red" | "slate"; detail: string };

/** Vendor rating per supplier from the vendor scorecard (quality, on-time delivery, returns over a year). */
export async function supplierRatings(partyIds: number[], db: DbClient = prisma): Promise<Record<number, SupplierRatingInfo>> {
  const out: Record<number, SupplierRatingInfo> = {};
  const ids = [...new Set(partyIds)];
  const cards = await Promise.all(ids.map((partyId) => vendorScorecard(db, partyId)));
  for (const [i, partyId] of ids.entries()) {
    const s = cards[i];
    const onTime = s.details.withExpectedDate ? `on time ${s.details.onTime} of ${s.details.withExpectedDate} (${Math.round((s.details.onTime / s.details.withExpectedDate) * 100)}%)` : "no dated deliveries";
    const quality = s.quality !== null ? `quality ${Math.round(s.quality * 100)}%` : "quality not measured";
    const detail = `${s.receipts} receipt${s.receipts === 1 ? "" : "s"} in ${s.windowDays} days · ${onTime} · ${quality}`;
    if (s.enough && s.score !== null) {
      out[partyId] = {
        label: `Rating ${Math.round(s.score * 100)}%`,
        tone: s.risk === "LOW" ? "green" : s.risk === "MEDIUM" ? "amber" : "red",
        detail,
      };
    } else {
      out[partyId] = { label: s.receipts ? "Too few receipts to rate" : "New supplier", tone: "slate", detail };
    }
  }
  return out;
}
