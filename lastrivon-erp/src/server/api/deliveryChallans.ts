import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, isRecord, ok } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { postMovement } from "@/lib/stock";
import { businessDay, fmtDate, todayISO } from "@/lib/format";
import { ACC, autoJournalStockValue, itemValuationRate } from "@/lib/journal";
import { can } from "@/lib/permissions";
import { HSN_REGEX } from "@/lib/validation";
import { parseAuditDetails } from "@/lib/auditTrail";
import { RES_REF, assertAvailable, type ReservationExclude } from "@/lib/reservations";
import { createInvoiceTx, deliveryChallanBillOrderId } from "./dispatchBilling";
import { r2, r3, requireWarehouse } from "./helpers";
import { challanCancelledTx, challanReturnedTx, challanSoQtyOnIssueTx } from "./fulfilment";
import {
  DC_PURPOSE_KEYS, DC_TYPE_KEYS, OPEN_RETURNABLE_STATUSES, RETURN_CONDITION_KEYS, TRANSPORT_MODE_KEYS,
  invoiceEligibility, lineOutstanding, partyShipTo, purposeLabel, purposeTypeError,
} from "@/components/dc/meta";

/*
 * Delivery challans (GST Rule 55) — goods that leave the premises without a sale invoice:
 * job work, repair, approval, samples, exhibitions, branch transfers, supply-before-billing.
 *
 * Stock: issuing posts stock OUT of the challan's warehouse for every item line; each return
 * posts stock IN; cancelling an issued challan (nothing returned yet) reverses the OUT. Issuing
 * never takes stock reserved for another document (assertAvailable, as dispatch and issue slips).
 *
 * Perpetual inventory (Stock 1300) follows ownership:
 *  - returnable challans and branch transfers keep the goods on the books — no journal;
 *  - a non-returnable challan (supply / sample / other) relieves Stock into COGS on issue;
 *  - billing the unreturned balance of an "on approval" challan relieves Stock into COGS then;
 *  - closing a returnable challan with goods still out writes them off to Inventory Adjustment.
 */

type Tx = Prisma.TransactionClient;

export const DC_NARRATION = {
  issue: (no: string) => `Delivery challan ${no} — cost of goods sent`,
  cancel: (no: string) => `Delivery challan ${no} cancelled (cost reversal)`,
  writeOff: (no: string) => `Delivery challan ${no} closed — unreturned goods written off`,
  billed: (no: string) => `Delivery challan ${no} billed — cost of goods kept by the customer`,
};

/** Non-returnable goods leave the company's ownership on issue (a branch transfer stays in-house). */
function costPostedOnIssue(dc: { challanType: string; purpose: string }): boolean {
  return dc.challanType === "NON_RETURNABLE" && dc.purpose !== "BRANCH_TRANSFER";
}

/* ───────── input parsing ───────── */

export const txt = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
  .refine((v) => v.length <= max, `must be at most ${max} characters`);
export const idOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : -1;
  })
  .refine((v) => v !== -1, "invalid id");
export const numOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined || v === "" ? null : Number(v)))
  .refine((v) => v === null || Number.isFinite(v), "must be a number");
export function enumOpt<T extends string>(values: readonly [T, ...T[]]) {
  return z.union([z.enum(values), z.literal(""), z.null()]).optional().transform((v) => (v ? v : null));
}

const lineSchema = z.object({
  itemId: idOpt,
  description: txt(300),
  hsnCode: txt(8),
  uom: txt(20),
  qty: numOpt,
  rate: numOpt,
  gstRate: numOpt,
  remarks: txt(300),
});

const challanSchema = z.object({
  date: txt(30),
  partyId: idOpt,
  challanType: enumOpt(DC_TYPE_KEYS),
  purpose: enumOpt(DC_PURPOSE_KEYS),
  expectedReturnDate: txt(30),
  warehouseId: idOpt,
  shipToName: txt(200),
  shipToAddress: txt(600),
  shipToStateCode: idOpt,
  referenceNo: txt(100),
  referenceDate: txt(30),
  transportMode: enumOpt(TRANSPORT_MODE_KEYS),
  transporterName: txt(200),
  vehicleNo: txt(20),
  lrNo: txt(50),
  ewayBillNo: txt(20),
  driverName: txt(100),
  driverPhone: txt(20),
  salesOrderId: idOpt,
  jobcardId: idOpt,
  invoiceId: idOpt,
  notes: txt(2000),
  terms: txt(2000),
  lines: z.array(z.unknown()).max(200, "a challan can have at most 200 lines").optional(),
  issueNow: z.union([z.boolean(), z.string()]).optional().transform((v) => v === true || v === "true"),
});

const returnSchema = z.object({
  date: txt(30),
  notes: txt(1000),
  warehouseId: idOpt,
  lines: z.array(z.object({
    lineId: idOpt,
    qty: numOpt,
    condition: enumOpt(RETURN_CONDITION_KEYS),
    remarks: txt(300),
  })).max(200).optional(),
});

const reasonSchema = z.object({ reason: txt(500) });

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(first ? `${where}${first.message}` : "Invalid request", 422);
  }
  return res.data;
}

/** "YYYY-MM-DD" (or an ISO timestamp) → UTC midnight of that calendar day, like every date-only document. */
export function dayValue(v: string, label: string): Date | null {
  if (!v) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(v);
  const d = new Date(m ? `${m[1]}T00:00:00.000Z` : v);
  if (Number.isNaN(d.getTime())) throw new HttpError(`Invalid ${label}`, 422);
  return m ? d : new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`);
}

export const nul = (s: string) => (s ? s : null);

/* ───────── create / update ───────── */

type ChallanInput = z.infer<typeof challanSchema>;

async function prepareChallan(input: ChallanInput, tx: Tx) {
  if (!input.partyId) throw new HttpError("Select the party the goods are going to", 422);
  const party = await tx.party.findUnique({ where: { id: input.partyId } });
  if (!party || !party.isActive) throw new HttpError("Select an active party", 422);

  const date = dayValue(input.date, "challan date") ?? businessDay();
  const purpose = input.purpose ?? "JOB_WORK";
  const challanType = input.challanType ?? "RETURNABLE";
  const typeError = purposeTypeError(challanType, purpose);
  if (typeError) throw new HttpError(typeError, 422);

  let expectedReturnDate: Date | null = null;
  if (challanType === "RETURNABLE") {
    expectedReturnDate = dayValue(input.expectedReturnDate, "expected return date");
    if (!expectedReturnDate) throw new HttpError("Enter the expected return date for returnable goods", 422);
    if (expectedReturnDate.getTime() < date.getTime()) throw new HttpError("The expected return date cannot be before the challan date", 422);
  }

  let warehouseId = input.warehouseId;
  if (warehouseId) {
    const wh = await tx.warehouse.findFirst({ where: { id: warehouseId, isActive: true }, select: { code: true } });
    if (!wh) throw new HttpError("Select an active warehouse", 422);
    if (wh.code === "WH-BAY") throw new HttpError("Goods cannot be sent out from the shop-floor bay — use a store", 422);
  } else {
    warehouseId = (await requireWarehouse("WH-MAIN", tx)).id;
  }

  if (input.ewayBillNo && !/^\d{12}$/.test(input.ewayBillNo.replace(/\s/g, ""))) {
    throw new HttpError("E-way bill number must be 12 digits", 422);
  }
  if (input.driverPhone && !/^[+\d][\d\s-]{7,14}$/.test(input.driverPhone)) {
    throw new HttpError("Enter a valid driver phone number", 422);
  }
  if (input.shipToStateCode && (input.shipToStateCode < 1 || input.shipToStateCode > 99)) {
    throw new HttpError("Invalid ship-to state code", 422);
  }

  // References
  if (input.salesOrderId) {
    const so = await tx.salesOrder.findUnique({ where: { id: input.salesOrderId }, select: { number: true, partyId: true } });
    if (!so) throw new HttpError("Referenced sales order not found", 422);
    if (so.partyId !== party.id) throw new HttpError(`Sales order ${so.number} belongs to another party`, 422);
    if (challanType === "NON_RETURNABLE" && purpose === "SUPPLY") {
      throw new HttpError(`Deliver sales order ${so.number} with a Dispatch Challan — it tracks the order balance and back orders`, 422);
    }
  }
  if (input.jobcardId) {
    const jc = await tx.jobcard.findUnique({ where: { id: input.jobcardId }, select: { status: true, number: true } });
    if (!jc) throw new HttpError("Referenced jobcard not found", 422);
    if (jc.status === "CANCELLED") throw new HttpError(`Jobcard ${jc.number} is cancelled`, 422);
  }
  if (input.invoiceId) {
    if (challanType !== "RETURNABLE") {
      throw new HttpError("Invoiced goods are delivered with a Dispatch Challan; a non-returnable challan is billed from the challan itself", 422);
    }
    // invoiceId doubles as "billed in" for approval challans, so they cannot carry a reference invoice.
    if (purpose === "APPROVAL") {
      throw new HttpError("An on-approval challan is billed from the challan itself — leave the invoice reference empty", 422);
    }
    const inv = await tx.salesInvoice.findUnique({ where: { id: input.invoiceId }, select: { number: true, partyId: true, status: true } });
    if (!inv || inv.status === "CANCELLED") throw new HttpError("Referenced invoice not found or cancelled", 422);
    if (inv.partyId !== party.id) throw new HttpError(`Invoice ${inv.number} belongs to another party`, 422);
  }

  // Lines
  const rawLines = (input.lines ?? []).map((raw, i) => {
    const res = lineSchema.safeParse(raw);
    if (!res.success) {
      const first = res.error.issues[0];
      throw new HttpError(`Line ${i + 1}: ${first?.path?.length ? `${first.path.join(".")} ` : ""}${first?.message ?? "invalid"}`, 422);
    }
    return res.data;
  }).filter((l) => l.itemId || l.description || (l.qty ?? 0) !== 0);
  if (!rawLines.length) throw new HttpError("Add at least one line", 422);

  const itemIds = [...new Set(rawLines.map((l) => l.itemId).filter((x): x is number => Boolean(x)))];
  const items = itemIds.length
    ? await tx.item.findMany({ where: { id: { in: itemIds } }, include: { uom: { select: { code: true } } } })
    : [];
  const itemMap = new Map(items.map((it) => [it.id, it]));

  const lines = rawLines.map((l, i) => {
    const label = `Line ${i + 1}`;
    const item = l.itemId ? itemMap.get(l.itemId) : undefined;
    if (l.itemId && !item) throw new HttpError(`${label}: item not found`, 422);
    if (item && item.type === "SERVICE") throw new HttpError(`${label}: ${item.code} is a service — only goods move on a delivery challan`, 422);
    if (item && !item.isActive) throw new HttpError(`${label}: ${item.code} is inactive`, 422);
    const description = l.description || item?.name || "";
    if (!description) throw new HttpError(`${label}: pick an item or describe the goods`, 422);
    const qty = r3(l.qty ?? 0);
    if (!(qty > 0)) throw new HttpError(`${label}: quantity must be more than zero`, 422);
    if (qty > 1e9) throw new HttpError(`${label}: quantity is too large`, 422);
    const fallbackRate = Number(item?.saleRate ?? 0) || Number(item?.standardCost ?? 0) || Number(item?.purchaseRate ?? 0) || 0;
    const rate = r2(l.rate ?? fallbackRate);
    if (rate < 0 || rate > 1e10) throw new HttpError(`${label}: rate must be zero or more`, 422);
    const gstRate = l.gstRate ?? (item ? Number(item.gstRate) : 0);
    if (gstRate < 0 || gstRate > 100) throw new HttpError(`${label}: GST rate must be between 0 and 100`, 422);
    const hsnCode = l.hsnCode || item?.hsnCode || "";
    if (hsnCode && !HSN_REGEX.test(hsnCode)) throw new HttpError(`${label}: HSN code must be 4–8 digits`, 422);
    return {
      itemId: item?.id ?? null,
      description,
      hsnCode: nul(hsnCode),
      uom: nul(l.uom || item?.uom?.code || ""),
      qty,
      rate,
      value: r2(qty * rate),
      gstRate,
      remarks: nul(l.remarks),
    };
  });

  const fallback = partyShipTo(party);
  const header = {
    date,
    partyId: party.id,
    challanType,
    purpose,
    expectedReturnDate,
    warehouseId,
    shipToName: input.shipToName || fallback.name,
    shipToAddress: nul(input.shipToAddress || fallback.address),
    shipToStateCode: input.shipToStateCode ?? fallback.stateCode,
    referenceNo: nul(input.referenceNo),
    referenceDate: dayValue(input.referenceDate, "reference date"),
    transportMode: input.transportMode,
    transporterName: nul(input.transporterName),
    vehicleNo: nul(input.vehicleNo.toUpperCase()),
    lrNo: nul(input.lrNo),
    ewayBillNo: nul(input.ewayBillNo.replace(/\s/g, "")),
    driverName: nul(input.driverName),
    driverPhone: nul(input.driverPhone),
    salesOrderId: input.salesOrderId,
    jobcardId: input.jobcardId,
    invoiceId: input.invoiceId,
    notes: nul(input.notes),
    terms: nul(input.terms),
    totalQty: r3(lines.reduce((s, l) => s + l.qty, 0)),
    totalValue: r2(lines.reduce((s, l) => s + l.value, 0)),
  };
  return { header, lines };
}

/** Validates and creates a DRAFT challan under `number` (issuing it too when `issueNow` is set). */
export async function createChallanTx(tx: Tx, body: Record<string, unknown>, user: SessionUser, number: string): Promise<{ id: number; number: string }> {
  const input = parse(challanSchema, body);
  const { header, lines } = await prepareChallan(input, tx);
  const dc = await tx.deliveryChallan.create({
    data: { ...header, number, status: "DRAFT", createdById: user.id, lines: { create: lines } },
  });
  await audit(user.email, "CREATE", "DeliveryChallan", dc.id, tx);
  if (input.issueNow) await issueChallanTx(tx, dc.id, user);
  return { id: dc.id, number: dc.number };
}

export async function createDeliveryChallan(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const created = await prisma.$transaction(async (tx) => createChallanTx(tx, body, user, await nextNumber("DLC", tx)));
  return ok(created);
}

export async function updateDeliveryChallan(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const input = parse(challanSchema, body);
  await prisma.$transaction(async (tx) => {
    const current = await tx.deliveryChallan.findUnique({ where: { id }, select: { status: true } });
    if (!current) throw new HttpError("Delivery challan not found", 404);
    if (current.status !== "DRAFT") throw new HttpError("Only a draft challan can be edited", 409);
    const { header, lines } = await prepareChallan(input, tx);
    const claim = await tx.deliveryChallan.updateMany({ where: { id, status: "DRAFT" }, data: header });
    if (claim.count !== 1) throw new HttpError("The challan changed while saving — refresh and try again", 409);
    await tx.deliveryChallanLine.deleteMany({ where: { challanId: id } });
    await tx.deliveryChallanLine.createMany({ data: lines.map((l) => ({ ...l, challanId: id })) });
    await audit(user.email, "UPDATE", "DeliveryChallan", id, tx);
    if (input.issueNow) await issueChallanTx(tx, id, user);
  });
  return ok({ id });
}

/* ───────── lifecycle ───────── */

/**
 * The documents a challan is issued for, whose own stock reservations do not block it (the same
 * rule as dispatch and issue slips): its sales order; its jobcard with that work order's
 * material requirements and its project. Every other ACTIVE reservation (another order, another
 * work order, a project, a manual hold) keeps its stock.
 */
async function challanReservationOwners(tx: Tx, dc: { salesOrderId: number | null; jobcardId: number | null }): Promise<ReservationExclude[]> {
  const owners: ReservationExclude[] = [];
  if (dc.salesOrderId) owners.push({ refType: RES_REF.SALES_ORDER, refId: dc.salesOrderId });
  if (dc.jobcardId) {
    owners.push({ refType: RES_REF.JOBCARD, refId: dc.jobcardId });
    const jc = await tx.jobcard.findUnique({ where: { id: dc.jobcardId }, select: { projectId: true } });
    if (jc?.projectId) owners.push({ refType: RES_REF.PROJECT, refId: jc.projectId });
    const mrs = await tx.materialRequirement.findMany({
      where: { jobcardId: dc.jobcardId, source: { not: "BOM_APPROVAL" }, status: { in: ["OPEN", "PARTIALLY_ISSUED", "ISSUED"] } },
      select: { id: true },
    });
    for (const mr of mrs) owners.push({ refType: RES_REF.MR, refId: mr.id });
  }
  return owners;
}

/** DRAFT → ISSUED: stock OUT for item lines (+ COGS for non-returnable goods). */
export async function issueChallanTx(tx: Tx, id: number, user: SessionUser): Promise<void> {
  const dc = await tx.deliveryChallan.findUnique({
    where: { id },
    include: { lines: { orderBy: { id: "asc" } }, party: { select: { name: true } } },
  });
  if (!dc) throw new HttpError("Delivery challan not found", 404);
  if (dc.status !== "DRAFT") throw new HttpError(`Only a draft challan can be issued (current: ${dc.status})`, 409);
  if (!dc.lines.length) throw new HttpError("Add at least one line before issuing", 422);
  if (dc.date.getTime() > businessDay().getTime()) {
    throw new HttpError(`This challan is dated ${fmtDate(dc.date)} — issue it on that day or change the date`, 422);
  }
  if (dc.challanType === "RETURNABLE" && !dc.expectedReturnDate) {
    throw new HttpError("Enter the expected return date before issuing returnable goods", 422);
  }
  const warehouseId = dc.warehouseId ?? (await requireWarehouse("WH-MAIN", tx)).id;
  // Available to promise, before any stock moves: stock reserved for another document (a sales
  // order, a work order's material requirement, a project, a manual hold) does not leave on a
  // challan, returnable or not (409). A no-op while nothing else is reserved for the item.
  const outQty = new Map<number, number>();
  for (const l of dc.lines) if (l.itemId) outQty.set(l.itemId, r3((outQty.get(l.itemId) ?? 0) + Number(l.qty)));
  if (outQty.size) {
    const owners = await challanReservationOwners(tx, dc);
    for (const [itemId, qty] of outQty) await assertAvailable(tx, { itemId, warehouseId, qty, exclude: owners });
  }
  const claim = await tx.deliveryChallan.updateMany({
    where: { id, status: "DRAFT" },
    data: { status: "ISSUED", issuedAt: new Date(), warehouseId },
  });
  if (claim.count !== 1) throw new HttpError("The challan changed before it could be issued — refresh and try again", 409);

  const valuation = new Map<number, number>();
  let cost = 0;
  for (const l of dc.lines) {
    if (!l.itemId) continue;
    const qty = Number(l.qty);
    await postMovement({
      itemId: l.itemId, warehouseId, date: dc.date, refType: "DLC", refId: dc.id, refNo: dc.number, qtyOut: qty,
      notes: `Delivery challan to ${dc.party.name} (${purposeLabel(dc.purpose)})`,
    }, tx);
    if (costPostedOnIssue(dc)) {
      if (!valuation.has(l.itemId)) valuation.set(l.itemId, await itemValuationRate(l.itemId, tx));
      cost += qty * (valuation.get(l.itemId) ?? 0);
    }
  }
  // Round 3 · B9b: the cost journal is linked on the challan (cancel reverses exactly it) and the unit
  // costs it used are kept on the ISSUE audit row (a sales return of billed goods restocks at them).
  let costJournalId: number | null = null;
  if (cost > 0) {
    const journal = await autoJournalStockValue(dc.date, DC_NARRATION.issue(dc.number), -r2(cost), ACC.Cogs, tx);
    costJournalId = journal?.id ?? null;
    if (costJournalId) await tx.deliveryChallan.update({ where: { id }, data: { costJournalId } });
  }
  // Round 3 · B9a: an APPROVAL / SAMPLE challan against a sales order counts as dispatched on it.
  await challanSoQtyOnIssueTx(tx, dc.id, user);
  await audit(user.email, "ISSUE", "DeliveryChallan", id, tx, costPostedOnIssue(dc)
    ? { userId: user.id, details: { costJournalId, cost: r2(cost), unitCosts: Object.fromEntries(valuation) } }
    : undefined);
}

export type ReturnInput = z.infer<typeof returnSchema>;

/** Goods back from the party: stock IN, returned quantity per line, PARTIALLY_RETURNED / RETURNED. */
export async function recordReturnTx(tx: Tx, id: number, input: ReturnInput, user: SessionUser, number: string): Promise<{ id: number; number: string }> {
  const dc = await tx.deliveryChallan.findUnique({ where: { id }, include: { lines: true } });
  if (!dc) throw new HttpError("Delivery challan not found", 404);
  if (dc.challanType !== "RETURNABLE") throw new HttpError("Only returnable challans take returns", 409);
  if (!(OPEN_RETURNABLE_STATUSES as readonly string[]).includes(dc.status)) {
    throw new HttpError(`Returns can be recorded only while goods are out (current: ${dc.status})`, 409);
  }
  const date = dayValue(input.date, "return date") ?? businessDay();
  if (date.getTime() < dc.date.getTime()) throw new HttpError("The return date cannot be before the challan date", 422);
  if (date.getTime() > businessDay().getTime()) throw new HttpError("The return date cannot be in the future", 422);

  let warehouseId = dc.warehouseId ?? (await requireWarehouse("WH-MAIN", tx)).id;
  if (input.warehouseId && input.warehouseId !== warehouseId) {
    const wh = await tx.warehouse.findFirst({ where: { id: input.warehouseId, isActive: true }, select: { id: true } });
    if (!wh) throw new HttpError("Select an active warehouse to receive the goods into", 422);
    warehouseId = wh.id;
  }

  const byLine = new Map(dc.lines.map((l) => [l.id, l]));
  const wanted = (input.lines ?? []).filter((l) => (l.qty ?? 0) > 0);
  if (!wanted.length) throw new HttpError("Enter the quantity returned on at least one line", 422);
  const seen = new Set<number>();
  const prepared = wanted.map((w) => {
    if (!w.lineId) throw new HttpError("Return line is missing its challan line", 422);
    const line = byLine.get(w.lineId);
    if (!line) throw new HttpError("Return line does not belong to this challan", 422);
    if (seen.has(line.id)) throw new HttpError(`"${line.description}" appears twice in this return`, 422);
    seen.add(line.id);
    const qty = r3(w.qty ?? 0);
    const outstanding = lineOutstanding(line);
    if (qty > outstanding + 0.0005) {
      throw new HttpError(`"${line.description}": only ${outstanding} still out, cannot return ${qty}`, 422);
    }
    return { line, qty, condition: w.condition ?? "OK", remarks: nul(w.remarks) };
  });

  const ret = await tx.deliveryChallanReturn.create({
    data: {
      number, challanId: dc.id, date, notes: nul(input.notes), receivedById: user.id,
      lines: { create: prepared.map((p) => ({ lineId: p.line.id, qty: p.qty, condition: p.condition, remarks: p.remarks })) },
    },
  });
  for (const p of prepared) {
    // Conditional increment: a concurrent return cannot push returnedQty past the issued qty.
    const ceiling = r3(Number(p.line.qty) - p.qty + 0.0005);
    const res = await tx.deliveryChallanLine.updateMany({
      where: { id: p.line.id, challanId: dc.id, returnedQty: { lte: ceiling } },
      data: { returnedQty: { increment: p.qty } },
    });
    if (res.count !== 1) throw new HttpError(`"${p.line.description}" changed while saving — refresh and try again`, 409);
    if (p.line.itemId) {
      await postMovement({
        itemId: p.line.itemId, warehouseId, date, refType: "DLR", refId: dc.id, refNo: number, qtyIn: p.qty,
        notes: `Returned against ${dc.number}${p.condition !== "OK" ? ` (${p.condition.toLowerCase()})` : ""}`,
      }, tx);
    }
  }
  const fresh = await tx.deliveryChallanLine.findMany({ where: { challanId: dc.id }, select: { qty: true, returnedQty: true } });
  const allBack = fresh.every((l) => lineOutstanding(l) <= 0.0005);
  const claim = await tx.deliveryChallan.updateMany({
    where: { id: dc.id, status: { in: ["ISSUED", "PARTIALLY_RETURNED"] } },
    data: { status: allBack ? "RETURNED" : "PARTIALLY_RETURNED" },
  });
  if (claim.count !== 1) throw new HttpError("The challan changed while saving — refresh and try again", 409);
  // Round 3 · B9a: lot allocations above what is still out go back to their lots; SO quantities come back.
  await challanReturnedTx(tx, dc.id, prepared.map((p) => ({ lineId: p.line.id, qty: p.qty })), warehouseId, number, user);
  await audit(user.email, "RETURN", "DeliveryChallan", dc.id, tx);
  return { id: ret.id, number };
}

function appendNote(existing: string | null, line: string): string {
  return existing ? `${existing}\n${line}` : line;
}

/** Manual close. Returnable goods still out are written off (Inventory Adjustment) and need a reason. */
export async function closeChallanTx(tx: Tx, id: number, reason: string, user: SessionUser): Promise<{ writtenOff: number }> {
  const dc = await tx.deliveryChallan.findUnique({ where: { id }, include: { lines: true } });
  if (!dc) throw new HttpError("Delivery challan not found", 404);
  const allowed = dc.challanType === "RETURNABLE" ? ["ISSUED", "PARTIALLY_RETURNED", "RETURNED"] : ["ISSUED"];
  if (!allowed.includes(dc.status)) throw new HttpError(`A ${dc.status.toLowerCase().replace(/_/g, " ")} challan cannot be closed`, 409);
  const out = dc.challanType === "RETURNABLE" ? dc.lines.filter((l) => lineOutstanding(l) > 0) : [];
  if (out.length && !reason) {
    throw new HttpError("Give a reason for closing — goods still with the party will be written off", 422);
  }
  const claim = await tx.deliveryChallan.updateMany({
    where: { id, status: dc.status },
    data: { status: "CLOSED", closedAt: new Date(), notes: reason ? appendNote(dc.notes, `Closed ${todayISO()}: ${reason}`) : dc.notes },
  });
  if (claim.count !== 1) throw new HttpError("The challan changed before it could be closed — refresh and try again", 409);
  let writtenOff = 0;
  for (const l of out) {
    if (!l.itemId) continue;
    writtenOff += lineOutstanding(l) * (await itemValuationRate(l.itemId, tx));
  }
  writtenOff = r2(writtenOff);
  if (writtenOff > 0) await autoJournalStockValue(businessDay(), DC_NARRATION.writeOff(dc.number), -writtenOff, ACC.InventoryAdjustment, tx);
  await audit(user.email, "CLOSE", "DeliveryChallan", id, tx);
  return { writtenOff };
}

/** DRAFT → CANCELLED, or ISSUED (nothing returned, not billed) → CANCELLED with the stock and cost reversed. */
export async function cancelChallanTx(tx: Tx, id: number, reason: string, user: SessionUser): Promise<void> {
  const dc = await tx.deliveryChallan.findUnique({ where: { id }, include: { lines: true, _count: { select: { returns: true } } } });
  if (!dc) throw new HttpError("Delivery challan not found", 404);
  if (dc.status !== "DRAFT" && dc.status !== "ISSUED") {
    throw new HttpError(
      dc.status === "PARTIALLY_RETURNED" || dc.status === "RETURNED"
        ? "Returns are recorded on this challan — close it instead of cancelling"
        : `A ${dc.status.toLowerCase()} challan cannot be cancelled`,
      409,
    );
  }
  if (dc._count.returns > 0 || dc.lines.some((l) => Number(l.returnedQty) > 0)) {
    throw new HttpError("Returns are recorded on this challan — close it instead of cancelling", 409);
  }
  const wasIssued = dc.status === "ISSUED";
  const claim = await tx.deliveryChallan.updateMany({
    where: { id, status: dc.status },
    data: { status: "CANCELLED", cancelledAt: new Date(), notes: reason ? appendNote(dc.notes, `Cancelled ${todayISO()}: ${reason}`) : dc.notes },
  });
  if (claim.count !== 1) throw new HttpError("The challan changed before it could be cancelled — refresh and try again", 409);
  if (wasIssued) {
    const warehouseId = dc.warehouseId ?? (await requireWarehouse("WH-MAIN", tx)).id;
    for (const l of dc.lines) {
      if (!l.itemId) continue;
      await postMovement({
        itemId: l.itemId, warehouseId, date: businessDay(), refType: "DLC_CANCEL", refId: dc.id, refNo: dc.number,
        qtyIn: Number(l.qty), notes: `Delivery challan ${dc.number} cancelled`,
      }, tx);
    }
    // Round 3 · B9a: lots allocated to the challan go back to their lots (dated from the DLC_CANCEL
    // rows above); SO quantities of an APPROVAL / SAMPLE challan come back. Keep this call.
    await challanCancelledTx(tx, dc.id, user);
    // Reverse exactly what the issue posted (the valuation rate may have moved since): the linked
    // cost journal (round 3), else — challans issued before the link — the one with the issue narration.
    const issued = dc.costJournalId
      ? await tx.journalEntry.findUnique({ where: { id: dc.costJournalId }, select: { totalDebit: true } })
      : await tx.journalEntry.findFirst({ where: { narration: DC_NARRATION.issue(dc.number) }, select: { totalDebit: true } });
    const amount = r2(Number(issued?.totalDebit ?? 0));
    if (amount > 0) await autoJournalStockValue(businessDay(), DC_NARRATION.cancel(dc.number), amount, ACC.Cogs, tx);
  }
  await audit(user.email, "CANCEL", "DeliveryChallan", id, tx);
}

/**
 * Bill the challan: a DRAFT sales invoice for the goods the customer keeps, created through the
 * standard invoice path (createInvoiceTx, the rules of createDoc("invoices")) so every invoice rule
 * applies. Round 3 · B9b: one transaction — the status claim, the invoice, the approval cost journal
 * (linked as costJournalId, its unit costs kept on the INVOICE audit row) and the link commit together.
 */
export async function invoiceChallan(id: number, user: SessionUser): Promise<Response> {
  if (!can(user.role, "delivery-challans", "write")) {
    return bad(`Your role (${user.role}) cannot update delivery challans`, 403);
  }
  const dc = await prisma.deliveryChallan.findUnique({
    where: { id },
    include: { lines: { orderBy: { id: "asc" } }, party: { select: { type: true } } },
  });
  if (!dc) return bad("Delivery challan not found", 404);
  const eligible = invoiceEligibility(dc);
  if (!eligible.ok) return bad(eligible.reason, 409);
  if (dc.party.type === "SUPPLIER") return bad("Only a customer can be billed — this challan's party is a supplier", 422);
  const freeText = dc.lines.find((l) => !l.itemId && lineOutstanding(l) > 0);
  if (freeText) {
    return bad(`"${freeText.description}" is not an item in the item master — bill this challan with a manual invoice`, 422);
  }

  try {
    const invoice = await prisma.$transaction(async (tx) => {
      const claim = await tx.deliveryChallan.updateMany({ where: { id, status: dc.status, invoiceId: null }, data: { status: "INVOICED" } });
      if (claim.count !== 1) throw new HttpError("The challan changed while billing — refresh and try again", 409);
      // Lines read after the claim: no return can be recorded on an INVOICED challan.
      const lines = await tx.deliveryChallanLine.findMany({ where: { challanId: id }, orderBy: { id: "asc" } });
      const billable = lines.map((l) => ({ l, qty: lineOutstanding(l) })).filter((x) => x.qty > 0);
      if (!billable.length) throw new HttpError("Every line has been returned — nothing to bill", 409);
      const stray = billable.find((x) => !x.l.itemId);
      if (stray) throw new HttpError(`"${stray.l.description}" is not an item in the item master — bill this challan with a manual invoice`, 422);
      // Round 3 · B9b: an APPROVAL / SAMPLE challan that counted on its sales order bills that order
      // (its cap applies; the order's own invoicing then counts these goods instead of billing them again).
      const salesOrderId = await deliveryChallanBillOrderId(tx, dc, billable.map(({ l }) => l.itemId as number));
      const created = await createInvoiceTx(tx, {
        partyId: dc.partyId,
        ...(salesOrderId ? { salesOrderId } : {}),
        date: todayISO(),
        lines: billable.map(({ l, qty }) => ({ itemId: l.itemId, description: l.description, qty, rate: Number(l.rate), gstRate: Number(l.gstRate) })),
        notes: `Against delivery challan ${dc.number} — goods already delivered under this challan; do not dispatch them again.`,
      }, user, { goodsDelivered: true });
      let costJournalId: number | null = null;
      const unitCosts: Record<number, number> = {};
      if (dc.challanType === "RETURNABLE") {
        // Goods on approval were still on the books; billing them is the sale.
        let cost = 0;
        for (const { l, qty } of billable) {
          if (!l.itemId) continue;
          unitCosts[l.itemId] ??= await itemValuationRate(l.itemId, tx);
          cost += qty * unitCosts[l.itemId];
        }
        if (cost > 0) {
          const journal = await autoJournalStockValue(businessDay(), DC_NARRATION.billed(dc.number), -r2(cost), ACC.Cogs, tx);
          costJournalId = journal?.id ?? null;
        }
      }
      await tx.deliveryChallan.update({ where: { id }, data: { invoiceId: created.id, ...(costJournalId ? { costJournalId } : {}) } });
      await audit(user.email, "INVOICE", "DeliveryChallan", id, tx, {
        userId: user.id,
        details: {
          invoiceId: created.id,
          invoiceNumber: created.number,
          ...(dc.challanType === "RETURNABLE" ? { costJournalId, unitCosts } : {}),
        },
      });
      return created;
    });
    return ok({ id, invoiceId: invoice.id });
  } catch (err) {
    // Nothing was written: the claim, the invoice and the journal rolled back together.
    if (err instanceof HttpError) return bad(err.message, err.status);
    throw err;
  }
}

/**
 * Unit cost per item of the goods a billed delivery challan left with the customer — what a sales
 * return of them restocks at (B9b). The snapshot on the challan's ISSUE audit row (supply / sample)
 * or INVOICE audit row (approval); for a challan billed before the snapshot existed, its cost journal
 * (costJournalId, else the narration) spread over the kept goods at today's valuation weights.
 * An item that carried no cost (no journal) restocks at 0, like a dispatch without a cost snapshot.
 */
export async function dcUnitCosts(
  db: DbClient,
  dc: { id: number; number: string; challanType: string; costJournalId: number | null; lines: { itemId: number | null; qty: unknown; returnedQty: unknown }[] },
): Promise<Map<number, number>> {
  const approval = dc.challanType === "RETURNABLE";
  const row = await db.auditLog.findFirst({
    where: { entity: "DeliveryChallan", entityId: dc.id, action: approval ? "INVOICE" : "ISSUE" },
    orderBy: { id: "desc" },
    select: { details: true },
  });
  const details = parseAuditDetails(row?.details ?? null);
  const snapshot = isRecord(details) && isRecord(details.unitCosts) ? details.unitCosts : null;
  const out = new Map<number, number>();
  if (snapshot) {
    for (const [key, value] of Object.entries(snapshot)) {
      const itemId = Number(key);
      const rate = Number(value);
      if (Number.isSafeInteger(itemId) && itemId > 0 && Number.isFinite(rate) && rate >= 0) out.set(itemId, rate);
    }
    return out;
  }
  const journal = dc.costJournalId
    ? await db.journalEntry.findUnique({ where: { id: dc.costJournalId }, select: { totalDebit: true } })
    : await db.journalEntry.findFirst({ where: { narration: approval ? DC_NARRATION.billed(dc.number) : DC_NARRATION.issue(dc.number) }, select: { totalDebit: true } });
  const total = Number(journal?.totalDebit ?? 0);
  const kept = new Map<number, number>();
  for (const l of dc.lines) {
    if (!l.itemId) continue;
    const qty = approval ? lineOutstanding(l) : r3(Number(l.qty));
    if (qty > 0) kept.set(l.itemId, r3((kept.get(l.itemId) ?? 0) + qty));
  }
  if (!(total > 0) || !kept.size) {
    for (const itemId of kept.keys()) out.set(itemId, 0);
    return out;
  }
  const weights = new Map<number, number>();
  for (const itemId of kept.keys()) weights.set(itemId, await itemValuationRate(itemId, db));
  const byValue = [...kept].reduce((s, [itemId, qty]) => s + qty * (weights.get(itemId) ?? 0), 0);
  const byQty = [...kept.values()].reduce((s, qty) => s + qty, 0);
  for (const [itemId, qty] of kept) {
    const share = byValue > 0 ? (qty * (weights.get(itemId) ?? 0)) / byValue : qty / byQty;
    out.set(itemId, Math.round(((total * share) / qty) * 10000) / 10000);
  }
  return out;
}

/* ───────── API entry points ───────── */

export async function deliveryChallanAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  switch (action) {
    case "issue":
      await prisma.$transaction((tx) => issueChallanTx(tx, id, user));
      return ok({ id });
    case "return": {
      const input = parse(returnSchema, body);
      const created = await prisma.$transaction(async (tx) => {
        const number = await nextNumber("DLR", tx);
        return recordReturnTx(tx, id, input, user, number);
      });
      return ok({ id, returnId: created.id, number: created.number });
    }
    case "close": {
      const { reason } = parse(reasonSchema, body);
      const res = await prisma.$transaction((tx) => closeChallanTx(tx, id, reason, user));
      return ok({ id, writtenOff: res.writtenOff });
    }
    case "cancel": {
      const { reason } = parse(reasonSchema, body);
      await prisma.$transaction((tx) => cancelChallanTx(tx, id, reason, user));
      return ok({ id });
    }
    case "invoice":
      return invoiceChallan(id, user);
    default:
      return bad(`Unknown delivery challan action: ${action}`, 404);
  }
}

export async function listDeliveryChallans(): Promise<Response> {
  const rows = await prisma.deliveryChallan.findMany({
    orderBy: { id: "desc" },
    take: 500,
    include: { party: { select: { id: true, name: true } } },
  });
  return ok(rows.map((r) => ({
    id: r.id, number: r.number, date: r.date, party: r.party, challanType: r.challanType, purpose: r.purpose,
    status: r.status, expectedReturnDate: r.expectedReturnDate, totalQty: Number(r.totalQty), totalValue: Number(r.totalValue),
    ewayBillNo: r.ewayBillNo, invoiceId: r.invoiceId,
  })));
}

export async function getDeliveryChallan(id: number): Promise<Response> {
  const dc = await prisma.deliveryChallan.findUnique({
    where: { id },
    include: {
      party: { select: { id: true, code: true, name: true, gstin: true, stateCode: true } },
      warehouse: { select: { id: true, code: true, name: true } },
      lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true } } } },
      returns: { orderBy: { id: "asc" }, include: { lines: true } },
      salesOrder: { select: { id: true, number: true } },
      jobcard: { select: { id: true, number: true } },
      invoice: { select: { id: true, number: true, status: true } },
    },
  });
  if (!dc) return bad("Delivery challan not found", 404);
  return ok(dc);
}
