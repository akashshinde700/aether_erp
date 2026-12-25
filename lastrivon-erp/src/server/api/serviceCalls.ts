import type { Prisma, ServiceCallStatus } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, ok, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { businessDay, fmtDate, fmtDateTime, fmtMoney, fmtQty, todayISO } from "@/lib/format";
import { ROLES, can } from "@/lib/permissions";
import { parseBody } from "@/lib/validation";
import { postMovement } from "@/lib/stock";
import { ACC, autoJournalStockValue, itemValuationRate } from "@/lib/journal";
import { notifyRoles, notifyUsers } from "@/lib/notify";
import { dayStart } from "@/lib/lots";
import { createDoc } from "./documents";
import { deallocateLotsTx } from "./lots";
import { looksLikePhone } from "@/components/service/api";
import {
  ACTIVE_STATUSES, CALL_SOURCE_KEYS, CALL_TYPE_KEYS, CONTRACT_EXPIRY_ALERT_DAYS, CONTRACT_TYPE_KEYS, PRIORITY_KEYS,
  ROOT_CAUSE_TYPES, SLA_HOURS, SVC_NARRATION, SVC_STOCK_IN, SVC_STOCK_OUT,
  billingSummary, callActionBlocker, callActions, callStatusLabel, callTypeLabel, contractCovers, contractDisplayStatus,
  contractScope, contractTypeLabel, coverageOf, daysBetween, defaultContractEnd, hoursBetween, isActiveStatus, isoDay,
  istInstant, mayActOnCall, nextStatus, normSerial, r2, r3, renewalDates, resolutionHours, serviceChargeDescription,
  serviceInvoiceBody, slaDueAfterPriorityChange, slaDueAt, slaStatus, sparesChargeableFor,
  type CallActionKey, type CallState, type ContractLike, type Coverage, type CoverageInput, type SpareForBilling,
} from "@/components/service/meta";

/*
 * Service calls (SC-YY-00001) and AMC / warranty contracts (AMC-YY-00001).
 *
 *   OPEN → ASSIGNED → IN_PROGRESS ⇄ ON_HOLD → RESOLVED → CLOSED, RESOLVED / CLOSED → REOPENED, active → CANCELLED
 *   (the status machine and who may take each step live in components/service/meta.ts; every step is
 *   re-checked here with the status as an optimistic lock).
 *
 * Coverage: the customer's ACTIVE contract for the serial, the product or all equipment on the call
 * date, or the serial's own warranty, makes the call free by default (AMC = labour only).
 * Spares: issuing posts stock OUT through lib/stock postMovement (refType "SVC", refNo = call number,
 * blocked when stock is short) and the cost of the spares Dr COGS 5050 / Cr Stock 1300 at the item's
 * valuation rate; a return posts "SVC_RETURN" stock IN and reverses exactly the cost posted.
 * Billing: chargeable labour and issued chargeable spares become a DRAFT sales invoice through
 * documents.ts createDoc("invoices"), claimed first so it is raised once and linked as invoiceId.
 *
 * Row rule: module write (service desk) may do everything; an engineer with read access may work
 * the calls assigned to them (start, hold, resume, visits, spares requests, resolve, close).
 */

const RESOURCE = "service-calls";
const TX = { timeout: 30_000, maxWait: 10_000 } as const;
const MAX_MONEY = 100_000_000;
const MAX_QTY = 1_000_000;
const REASON_MIN = 5;
const FUTURE_SLACK_MS = 5 * 60_000;
const MAX_CONTRACT_DAYS = 3660;

/** Raising the invoice needs service-call write AND invoice write. */
export const BILL_ROLES = ROLES.filter((r) => can(r, RESOURCE, "write") && can(r, "invoices", "write"));
/** Who can be assigned a call: every internal role that can see service calls. */
export const ENGINEER_ROLES = ROLES.filter((r) => r !== "VENDOR" && can(r, RESOURCE, "read"));

export const canBillService = (role: string) => (BILL_ROLES as string[]).includes(role);
export const isServiceDesk = (user: Pick<SessionUser, "role">) => can(user.role, RESOURCE, "write");

/* ───────── input parsing ───────── */

/** undefined = not sent (keep / default), "" = cleared. */
const txt = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null ? "" : String(v).trim()))
  .refine((v) => v === undefined || v.length <= max, `must be at most ${max} characters`);
/** undefined = not sent, null = cleared, -1 = invalid. */
const idOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : posInt(v) ?? -1))
  .refine((v) => v !== -1, "invalid id");
const numOpt = z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || (typeof v === "string" && v.trim() === "") ? null : Number(v)))
  .refine((v) => v === undefined || v === null || Number.isFinite(v), "must be a number");
const boolOpt = z.union([z.boolean(), z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? undefined : v === true || v === "true" || v === "1" || v === 1 || v === "on"));
const idList = z.array(z.union([z.number(), z.string()])).max(200).optional()
  .transform((v) => (v === undefined ? undefined : v.map((x) => posInt(x) ?? -1)))
  .refine((v) => v === undefined || v.every((x) => x > 0), "invalid id");

const callSchema = z.object({
  partyId: idOpt,
  contactName: txt(120),
  contactPhone: txt(40),
  siteAddress: txt(500),
  source: z.union([z.enum(CALL_SOURCE_KEYS), z.literal(""), z.null()]).optional(),
  itemId: idOpt,
  serialNo: txt(80),
  serialId: idOpt,
  contractId: idOpt,
  callType: z.enum(CALL_TYPE_KEYS).optional(),
  priority: z.enum(PRIORITY_KEYS).optional(),
  issue: txt(2000),
  openedAt: txt(40),
  assignedToId: idOpt,
  isChargeable: boolOpt,
  serviceCharge: numOpt,
  /** Edit only: look for a covering contract / warranty again. */
  recheckCoverage: boolOpt,
});

const assignSchema = z.object({ assignedToId: idOpt, note: txt(300) });
const reasonSchema = z.object({ reason: txt(500) });
const resolveSchema = z.object({
  resolution: txt(2000), rootCause: txt(1000), resolvedAt: txt(40), isChargeable: boolOpt, serviceCharge: numOpt,
});
const closeSchema = z.object({ customerSignOffName: txt(120), rating: numOpt, feedback: txt(1000) });
const visitSchema = z.object({
  visitDate: txt(30), startTime: txt(5), endTime: txt(5), hours: numOpt, workDone: txt(2000), nextAction: txt(1000),
  engineerId: idOpt, engineerName: txt(120),
});
const spareSchema = z.object({
  itemId: idOpt, qty: numOpt, rate: numOpt, isChargeable: boolOpt, warehouseId: idOpt, remarks: txt(300),
});
const issueSchema = z.object({
  partIds: idList,
  warehouseId: idOpt,
  /** Per line store choice; wins over the line's own store and the body's warehouseId. */
  lines: z.array(z.object({ partId: idOpt, warehouseId: idOpt })).max(200).optional(),
  date: txt(30),
});
const returnSchema = z.object({ date: txt(30), reason: txt(300) });
const billSchema = z.object({ serviceItemId: idOpt, serviceCharge: numOpt, date: txt(30), dueDate: txt(30) });

const contractSchema = z.object({
  partyId: idOpt,
  contractType: z.enum(CONTRACT_TYPE_KEYS).optional(),
  itemId: idOpt,
  serialNo: txt(80),
  serialId: idOpt,
  siteAddress: txt(500),
  startDate: txt(30),
  endDate: txt(30),
  visitsIncluded: numOpt,
  value: numOpt,
  notes: txt(2000),
});
const renewSchema = z.object({ startDate: txt(30), endDate: txt(30), value: numOpt, visitsIncluded: numOpt, notes: txt(500) });
const contractBillSchema = z.object({ serviceItemId: idOpt, date: txt(30), dueDate: txt(30) });

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(:\d{2})?(\.\d+)?$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A date-only value (UTC midnight of the calendar day). "" → null, undefined → undefined. */
function dayOf(raw: string | undefined, label: string): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === "") return null;
  let iso = raw.slice(0, 10);
  if (!ISO_DAY.test(raw)) {
    const parsed = new Date(raw);
    iso = Number.isNaN(parsed.getTime()) ? "" : todayISO(parsed);
  }
  const d = new Date(`${iso}T00:00:00.000Z`);
  if (!iso || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso || d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2100) {
    throw new HttpError(`Enter a valid ${label}`, 422);
  }
  return d;
}

/** An instant: datetime-local values ("2026-12-24T10:30") are IST wall-clock time. */
function instantOf(raw: string | undefined, label: string): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === "") return null;
  const local = LOCAL_DT.exec(raw);
  const d = local
    ? new Date(`${local[1]}T${local[2]}${local[3] ?? ":00"}+05:30`)
    : ISO_DAY.test(raw) ? new Date(`${raw}T00:00:00+05:30`) : new Date(raw);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2100) throw new HttpError(`Enter a valid ${label}`, 422);
  return d;
}

const dayDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

function money(v: number | null | undefined, label: string): number | null | undefined {
  if (v === undefined || v === null) return v;
  if (v < 0) throw new HttpError(`${label} cannot be negative`, 422);
  if (v > MAX_MONEY) throw new HttpError(`${label} is too large`, 422);
  return r2(v);
}

function needReason(raw: string | undefined, what: string): string {
  const reason = raw ?? "";
  if (reason.length < REASON_MIN) throw new HttpError(`Give the reason ${what} (at least ${REASON_MIN} characters)`, 422);
  return reason;
}

/* ───────── shared lookups ───────── */

const PARTY_SELECT = {
  id: true, code: true, name: true, type: true, isActive: true, contactPerson: true, phone: true, mobile: true, email: true,
  gstin: true, stateCode: true, addressLine: true, addressLine2: true, city: true, pincode: true, creditDays: true,
  shipSameAsBilling: true, shipName: true, shipAddressLine: true, shipAddressLine2: true, shipCity: true, shipPincode: true,
} satisfies Prisma.PartySelect;
type PartyRow = Prisma.PartyGetPayload<{ select: typeof PARTY_SELECT }>;

const SERIAL_SELECT = {
  id: true, serialNo: true, itemId: true, status: true, warrantyUntil: true, dispatchedAt: true, partyId: true,
  item: { select: { id: true, code: true, name: true } },
  party: { select: { id: true, name: true } },
} satisfies Prisma.SerialNumberSelect;
type SerialRow = Prisma.SerialNumberGetPayload<{ select: typeof SERIAL_SELECT }>;

const CONTRACT_COVER_SELECT = {
  id: true, number: true, contractType: true, status: true, partyId: true, itemId: true, serialId: true, serialNo: true,
  startDate: true, endDate: true, visitsIncluded: true,
} satisfies Prisma.ServiceContractSelect;
type ContractCoverRow = Prisma.ServiceContractGetPayload<{ select: typeof CONTRACT_COVER_SELECT }>;
type CoverContract = ContractLike & { visitsIncluded: number | null };

const likeOf = (c: ContractCoverRow): CoverContract => ({
  id: c.id, number: c.number, contractType: c.contractType, status: c.status, partyId: c.partyId, itemId: c.itemId,
  serialId: c.serialId, serialNo: c.serialNo, start: isoDay(c.startDate), end: isoDay(c.endDate), visitsIncluded: c.visitsIncluded,
});

async function requireCustomer(partyId: number, db: DbClient): Promise<PartyRow> {
  const p = await db.party.findUnique({ where: { id: partyId }, select: PARTY_SELECT });
  if (!p) throw new HttpError("Customer not found", 404);
  if (p.type === "SUPPLIER") throw new HttpError(`${p.name} is a supplier — service calls and contracts are for customers`, 422);
  if (!p.isActive) throw new HttpError(`${p.name} is inactive — reactivate the party first`, 422);
  return p;
}

async function requireProduct(itemId: number, db: DbClient) {
  const item = await db.item.findUnique({ where: { id: itemId }, select: { id: true, code: true, name: true, type: true } });
  if (!item) throw new HttpError("Product not found", 404);
  if (item.type === "SERVICE") throw new HttpError(`${item.code} is a service item — pick the product being serviced`, 422);
  return item;
}

/**
 * The serial on the call: a known SerialNumber (by id, or by its number — optionally within the
 * product), otherwise the typed text is kept as a free-text serial.
 */
async function resolveSerial(
  input: { serialId: number | null | undefined; serialNo: string | null | undefined; itemId: number | null | undefined },
  db: DbClient,
): Promise<{ serial: SerialRow | null; serialNo: string | null; itemId: number | null }> {
  const itemId = input.itemId ?? null;
  if (input.serialId) {
    const s = await db.serialNumber.findUnique({ where: { id: input.serialId }, select: SERIAL_SELECT });
    if (!s) throw new HttpError("Serial number not found", 404);
    if (itemId && s.itemId !== itemId) throw new HttpError(`Serial ${s.serialNo} belongs to ${s.item.code} — pick that product or correct the serial`, 422);
    return { serial: s, serialNo: s.serialNo, itemId: s.itemId };
  }
  const typed = (input.serialNo ?? "").trim();
  if (!typed) return { serial: null, serialNo: null, itemId };
  const variants = [...new Set([typed, typed.toUpperCase(), typed.toLowerCase()])];
  const matches = await db.serialNumber.findMany({
    where: { serialNo: { in: variants }, ...(itemId ? { itemId } : {}) },
    select: SERIAL_SELECT,
    take: 5,
  });
  if (matches.length === 1) return { serial: matches[0], serialNo: matches[0].serialNo, itemId: matches[0].itemId };
  if (matches.length > 1) throw new HttpError(`Serial ${typed} exists for more than one product — pick the product`, 422);
  if (itemId) {
    const elsewhere = await db.serialNumber.findFirst({ where: { serialNo: { in: variants } }, select: { item: { select: { code: true } } } });
    if (elsewhere) throw new HttpError(`Serial ${typed} is recorded against ${elsewhere.item.code} — pick that product or correct the serial`, 422);
  }
  return { serial: null, serialNo: typed, itemId };
}

type CoverageResult = Coverage<CoverContract> & { day: string };

/** Coverage on the call date: the customer's active contracts plus the serial's own warranty. */
export async function coverageFor(
  input: { partyId: number; itemId: number | null; serial: SerialRow | null; serialNo: string | null; at: Date; contractId?: number | null },
  db: DbClient = prisma,
): Promise<CoverageResult> {
  const day = todayISO(input.at);
  const rows = await db.serviceContract.findMany({
    where: { partyId: input.partyId, status: "ACTIVE", startDate: { lte: dayDate(day) }, endDate: { gte: dayDate(day) } },
    select: CONTRACT_COVER_SELECT,
  });
  let candidates = rows.map(likeOf);
  const cin: CoverageInput = {
    partyId: input.partyId, itemId: input.itemId, serialId: input.serial?.id ?? null, serialNo: input.serial?.serialNo ?? input.serialNo,
    day, serialWarrantyUntil: input.serial?.warrantyUntil ? isoDay(input.serial.warrantyUntil) : null,
  };
  if (input.contractId) {
    const chosen = candidates.find((c) => c.id === input.contractId);
    if (!chosen || !contractCovers(chosen, cin)) {
      const c = await db.serviceContract.findUnique({ where: { id: input.contractId }, select: { number: true } });
      if (!c) throw new HttpError("Contract not found", 404);
      throw new HttpError(`Contract ${c.number} does not cover this equipment for this customer on ${fmtDate(dayDate(day))}`, 422);
    }
    candidates = [chosen];
  }
  return { ...coverageOf(cin, candidates), day };
}

/** The site for a new call / contract: the ship-to address when it differs, else the billing address. */
function partySite(p: PartyRow): string | null {
  const ship = !p.shipSameAsBilling && Boolean(p.shipAddressLine || p.shipCity);
  const parts = ship
    ? [p.shipName, p.shipAddressLine, p.shipAddressLine2, p.shipCity, p.shipPincode]
    : [p.addressLine, p.addressLine2, p.city, p.pincode];
  const s = parts.map((x) => (x ?? "").trim()).filter(Boolean).join(", ");
  return s || null;
}

export async function serviceEngineers(db: DbClient = prisma) {
  const users = await db.user.findMany({
    where: { isActive: true, role: { in: ENGINEER_ROLES } },
    select: { id: true, name: true, email: true, role: true, department: { select: { name: true } } },
    orderBy: [{ name: "asc" }],
  });
  const loads = await db.serviceCall.groupBy({
    by: ["assignedToId"],
    where: { status: { in: [...ACTIVE_STATUSES] }, assignedToId: { in: users.map((u) => u.id) } },
    _count: { _all: true },
  });
  const load = new Map(loads.map((l) => [l.assignedToId, l._count._all]));
  return users.map((u) => ({
    id: u.id, name: u.name, email: u.email, role: u.role, department: u.department?.name ?? null, openCalls: load.get(u.id) ?? 0,
  }));
}
export type ServiceEngineer = Awaited<ReturnType<typeof serviceEngineers>>[number];

async function requireEngineer(id: number, db: DbClient) {
  const u = await db.user.findUnique({ where: { id }, select: { id: true, name: true, email: true, role: true, isActive: true } });
  if (!u) throw new HttpError("Engineer not found", 404);
  if (!u.isActive) throw new HttpError(`${u.name} is inactive — pick an active engineer`, 422);
  if (!(ENGINEER_ROLES as string[]).includes(u.role)) throw new HttpError(`${u.name} (${u.role}) cannot see service calls — pick an engineer with service access`, 422);
  return u;
}

async function requireStore(warehouseId: number, db: DbClient) {
  const wh = await db.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true, code: true, name: true, isActive: true } });
  if (!wh) throw new HttpError("Store not found", 404);
  if (!wh.isActive) throw new HttpError(`${wh.code} is inactive — pick another store`, 422);
  if (wh.code === "WH-BAY") throw new HttpError("Spares cannot be issued from the shop-floor bay — pick a store", 422);
  return wh;
}

async function requireSpareItem(itemId: number, db: DbClient) {
  const item = await db.item.findUnique({
    where: { id: itemId },
    select: { id: true, code: true, name: true, type: true, isActive: true, saleRate: true, gstRate: true },
  });
  if (!item) throw new HttpError("Spare item not found", 404);
  if (item.type === "SERVICE") throw new HttpError(`${item.code} is a service item — bill labour as the service charge, not as a spare`, 422);
  if (!item.isActive) throw new HttpError(`${item.code} is inactive`, 422);
  return item;
}

/** The SERVICE item for a service-charge / contract invoice line (explicit, preferred code, or the first active one). */
async function requireServiceItem(itemId: number | null | undefined, preferredCode: string, db: DbClient) {
  const select = { id: true, code: true, name: true, type: true, isActive: true, gstRate: true, hsnCode: true } as const;
  if (itemId) {
    const it = await db.item.findUnique({ where: { id: itemId }, select });
    if (!it) throw new HttpError("Service item not found", 404);
    if (it.type !== "SERVICE") throw new HttpError(`${it.code} is not a service item — pick an item of type Service (with its SAC code)`, 422);
    if (!it.isActive) throw new HttpError(`${it.code} is inactive`, 422);
    return it;
  }
  const preferred = await db.item.findFirst({ where: { code: preferredCode, type: "SERVICE", isActive: true }, select });
  if (preferred) return preferred;
  const first = await db.item.findFirst({ where: { type: "SERVICE", isActive: true }, orderBy: { code: "asc" }, select });
  if (!first) throw new HttpError("Create a service item (type Service, with its SAC code) to bill service charges", 422);
  return first;
}

export async function serviceItems(db: DbClient = prisma) {
  const rows = await db.item.findMany({
    where: { type: "SERVICE", isActive: true },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, gstRate: true, hsnCode: true, saleRate: true },
  });
  return rows.map((r) => ({ id: r.id, code: r.code, name: r.name, gstRate: Number(r.gstRate), sac: r.hsnCode, rate: Number(r.saleRate ?? 0) }));
}

/* ───────── read model ───────── */

export const callInclude = {
  party: { select: PARTY_SELECT },
  item: { select: { id: true, code: true, name: true, type: true, isActive: true, serialTracked: true, lotTracked: true, uom: { select: { code: true } } } },
  serial: { select: SERIAL_SELECT },
  contract: { select: { ...CONTRACT_COVER_SELECT, siteAddress: true } },
  assignedTo: { select: { id: true, name: true, email: true, role: true } },
  invoice: { select: { id: true, number: true, status: true, date: true, total: true } },
  visits: {
    orderBy: [{ visitDate: "asc" }, { startTime: "asc" }, { id: "asc" }],
    include: { engineer: { select: { id: true, name: true } } },
  },
  spareParts: {
    orderBy: { id: "asc" },
    include: {
      item: { select: { id: true, code: true, name: true, gstRate: true, saleRate: true, lotTracked: true, serialTracked: true, uom: { select: { code: true } } } },
      warehouse: { select: { id: true, code: true, name: true } },
    },
  },
} satisfies Prisma.ServiceCallInclude;
export type ServiceCallFull = Prisma.ServiceCallGetPayload<{ include: typeof callInclude }>;

export async function loadServiceCall(id: number, db: DbClient = prisma): Promise<ServiceCallFull | null> {
  return db.serviceCall.findUnique({ where: { id }, include: callInclude });
}

const liveInvoice = (inv: { status: string } | null | undefined) => Boolean(inv) && inv?.status !== "CANCELLED";

function sparesForBilling(parts: { id: number; isChargeable: boolean; qty: unknown; rate: unknown; issuedAt: Date | null }[]): SpareForBilling[] {
  return parts.map((p) => ({ id: p.id, isChargeable: p.isChargeable, qty: Number(p.qty), rate: Number(p.rate), issued: Boolean(p.issuedAt) }));
}

export function callStateOf(call: {
  status: string; assignedToId: number | null; isChargeable: boolean; serviceCharge: unknown;
  invoice: { status: string } | null;
  spareParts: { id: number; isChargeable: boolean; qty: unknown; rate: unknown; issuedAt: Date | null }[];
}): CallState {
  const bill = billingSummary({ isChargeable: call.isChargeable, serviceCharge: Number(call.serviceCharge) }, sparesForBilling(call.spareParts));
  return {
    status: call.status,
    assignedToId: call.assignedToId,
    billed: liveInvoice(call.invoice),
    issuedSpares: call.spareParts.filter((p) => p.issuedAt).length,
    waitingSpares: call.spareParts.filter((p) => !p.issuedAt).length,
    billable: bill.total,
    chargeable: call.isChargeable,
  };
}

/** Everything the detail page and GET /service-calls/:id show (JSON-safe). */
export function serviceCallView(call: ServiceCallFull, user: SessionUser, now: Date = new Date()) {
  const state = callStateOf(call);
  const canWrite = isServiceDesk(user);
  const isAssignee = call.assignedToId === user.id;
  const canBill = canBillService(user.role);
  const spares = call.spareParts.map((p) => ({
    id: p.id,
    itemId: p.itemId,
    itemCode: p.item.code,
    itemName: p.item.name,
    uom: p.item.uom?.code ?? "",
    tracked: p.item.lotTracked || p.item.serialTracked,
    serialTracked: p.item.serialTracked,
    qty: Number(p.qty),
    rate: Number(p.rate),
    amount: r2(Number(p.qty) * Number(p.rate)),
    gstRate: Number(p.item.gstRate),
    isChargeable: p.isChargeable,
    warehouseId: p.warehouseId,
    warehouse: p.warehouse ? `${p.warehouse.code} · ${p.warehouse.name}` : null,
    issuedAt: p.issuedAt?.toISOString() ?? null,
    stockRefNo: p.stockRefNo,
    remarks: p.remarks,
  }));
  const visits = call.visits.map((v) => ({
    id: v.id,
    visitDate: v.visitDate.toISOString(),
    engineerId: v.engineerId,
    engineer: v.engineer?.name ?? v.engineerName ?? "-",
    external: !v.engineerId && Boolean(v.engineerName),
    startTime: v.startTime?.toISOString() ?? null,
    endTime: v.endTime?.toISOString() ?? null,
    hours: v.hours === null ? null : Number(v.hours),
    workDone: v.workDone,
    nextAction: v.nextAction,
    createdById: v.createdById,
    canDelete: state.status !== "CLOSED" && state.status !== "CANCELLED" && (canWrite || (isAssignee && v.createdById === user.id)),
  }));
  const hours = r2(visits.reduce((s, v) => s + (v.hours ?? 0), 0));
  const billing = billingSummary({ isChargeable: call.isChargeable, serviceCharge: Number(call.serviceCharge) }, sparesForBilling(call.spareParts));
  return {
    id: call.id,
    number: call.number,
    openedAt: call.openedAt.toISOString(),
    status: call.status,
    statusLabel: callStatusLabel(call.status),
    callType: call.callType,
    callTypeLabel: callTypeLabel(call.callType),
    priority: call.priority,
    source: call.source,
    issue: call.issue,
    contactName: call.contactName,
    contactPhone: call.contactPhone,
    siteAddress: call.siteAddress,
    party: { id: call.party.id, code: call.party.code, name: call.party.name, gstin: call.party.gstin, city: call.party.city, phone: call.party.mobile || call.party.phone },
    item: call.item ? { id: call.item.id, code: call.item.code, name: call.item.name, tracked: call.item.serialTracked || call.item.lotTracked } : null,
    serialNo: call.serialNo,
    serial: call.serial ? {
      id: call.serial.id, serialNo: call.serial.serialNo, status: call.serial.status,
      warrantyUntil: call.serial.warrantyUntil?.toISOString() ?? null, dispatchedAt: call.serial.dispatchedAt?.toISOString() ?? null,
      holder: call.serial.party?.name ?? null, holderIsCustomer: call.serial.partyId === call.partyId,
    } : null,
    contract: call.contract ? {
      id: call.contract.id, number: call.contract.number, contractType: call.contract.contractType, status: call.contract.status,
      start: isoDay(call.contract.startDate), end: isoDay(call.contract.endDate), visitsIncluded: call.contract.visitsIncluded,
    } : null,
    underWarranty: call.underWarranty,
    slaDueAt: call.slaDueAt?.toISOString() ?? null,
    sla: slaStatus(call, now),
    assignedTo: call.assignedTo ? { id: call.assignedTo.id, name: call.assignedTo.name, role: call.assignedTo.role } : null,
    assignedAt: call.assignedAt?.toISOString() ?? null,
    holdReason: call.holdReason,
    resolution: call.resolution,
    rootCause: call.rootCause,
    resolvedAt: call.resolvedAt?.toISOString() ?? null,
    resolutionHours: resolutionHours(call.openedAt, call.resolvedAt),
    closedAt: call.closedAt?.toISOString() ?? null,
    customerSignOffName: call.customerSignOffName,
    rating: call.rating,
    feedback: call.feedback,
    isChargeable: call.isChargeable,
    serviceCharge: Number(call.serviceCharge),
    invoice: call.invoice ? { id: call.invoice.id, number: call.invoice.number, status: call.invoice.status, date: call.invoice.date.toISOString(), total: Number(call.invoice.total) } : null,
    cancelReason: call.cancelReason,
    createdAt: call.createdAt.toISOString(),
    updatedAt: call.updatedAt.toISOString(),
    visits,
    spares,
    totals: { visits: visits.length, hours, billing },
    state,
    actions: callActions(state, { canWrite, isAssignee, canBill }),
    permissions: { canWrite, isAssignee, canBill },
    /** Issued spares of lot / serial tracked items still to be allocated on /lots/allocate. */
    lotsToAllocate: spares.some((s) => s.tracked && s.issuedAt),
  };
}
export type ServiceCallView = ReturnType<typeof serviceCallView>;

export async function getServiceCallResponse(id: number, user: SessionUser): Promise<Response> {
  const call = await loadServiceCall(id);
  if (!call) return bad("Service call not found", 404);
  return ok(serviceCallView(call, user));
}

const AUDIT_LABEL: Record<string, string> = {
  CREATE: "Call logged", UPDATE: "Details updated", ASSIGN: "Engineer assigned", START: "Work started", HOLD: "Put on hold",
  RESUME: "Work resumed", RESOLVE: "Resolved", CLOSE: "Closed with customer sign-off", REOPEN: "Reopened", CANCEL: "Cancelled",
  SPARE: "Spare added", SPARE_UPDATE: "Spare line changed", SPARE_DELETE: "Spare line removed", ISSUE: "Spares issued from stores",
  RETURN: "Spare returned to stores", BILL: "Invoice raised", VISIT_DELETE: "Visit removed",
};

export type TimelineEvent = { key: string; at: string; action: string; label: string; by: string | null; detail: string | null };

/** Audit trail of the call plus its visits, oldest first. */
export async function serviceCallTimeline(call: ServiceCallFull, db: DbClient = prisma): Promise<TimelineEvent[]> {
  const logs = await db.auditLog.findMany({
    where: { entity: "ServiceCall", entityId: call.id },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, action: true, userEmail: true, createdAt: true },
  });
  const emails = [...new Set(logs.map((l) => l.userEmail).filter((e): e is string => Boolean(e)))];
  const users = emails.length ? await db.user.findMany({ where: { email: { in: emails } }, select: { email: true, name: true } }) : [];
  const nameOf = new Map(users.map((u) => [u.email, u.name]));
  const lastIndex = (action: string) => logs.map((l) => l.action).lastIndexOf(action);
  const detailFor = (action: string, index: number): string | null => {
    if (index !== lastIndex(action)) return null;
    switch (action) {
      case "ASSIGN": return call.assignedTo ? `To ${call.assignedTo.name}` : null;
      case "HOLD": return call.status === "ON_HOLD" ? call.holdReason : null;
      case "RESOLVE": return call.resolution ? `${call.resolution}${call.rootCause ? ` · Root cause: ${call.rootCause}` : ""}` : null;
      case "CLOSE": return call.customerSignOffName ? `Signed off by ${call.customerSignOffName}${call.rating ? ` · rated ${call.rating}/5` : ""}` : null;
      case "CANCEL": return call.cancelReason;
      case "BILL": return call.invoice ? `${call.invoice.number} (${call.invoice.status.toLowerCase()})` : null;
      default: return null;
    }
  };
  const events: TimelineEvent[] = [];
  logs.forEach((l, index) => {
    if (l.action === "VISIT") return;
    events.push({
      key: `a${l.id}`, at: l.createdAt.toISOString(), action: l.action, label: AUDIT_LABEL[l.action] ?? l.action,
      by: l.userEmail ? nameOf.get(l.userEmail) ?? l.userEmail : null, detail: detailFor(l.action, index),
    });
  });
  for (const v of call.visits) {
    events.push({
      key: `v${v.id}`, at: (v.startTime ?? v.visitDate).toISOString(), action: "VISIT", label: "Site visit",
      by: v.engineer?.name ?? v.engineerName ?? null,
      detail: [v.workDone, v.hours ? `${Number(v.hours)} h` : null, v.nextAction ? `Next: ${v.nextAction}` : null].filter(Boolean).join(" · ") || null,
    });
  }
  events.sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key));
  return events;
}

/* ───────── list + KPIs ───────── */

const LIST_SELECT = {
  id: true, number: true, openedAt: true, status: true, callType: true, priority: true, issue: true, slaDueAt: true,
  resolvedAt: true, closedAt: true, underWarranty: true, isChargeable: true, serviceCharge: true, serialNo: true,
  contactName: true, contactPhone: true, assignedToId: true, partyId: true, createdAt: true,
  party: { select: { id: true, code: true, name: true, city: true } },
  item: { select: { code: true, name: true } },
  contract: { select: { number: true, contractType: true } },
  assignedTo: { select: { id: true, name: true } },
  invoice: { select: { id: true, number: true, status: true } },
  spareParts: { select: { id: true, qty: true, rate: true, isChargeable: true, issuedAt: true } },
  _count: { select: { visits: true } },
} satisfies Prisma.ServiceCallSelect;
type ListRow = Prisma.ServiceCallGetPayload<{ select: typeof LIST_SELECT }>;

function rowOf(c: ListRow, now: Date) {
  const sla = slaStatus(c, now);
  const billing = billingSummary({ isChargeable: c.isChargeable, serviceCharge: Number(c.serviceCharge) }, sparesForBilling(c.spareParts));
  const billed = liveInvoice(c.invoice);
  const toBill = (c.status === "RESOLVED" || c.status === "CLOSED") && !billed && billing.total > 0.005;
  return {
    id: c.id,
    number: c.number,
    openedAt: c.openedAt.toISOString(),
    party: c.party.name,
    partyCode: c.party.code,
    partyId: String(c.partyId),
    city: c.party.city ?? "",
    product: c.item ? `${c.item.code} · ${c.item.name}` : "-",
    serialNo: c.serialNo ?? "",
    callType: c.callType,
    callTypeLabel: callTypeLabel(c.callType),
    priority: c.priority,
    status: c.status,
    statusLabel: callStatusLabel(c.status),
    engineer: c.assignedTo?.name ?? "Unassigned",
    engineerId: c.assignedToId ? String(c.assignedToId) : "none",
    slaDueAt: c.slaDueAt?.toISOString() ?? null,
    slaState: sla.state,
    slaLabel: sla.label,
    overdue: sla.state === "BREACHED",
    cover: c.contract ? c.contract.number : c.underWarranty ? "Warranty" : c.isChargeable ? "Chargeable" : "No charge",
    billable: billing.total,
    billed,
    toBill,
    /** Live invoice only: a cancelled one no longer bills the call. */
    invoiceNumber: billed ? c.invoice?.number ?? "" : "",
    resolvedAt: c.resolvedAt?.toISOString() ?? null,
    resolutionHours: resolutionHours(c.openedAt, c.resolvedAt),
    issue: c.issue.length > 140 ? `${c.issue.slice(0, 137)}…` : c.issue,
    contact: [c.contactName, c.contactPhone].filter(Boolean).join(" · "),
    visits: c._count.visits,
  };
}
export type ServiceCallRow = ReturnType<typeof rowOf>;

export type CallListFilters = {
  status?: string | null; callType?: string | null; priority?: string | null; assignedToId?: number | "none" | null;
  partyId?: number | null; q?: string | null; limit?: number;
};

/**
 * Resolved / closed calls without a live invoice that carry something chargeable (a service charge or a
 * chargeable spare); the exact amount is checked on the rows. Keeps the free calls of past years out of
 * the to-bill list and KPI.
 */
const UNBILLED_CHARGEABLE: Prisma.ServiceCallWhereInput = {
  status: { in: ["RESOLVED", "CLOSED"] },
  AND: [
    { OR: [{ invoiceId: null }, { invoice: { status: "CANCELLED" } }] },
    { OR: [{ isChargeable: true, serviceCharge: { gt: 0 } }, { spareParts: { some: { isChargeable: true } } }] },
  ],
};

export async function serviceCallRows(f: CallListFilters, now: Date = new Date(), db: DbClient = prisma): Promise<ServiceCallRow[]> {
  const and: Prisma.ServiceCallWhereInput[] = [];
  const status = (f.status ?? "").toUpperCase();
  if (status === "ACTIVE") and.push({ status: { in: [...ACTIVE_STATUSES] } });
  else if (status === "OVERDUE") and.push({ status: { in: [...ACTIVE_STATUSES] }, slaDueAt: { lt: now } });
  else if (status === "TO_BILL") and.push(UNBILLED_CHARGEABLE);
  else if (status && (["OPEN", "ASSIGNED", "IN_PROGRESS", "ON_HOLD", "RESOLVED", "CLOSED", "REOPENED", "CANCELLED"] as string[]).includes(status)) {
    and.push({ status: status as ServiceCallStatus });
  }
  if (f.callType && (CALL_TYPE_KEYS as readonly string[]).includes(f.callType)) and.push({ callType: f.callType as (typeof CALL_TYPE_KEYS)[number] });
  if (f.priority && (PRIORITY_KEYS as readonly string[]).includes(f.priority)) and.push({ priority: f.priority as (typeof PRIORITY_KEYS)[number] });
  if (f.assignedToId === "none") and.push({ assignedToId: null });
  else if (typeof f.assignedToId === "number") and.push({ assignedToId: f.assignedToId });
  if (f.partyId) and.push({ partyId: f.partyId });
  const q = (f.q ?? "").trim();
  if (q) {
    and.push({
      OR: [
        { number: { contains: q } }, { serialNo: { contains: q } }, { contactName: { contains: q } }, { contactPhone: { contains: q } },
        { issue: { contains: q } }, { party: { name: { contains: q } } }, { party: { code: { contains: q } } },
      ],
    });
  }
  const rows = await db.serviceCall.findMany({
    where: and.length ? { AND: and } : {},
    orderBy: [{ openedAt: "desc" }, { id: "desc" }],
    take: Math.min(Math.max(f.limit ?? 500, 1), 2000),
    select: LIST_SELECT,
  });
  const out = rows.map((r) => rowOf(r, now));
  return status === "TO_BILL" ? out.filter((r) => r.toBill) : out;
}

export async function serviceCallKpis(now: Date = new Date(), db: DbClient = prisma) {
  const active = await db.serviceCall.findMany({
    where: { status: { in: [...ACTIVE_STATUSES] } },
    select: { slaDueAt: true, assignedToId: true, priority: true },
  });
  const monthStart = new Date(`${todayISO(now).slice(0, 7)}-01T00:00:00+05:30`);
  const resolved = await db.serviceCall.findMany({
    where: { status: { in: ["RESOLVED", "CLOSED"] }, resolvedAt: { gte: monthStart } },
    select: { openedAt: true, resolvedAt: true, slaDueAt: true },
  });
  const hours = resolved.map((r) => resolutionHours(r.openedAt, r.resolvedAt)).filter((h): h is number => h !== null);
  const met = resolved.filter((r) => r.slaDueAt && r.resolvedAt && r.resolvedAt.getTime() <= r.slaDueAt.getTime()).length;
  const unbilled = await db.serviceCall.findMany({
    where: UNBILLED_CHARGEABLE,
    select: { isChargeable: true, serviceCharge: true, spareParts: { select: { id: true, qty: true, rate: true, isChargeable: true, issuedAt: true } } },
  });
  const bills = unbilled
    .map((c) => billingSummary({ isChargeable: c.isChargeable, serviceCharge: Number(c.serviceCharge) }, sparesForBilling(c.spareParts)).total)
    .filter((t) => t > 0.005);
  return {
    open: active.length,
    overdue: active.filter((c) => c.slaDueAt && c.slaDueAt.getTime() < now.getTime()).length,
    unassigned: active.filter((c) => !c.assignedToId).length,
    urgent: active.filter((c) => c.priority === "URGENT").length,
    resolvedThisMonth: resolved.length,
    avgResolutionHours: hours.length ? r2(hours.reduce((s, h) => s + h, 0) / hours.length) : null,
    slaMetPct: resolved.length ? Math.round((met / resolved.length) * 100) : null,
    toBillCount: bills.length,
    toBillAmount: r2(bills.reduce((s, t) => s + t, 0)),
  };
}
export type ServiceCallKpis = Awaited<ReturnType<typeof serviceCallKpis>>;

export async function listServiceCalls(sp: URLSearchParams, user: SessionUser): Promise<Response> {
  const assigned = sp.get("assignedToId") ?? sp.get("engineer");
  const rows = await serviceCallRows({
    status: sp.get("status"),
    callType: sp.get("callType") ?? sp.get("type"),
    priority: sp.get("priority"),
    assignedToId: assigned === "me" || sp.get("mine") === "1" ? user.id : assigned === "none" ? "none" : posInt(assigned),
    partyId: posInt(sp.get("partyId")),
    q: sp.get("q"),
    limit: posInt(sp.get("limit")) ?? 500,
  });
  return ok({ rows, kpis: await serviceCallKpis() });
}

/* ───────── context for the call form (party defaults, serials, coverage, open calls) ───────── */

export async function serviceCallContext(sp: URLSearchParams): Promise<Record<string, unknown>> {
  const partyId = posInt(sp.get("partyId"));
  if (!partyId) throw new HttpError("Select the customer", 422);
  const party = await requireCustomer(partyId, prisma);
  const itemId = posInt(sp.get("itemId"));
  const at = instantOf(sp.get("openedAt") ?? undefined, "logged date and time") ?? new Date();
  let serialError: string | null = null;
  let resolved: Awaited<ReturnType<typeof resolveSerial>> = { serial: null, serialNo: null, itemId };
  try {
    if (itemId) await requireProduct(itemId, prisma);
    resolved = await resolveSerial({ serialId: posInt(sp.get("serialId")), serialNo: sp.get("serialNo"), itemId }, prisma);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    serialError = err.message;
  }
  const coverage = await coverageFor({ partyId, itemId: resolved.itemId, serial: resolved.serial, serialNo: resolved.serialNo, at }, prisma);
  const serials = await prisma.serialNumber.findMany({
    where: { partyId, ...(itemId ? { itemId } : {}) },
    orderBy: [{ dispatchedAt: "desc" }, { id: "desc" }],
    take: 200,
    select: { id: true, serialNo: true, status: true, warrantyUntil: true, item: { select: { id: true, code: true, name: true } } },
  });
  // Only contracts running on the call date can be picked (an upcoming renewal would be refused on save).
  const callDay = dayDate(todayISO(at));
  const contracts = await prisma.serviceContract.findMany({
    where: { partyId, status: "ACTIVE", startDate: { lte: callDay }, endDate: { gte: callDay } },
    orderBy: { endDate: "asc" },
    select: { ...CONTRACT_COVER_SELECT, item: { select: { code: true } } },
  });
  const openCalls = await prisma.serviceCall.findMany({
    where: {
      partyId, status: { in: [...ACTIVE_STATUSES] },
      ...(resolved.serialNo ? { serialNo: resolved.serialNo } : resolved.itemId ? { itemId: resolved.itemId } : {}),
    },
    orderBy: { openedAt: "desc" },
    take: 5,
    select: { id: true, number: true, status: true, issue: true, openedAt: true },
  });
  return {
    party: {
      id: party.id, name: party.name, contactName: party.contactPerson, contactPhone: party.mobile || party.phone || null,
      siteAddress: partySite(party),
    },
    serial: resolved.serial ? {
      id: resolved.serial.id, serialNo: resolved.serial.serialNo, itemId: resolved.serial.itemId, item: `${resolved.serial.item.code} · ${resolved.serial.item.name}`,
      status: resolved.serial.status, warrantyUntil: resolved.serial.warrantyUntil ? isoDay(resolved.serial.warrantyUntil) : null,
      holder: resolved.serial.party?.name ?? null, holderIsCustomer: resolved.serial.partyId === partyId,
    } : null,
    serialNo: resolved.serialNo,
    serialError,
    itemId: resolved.itemId,
    coverage: {
      covered: coverage.covered, underWarranty: coverage.underWarranty, warrantySource: coverage.warrantySource,
      labourChargeable: coverage.labourChargeable, sparesChargeable: coverage.sparesChargeable, summary: coverage.summary,
      contract: coverage.contract ? { id: coverage.contract.id, number: coverage.contract.number, contractType: coverage.contract.contractType, end: coverage.contract.end } : null,
    },
    serials: serials.map((s) => ({
      id: s.id, serialNo: s.serialNo, status: s.status, itemId: s.item.id, item: `${s.item.code} · ${s.item.name}`,
      warrantyUntil: s.warrantyUntil ? isoDay(s.warrantyUntil) : null,
    })),
    contracts: contracts.map((c) => ({
      id: c.id, number: c.number, contractType: c.contractType, start: isoDay(c.startDate), end: isoDay(c.endDate),
      scope: contractScope(c) === "SERIAL" ? `Serial ${c.serialNo}` : contractScope(c) === "ITEM" ? c.item?.code ?? "Product" : "All equipment",
    })),
    openCalls: openCalls.map((c) => ({ id: c.id, number: c.number, status: c.status, issue: c.issue.slice(0, 120), openedAt: c.openedAt.toISOString() })),
  };
}

/* ───────── create / update ───────── */

type ParsedCall = z.infer<typeof callSchema>;

function contactPhoneOf(raw: string | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === "") return null;
  if (!looksLikePhone(raw)) throw new HttpError("Enter a valid contact phone (10-digit mobile or landline with STD code)", 422);
  return raw;
}

/**
 * Log a service call (service desk). The seed passes `number` and `now` to create past calls through
 * the same rules.
 */
export async function createServiceCallTx(tx: DbClient, body: unknown, user: SessionUser, opts: { number?: string; now?: Date } = {}) {
  if (!isServiceDesk(user)) throw new HttpError(`Your role (${user.role}) cannot log service calls`, 403);
  const d: ParsedCall = parseBody(callSchema, body);
  const now = opts.now ?? new Date();
  if (!d.partyId) throw new HttpError("Select the customer", 422);
  const party = await requireCustomer(d.partyId, tx);
  const issue = d.issue ?? "";
  if (issue.length < 5) throw new HttpError("Describe the problem (at least 5 characters)", 422);
  if (d.itemId) await requireProduct(d.itemId, tx);
  const { serial, serialNo, itemId } = await resolveSerial({ serialId: d.serialId, serialNo: d.serialNo, itemId: d.itemId }, tx);
  const openedAt = instantOf(d.openedAt, "logged date and time") ?? now;
  if (openedAt.getTime() > now.getTime() + FUTURE_SLACK_MS) throw new HttpError("The call cannot be logged in the future", 422);
  const cov = await coverageFor({ partyId: party.id, itemId, serial, serialNo, at: openedAt, contractId: d.contractId ?? null }, tx);
  const callType = d.callType ?? "BREAKDOWN";
  if (callType === "WARRANTY" && !cov.underWarranty) {
    throw new HttpError(`A warranty claim needs a serial under warranty or an active warranty contract — ${cov.summary}`, 422);
  }
  const priority = d.priority ?? "MEDIUM";
  const isChargeable = d.isChargeable ?? cov.labourChargeable;
  const charge = money(d.serviceCharge, "Service charge") ?? 0;
  const contactPhone = contactPhoneOf(d.contactPhone);
  const engineer = d.assignedToId ? await requireEngineer(d.assignedToId, tx) : null;
  const number = opts.number ?? (await nextNumber("SC", tx));
  const created = await tx.serviceCall.create({
    data: {
      number,
      openedAt,
      partyId: party.id,
      contactName: d.contactName === undefined ? party.contactPerson : d.contactName || null,
      contactPhone: contactPhone === undefined ? party.mobile || party.phone || null : contactPhone,
      siteAddress: d.siteAddress === undefined ? partySite(party) : d.siteAddress || null,
      source: d.source || null,
      itemId,
      serialNo,
      serialId: serial?.id ?? null,
      contractId: cov.contract?.id ?? null,
      underWarranty: cov.underWarranty,
      callType,
      priority,
      issue,
      slaDueAt: slaDueAt(openedAt, priority),
      assignedToId: engineer?.id ?? null,
      assignedAt: engineer ? now : null,
      status: engineer ? "ASSIGNED" : "OPEN",
      isChargeable,
      serviceCharge: isChargeable ? charge : 0,
      createdById: user.id,
    },
  });
  await audit(user.email, "CREATE", "ServiceCall", created.id, tx);
  if (engineer) {
    await audit(user.email, "ASSIGN", "ServiceCall", created.id, tx);
    if (engineer.id !== user.id) await notifyAssigned(tx, engineer.id, created, party.name);
  }
  if (priority === "URGENT") {
    await notifyRoles(["ADMIN", "MANAGER"], {
      type: "INFO",
      title: `Urgent service call ${number}`,
      body: `${party.name}: ${issue.slice(0, 140)} — resolve within ${SLA_HOURS.URGENT} h`,
      link: `/service-calls/${created.id}`,
    }, tx);
  }
  return created;
}

async function notifyAssigned(
  db: DbClient, userId: number,
  call: { id: number; number: string; issue: string; slaDueAt: Date | null; priority: string }, partyName: string,
) {
  await notifyUsers([userId], {
    type: "ASSIGNMENT",
    title: `Service call ${call.number} assigned to you`,
    body: `${partyName} · ${call.priority.toLowerCase()} priority · ${call.issue.slice(0, 120)}${call.slaDueAt ? ` · resolve by ${fmtDateTime(call.slaDueAt)}` : ""}`,
    link: `/service-calls/${call.id}`,
  }, db);
}

export async function createServiceCall(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const created = await prisma.$transaction((tx) => createServiceCallTx(tx, body, user), TX);
  return ok({ id: created.id, number: created.number, status: created.status }, 201);
}

/** Edit the call details (service desk; not once closed or cancelled). */
export async function updateServiceCall(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isServiceDesk(user)) return bad(`Your role (${user.role}) cannot edit service calls`, 403);
  const d: ParsedCall = parseBody(callSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    const cur = await loadServiceCall(id, tx);
    if (!cur) throw new HttpError("Service call not found", 404);
    const state = callStateOf(cur);
    const blocker = callActionBlocker("edit", state);
    if (blocker) throw new HttpError(blocker, 409);
    const billedInv = liveInvoice(cur.invoice) ? cur.invoice : null;
    const data: Prisma.ServiceCallUncheckedUpdateManyInput = {};

    let party: PartyRow = cur.party;
    const partyChanged = d.partyId !== undefined && d.partyId !== cur.partyId;
    if (partyChanged) {
      if (!d.partyId) throw new HttpError("Select the customer", 422);
      if (!(["OPEN", "ASSIGNED"] as string[]).includes(cur.status)) throw new HttpError("The customer can only be changed before work starts", 409);
      if (state.issuedSpares) throw new HttpError("Spares were issued against this customer — return them before changing the customer", 409);
      if (billedInv) throw new HttpError(`The call is billed on ${billedInv.number} — cancel that invoice before changing the customer`, 409);
      party = await requireCustomer(d.partyId, tx);
      data.partyId = party.id;
    }

    const productSent = d.itemId !== undefined || d.serialNo !== undefined || d.serialId !== undefined;
    let itemId = cur.itemId;
    let serial: SerialRow | null = cur.serial;
    let serialNo = cur.serialNo;
    if (productSent) {
      const nextItem = d.itemId !== undefined ? d.itemId : cur.itemId;
      if (nextItem && nextItem !== cur.itemId) await requireProduct(nextItem, tx);
      const nextSerialId = d.serialId !== undefined ? d.serialId : d.serialNo !== undefined ? null : cur.serialId;
      const nextSerialNo = d.serialNo !== undefined ? d.serialNo : cur.serialNo;
      const r = await resolveSerial({ serialId: nextSerialId, serialNo: nextSerialNo, itemId: nextItem }, tx);
      itemId = r.itemId;
      serial = r.serial;
      serialNo = r.serialNo;
      data.itemId = itemId;
      data.serialId = serial?.id ?? null;
      data.serialNo = serialNo;
    }
    const productChanged = itemId !== cur.itemId || (serial?.id ?? null) !== cur.serialId || normSerial(serialNo) !== normSerial(cur.serialNo);

    const recheck = partyChanged || productChanged || d.recheckCoverage === true || (d.contractId !== undefined && d.contractId !== cur.contractId);
    let underWarranty = cur.underWarranty;
    let labourDefault = cur.isChargeable;
    if (recheck) {
      const cov = await coverageFor({ partyId: party.id, itemId, serial, serialNo, at: cur.openedAt, contractId: d.contractId ?? null }, tx);
      data.contractId = cov.contract?.id ?? null;
      data.underWarranty = cov.underWarranty;
      underWarranty = cov.underWarranty;
      labourDefault = cov.labourChargeable;
    }

    const callType = d.callType ?? cur.callType;
    if (callType === "WARRANTY" && !underWarranty) throw new HttpError("A warranty claim needs a serial under warranty or an active warranty contract", 422);
    if (d.callType && d.callType !== cur.callType) data.callType = d.callType;

    if (d.priority && d.priority !== cur.priority) {
      data.priority = d.priority;
      if (isActiveStatus(cur.status)) data.slaDueAt = slaDueAfterPriorityChange(cur.slaDueAt, cur.openedAt, cur.priority, d.priority);
    }

    // Not sent: a new cover sets the default — except on a billed call, whose charges stay as invoiced.
    const isChargeable = d.isChargeable !== undefined ? d.isChargeable : billedInv ? cur.isChargeable : labourDefault;
    const charge = d.serviceCharge !== undefined ? money(d.serviceCharge, "Service charge") ?? 0 : Number(cur.serviceCharge);
    const nextCharge = isChargeable ? charge : 0;
    if (billedInv && (isChargeable !== cur.isChargeable || nextCharge !== Number(cur.serviceCharge))) {
      throw new HttpError(`The call is billed on ${billedInv.number} — cancel that invoice before changing the charges`, 409);
    }
    if (isChargeable !== cur.isChargeable) data.isChargeable = isChargeable;
    if (nextCharge !== Number(cur.serviceCharge)) data.serviceCharge = nextCharge;

    if (d.issue !== undefined) {
      if (d.issue.length < 5) throw new HttpError("Describe the problem (at least 5 characters)", 422);
      data.issue = d.issue;
    }
    if (d.contactName !== undefined) data.contactName = d.contactName || null;
    const phone = contactPhoneOf(d.contactPhone);
    if (phone !== undefined) data.contactPhone = phone;
    if (d.siteAddress !== undefined) data.siteAddress = d.siteAddress || null;
    if (d.source !== undefined) data.source = d.source || null;

    if (!Object.keys(data).length) return { id, number: cur.number, changed: false };
    const claim = await tx.serviceCall.updateMany({ where: { id, updatedAt: cur.updatedAt, status: cur.status }, data });
    if (claim.count !== 1) throw new HttpError("The call changed meanwhile — refresh and try again", 409);
    await audit(user.email, "UPDATE", "ServiceCall", id, tx);
    return { id, number: cur.number, changed: true };
  }, TX);
  return ok(result);
}

/* ───────── status transitions ───────── */

type TransitionAction = Extract<CallActionKey, "assign" | "start" | "hold" | "resume" | "resolve" | "close" | "reopen" | "cancel">;
const TRANSITIONS: readonly TransitionAction[] = ["assign", "start", "hold", "resume", "resolve", "close", "reopen", "cancel"];
const VERB: Record<TransitionAction, string> = {
  assign: "assign", start: "start", hold: "put on hold", resume: "resume", resolve: "resolve", close: "close", reopen: "reopen", cancel: "cancel",
};

function denyMessage(action: CallActionKey, call: { number: string; status: string; assignedTo: { name: string } | null; assignedToId: number | null }, user: SessionUser): string {
  const desk = isServiceDesk(user);
  if (!desk && call.assignedToId !== user.id) {
    return call.assignedTo
      ? `Only the service desk or ${call.assignedTo.name} (assigned engineer) can update ${call.number}`
      : `Only the service desk can update ${call.number} until it is assigned to you`;
  }
  if (action === "reopen") return "Only the service desk can reopen a closed call";
  if (action === "bill") return `Your role (${user.role}) cannot raise invoices`;
  if (action === "edit") return "Only the service desk can edit the call details";
  return `Only the service desk can ${action in VERB ? VERB[action as TransitionAction] : action} a service call`;
}

function ensureMay(action: CallActionKey, call: ServiceCallFull, user: SessionUser) {
  const ctx = { canWrite: isServiceDesk(user), isAssignee: call.assignedToId === user.id, status: call.status };
  if (!mayActOnCall(action, ctx)) throw new HttpError(denyMessage(action, call, user), 403);
}

export async function callTransitionTx(
  tx: DbClient, id: number, action: TransitionAction, body: unknown, user: SessionUser, opts: { now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const cur = await loadServiceCall(id, tx);
  if (!cur) throw new HttpError("Service call not found", 404);
  ensureMay(action, cur, user);
  const state = callStateOf(cur);
  const blocker = callActionBlocker(action, state);
  if (blocker) throw new HttpError(blocker, 409);
  const desk = isServiceDesk(user);
  const status = nextStatus(action, cur.status) as ServiceCallStatus;
  const data: Prisma.ServiceCallUncheckedUpdateManyInput = { status };
  const after: (() => Promise<void>)[] = [];

  switch (action) {
    case "assign": {
      const d = parseBody(assignSchema, body);
      if (!d.assignedToId) throw new HttpError("Pick the engineer", 422);
      const eng = await requireEngineer(d.assignedToId, tx);
      if (eng.id === cur.assignedToId) throw new HttpError(`${cur.number} is already assigned to ${eng.name}`, 409);
      data.assignedToId = eng.id;
      data.assignedAt = now;
      const previous = cur.assignedTo;
      after.push(async () => {
        if (eng.id !== user.id) await notifyAssigned(tx, eng.id, cur, cur.party.name);
        if (previous && previous.id !== user.id && previous.id !== eng.id) {
          await notifyUsers([previous.id], {
            type: "INFO", title: `Service call ${cur.number} reassigned`, body: `Now handled by ${eng.name}${d.note ? ` — ${d.note}` : ""}`,
            link: `/service-calls/${cur.id}`,
          }, tx);
        }
      });
      break;
    }
    case "start":
      break;
    case "hold": {
      const d = parseBody(reasonSchema, body);
      data.holdReason = needReason(d.reason, "for the hold");
      break;
    }
    case "resume":
      data.holdReason = null;
      break;
    case "resolve": {
      const d = parseBody(resolveSchema, body);
      const resolution = d.resolution ?? "";
      if (resolution.length < 5) throw new HttpError("Describe what was done to resolve the call (at least 5 characters)", 422);
      const rootCause = d.rootCause ?? "";
      if ((ROOT_CAUSE_TYPES as readonly string[]).includes(cur.callType) && rootCause.length < 3) {
        throw new HttpError(`Record the root cause of the ${callTypeLabel(cur.callType).toLowerCase()}`, 422);
      }
      const resolvedAt = instantOf(d.resolvedAt, "resolved date and time") ?? now;
      if (resolvedAt.getTime() > now.getTime() + FUTURE_SLACK_MS) throw new HttpError("The resolved time cannot be in the future", 422);
      if (resolvedAt.getTime() < cur.openedAt.getTime()) throw new HttpError("The resolved time cannot be before the call was logged", 422);
      if ((d.isChargeable !== undefined || d.serviceCharge !== undefined) && !desk) {
        throw new HttpError("Only the service desk can change the charges", 403);
      }
      if (d.isChargeable !== undefined || d.serviceCharge !== undefined) {
        const chargeable = d.isChargeable ?? cur.isChargeable;
        const charge = d.serviceCharge !== undefined ? money(d.serviceCharge, "Service charge") ?? 0 : Number(cur.serviceCharge);
        if (state.billed && (chargeable !== cur.isChargeable || (chargeable ? charge : 0) !== Number(cur.serviceCharge))) {
          throw new HttpError(`The call is billed on ${cur.invoice?.number} — cancel that invoice before changing the charges`, 409);
        }
        data.isChargeable = chargeable;
        data.serviceCharge = chargeable ? charge : 0;
      }
      data.resolution = resolution;
      data.rootCause = rootCause || null;
      data.resolvedAt = resolvedAt;
      data.holdReason = null;
      if (cur.createdById && cur.createdById !== user.id) {
        after.push(() => notifyUsers([cur.createdById as number], {
          type: "INFO", title: `Service call ${cur.number} resolved`, body: `${cur.party.name}: ${resolution.slice(0, 140)}`,
          link: `/service-calls/${cur.id}`,
        }, tx));
      }
      break;
    }
    case "close": {
      const d = parseBody(closeSchema, body);
      const signOff = d.customerSignOffName ?? "";
      if (signOff.length < 2) throw new HttpError("Enter the name of the customer's representative who signed off", 422);
      let rating: number | null = null;
      if (d.rating !== undefined && d.rating !== null) {
        if (!Number.isInteger(d.rating) || d.rating < 1 || d.rating > 5) throw new HttpError("Rating must be a whole number from 1 to 5", 422);
        rating = d.rating;
      }
      data.customerSignOffName = signOff;
      data.rating = rating;
      data.feedback = d.feedback || null;
      data.closedAt = now;
      break;
    }
    case "reopen": {
      const d = parseBody(reasonSchema, body);
      const reason = needReason(d.reason, "for reopening");
      const previous = cur.resolution ? ` (previous resolution: ${cur.resolution})` : "";
      data.issue = `${cur.issue}\n\nReopened on ${fmtDateTime(now)} by ${user.name}: ${reason}${previous}`;
      data.resolution = null;
      data.rootCause = null;
      data.resolvedAt = null;
      data.closedAt = null;
      data.customerSignOffName = null;
      data.rating = null;
      data.feedback = null;
      data.holdReason = null;
      data.slaDueAt = slaDueAt(now, cur.priority);
      if (cur.assignedToId && cur.assignedToId !== user.id) {
        const engineerId = cur.assignedToId;
        after.push(() => notifyUsers([engineerId], {
          type: "ASSIGNMENT", title: `Service call ${cur.number} reopened`, body: `${cur.party.name}: ${reason.slice(0, 140)}`,
          link: `/service-calls/${cur.id}`,
        }, tx));
      }
      break;
    }
    case "cancel": {
      const d = parseBody(reasonSchema, body);
      data.cancelReason = needReason(d.reason, "for cancelling");
      if (cur.assignedToId && cur.assignedToId !== user.id) {
        const engineerId = cur.assignedToId;
        after.push(() => notifyUsers([engineerId], {
          type: "INFO", title: `Service call ${cur.number} cancelled`, body: data.cancelReason as string, link: `/service-calls/${cur.id}`,
        }, tx));
      }
      break;
    }
  }

  const claim = await tx.serviceCall.updateMany({ where: { id, status: cur.status, updatedAt: cur.updatedAt }, data });
  if (claim.count !== 1) throw new HttpError("The call changed meanwhile — refresh and try again", 409);
  await audit(user.email, action.toUpperCase(), "ServiceCall", id, tx);
  for (const fn of after) await fn();
  return { id, number: cur.number, status };
}

export async function serviceCallAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if ((TRANSITIONS as readonly string[]).includes(action)) {
    return ok(await prisma.$transaction((tx) => callTransitionTx(tx, id, action as TransitionAction, body, user), TX));
  }
  if (action === "bill") return billServiceCall(id, body, user);
  return bad(`Unknown service call action: ${action}`, 404);
}

/** Child rows changed: bump the call's updatedAt so a bill in flight notices. */
async function touch(tx: DbClient, id: number) {
  await tx.serviceCall.update({ where: { id }, data: { updatedAt: new Date() } });
}

/* ───────── visits ───────── */

export async function addVisitTx(tx: DbClient, callId: number, body: unknown, user: SessionUser, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const d = parseBody(visitSchema, body);
  const cur = await loadServiceCall(callId, tx);
  if (!cur) throw new HttpError("Service call not found", 404);
  ensureMay("visit", cur, user);
  const blocker = callActionBlocker("visit", callStateOf(cur));
  if (blocker) throw new HttpError(blocker, 409);
  const desk = isServiceDesk(user);

  const visitDate = dayOf(d.visitDate, "visit date") ?? businessDay(now);
  const day = isoDay(visitDate);
  if (day < todayISO(cur.openedAt)) throw new HttpError("The visit cannot be before the call was logged", 422);
  if (day > todayISO(now)) throw new HttpError("The visit date cannot be in the future", 422);

  const start = d.startTime || "";
  const end = d.endTime || "";
  if ((start && !HHMM.test(start)) || (end && !HHMM.test(end))) throw new HttpError("Enter times as HH:MM (24-hour)", 422);
  if (Boolean(start) !== Boolean(end)) throw new HttpError("Enter both the start and the end time, or neither", 422);
  let startTime: Date | null = null;
  let endTime: Date | null = null;
  let hours: number | null = null;
  if (start && end) {
    startTime = istInstant(day, start);
    endTime = istInstant(day, end);
    if (endTime.getTime() <= startTime.getTime()) throw new HttpError("The end time must be after the start time", 422);
    if (endTime.getTime() > now.getTime() + FUTURE_SLACK_MS) throw new HttpError("The visit cannot end in the future", 422);
    if (startTime.getTime() < cur.openedAt.getTime() - FUTURE_SLACK_MS) {
      throw new HttpError(`The visit cannot start before the call was logged (${fmtDateTime(cur.openedAt)})`, 422);
    }
    hours = hoursBetween(startTime, endTime);
  } else if (d.hours !== undefined && d.hours !== null) {
    if (d.hours <= 0 || d.hours > 24) throw new HttpError("Hours on site must be more than 0 and at most 24", 422);
    hours = r2(d.hours);
  }
  const workDone = d.workDone ?? "";
  if (workDone.length < 3) throw new HttpError("Describe the work done on the visit", 422);

  let engineerId: number | null = null;
  let engineerName: string | null = null;
  if (!desk) {
    if (d.engineerId && d.engineerId !== user.id) throw new HttpError("You can log only your own visits", 403);
    if (d.engineerName) throw new HttpError("Only the service desk can log visits by an outside technician", 403);
    engineerId = user.id;
  } else if (d.engineerId) {
    engineerId = (await requireEngineer(d.engineerId, tx)).id;
  } else if (d.engineerName) {
    if (d.engineerName.length < 2) throw new HttpError("Enter the technician's name", 422);
    engineerName = d.engineerName;
  } else {
    engineerId = cur.assignedToId ?? user.id;
  }

  const visit = await tx.serviceVisit.create({
    data: {
      callId, visitDate, engineerId, engineerName, startTime, endTime, hours, workDone, nextAction: d.nextAction || null, createdById: user.id,
    },
  });
  const next = nextStatus("visit", cur.status) as ServiceCallStatus;
  if (next !== cur.status) {
    const moved = await tx.serviceCall.updateMany({ where: { id: callId, status: cur.status }, data: { status: next } });
    if (moved.count !== 1) throw new HttpError("The call changed meanwhile — refresh and try again", 409);
    await audit(user.email, "START", "ServiceCall", callId, tx);
  } else {
    await touch(tx, callId);
  }
  await audit(user.email, "VISIT", "ServiceCall", callId, tx);
  return { id: visit.id, callId, status: next, hours };
}

export async function deleteVisit(callId: number, visitId: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const cur = await loadServiceCall(callId, tx);
    if (!cur) throw new HttpError("Service call not found", 404);
    const visit = cur.visits.find((v) => v.id === visitId);
    if (!visit) throw new HttpError("Visit not found", 404);
    if (cur.status === "CLOSED" || cur.status === "CANCELLED") throw new HttpError(`Visits of a ${callStatusLabel(cur.status).toLowerCase()} call cannot be removed`, 409);
    const desk = isServiceDesk(user);
    if (!desk && !(cur.assignedToId === user.id && visit.createdById === user.id)) throw new HttpError("Only the service desk or the engineer who logged it can remove a visit", 403);
    await tx.serviceVisit.delete({ where: { id: visitId } });
    await touch(tx, callId);
    await audit(user.email, "VISIT_DELETE", "ServiceCall", callId, tx);
    return { id: visitId, deleted: true };
  }, TX);
  return ok(result);
}

/* ───────── spares ───────── */

function qtyOf(v: number | null | undefined): number {
  if (v === undefined || v === null || !(v > 0)) throw new HttpError("Enter a quantity greater than zero", 422);
  if (v > MAX_QTY) throw new HttpError("Quantity is too large", 422);
  return r3(v);
}

export async function addSpareTx(tx: DbClient, callId: number, body: unknown, user: SessionUser) {
  const d = parseBody(spareSchema, body);
  const cur = await loadServiceCall(callId, tx);
  if (!cur) throw new HttpError("Service call not found", 404);
  ensureMay("spares", cur, user);
  const state = callStateOf(cur);
  const blocker = callActionBlocker("spares", state);
  if (blocker) throw new HttpError(blocker, 409);
  const desk = isServiceDesk(user);
  if (!desk && (d.rate !== undefined || d.isChargeable !== undefined)) throw new HttpError("Only the service desk can price spares or change their chargeability", 403);
  if (!d.itemId) throw new HttpError("Pick the spare part", 422);
  const item = await requireSpareItem(d.itemId, tx);
  const qty = qtyOf(d.qty);
  const rate = d.rate !== undefined && d.rate !== null ? money(d.rate, "Rate") ?? 0 : r2(Number(item.saleRate ?? 0));
  let isChargeable = d.isChargeable ?? (state.billed ? false : sparesChargeableFor({ underWarranty: cur.underWarranty, contractType: cur.contract?.contractType ?? null }));
  if (state.billed && isChargeable) {
    throw new HttpError(`The call is already billed on ${cur.invoice?.number} — add chargeable spares before billing, or invoice them separately`, 409);
  }
  if (!isChargeable) isChargeable = false;
  const warehouseId = d.warehouseId ? (await requireStore(d.warehouseId, tx)).id : null;
  const part = await tx.serviceSparePart.create({
    data: { callId, itemId: item.id, qty, rate, isChargeable, warehouseId, remarks: d.remarks || null },
  });
  await touch(tx, callId);
  await audit(user.email, "SPARE", "ServiceCall", callId, tx);
  return { id: part.id, callId, isChargeable, rate };
}

export async function updateSpare(callId: number, partId: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const d = parseBody(spareSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    const cur = await loadServiceCall(callId, tx);
    if (!cur) throw new HttpError("Service call not found", 404);
    ensureMay("spares", cur, user);
    const state = callStateOf(cur);
    const blocker = callActionBlocker("spares", state);
    if (blocker) throw new HttpError(blocker, 409);
    const part = cur.spareParts.find((p) => p.id === partId);
    if (!part) throw new HttpError("Spare line not found", 404);
    const desk = isServiceDesk(user);
    if (!desk && (d.rate !== undefined || d.isChargeable !== undefined)) throw new HttpError("Only the service desk can price spares or change their chargeability", 403);
    const data: Prisma.ServiceSparePartUncheckedUpdateInput = {};
    if (part.issuedAt) {
      const physical = (d.itemId !== undefined && d.itemId !== part.itemId)
        || (d.qty !== undefined && d.qty !== null && r3(d.qty) !== Number(part.qty))
        || (d.warehouseId !== undefined && d.warehouseId !== part.warehouseId);
      if (physical) throw new HttpError("This spare was issued from stores — return it to change the item, quantity or store", 409);
    } else {
      if (d.itemId !== undefined && d.itemId !== part.itemId) {
        if (!d.itemId) throw new HttpError("Pick the spare part", 422);
        data.itemId = (await requireSpareItem(d.itemId, tx)).id;
      }
      if (d.qty !== undefined) data.qty = qtyOf(d.qty);
      if (d.warehouseId !== undefined) data.warehouseId = d.warehouseId ? (await requireStore(d.warehouseId, tx)).id : null;
    }
    const chargeable = d.isChargeable ?? part.isChargeable;
    const rate = d.rate !== undefined ? money(d.rate, "Rate") ?? 0 : Number(part.rate);
    if (state.billed && (chargeable !== part.isChargeable || (part.isChargeable && rate !== Number(part.rate)) || (chargeable && data.qty !== undefined))) {
      throw new HttpError(`The call is billed on ${cur.invoice?.number} — cancel that invoice before changing chargeable spares`, 409);
    }
    if (chargeable !== part.isChargeable) data.isChargeable = chargeable;
    if (rate !== Number(part.rate)) data.rate = rate;
    if (d.remarks !== undefined) data.remarks = d.remarks || null;
    if (!Object.keys(data).length) return { id: partId, changed: false };
    await tx.serviceSparePart.update({ where: { id: partId }, data });
    await touch(tx, callId);
    await audit(user.email, "SPARE_UPDATE", "ServiceCall", callId, tx);
    return { id: partId, changed: true };
  }, TX);
  return ok(result);
}

export async function deleteSpare(callId: number, partId: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const cur = await loadServiceCall(callId, tx);
    if (!cur) throw new HttpError("Service call not found", 404);
    ensureMay("spares", cur, user);
    const blocker = callActionBlocker("spares", callStateOf(cur));
    if (blocker) throw new HttpError(blocker, 409);
    const part = cur.spareParts.find((p) => p.id === partId);
    if (!part) throw new HttpError("Spare line not found", 404);
    if (part.issuedAt) throw new HttpError("This spare was issued from stores — return it to stores instead of deleting it", 409);
    const gone = await tx.serviceSparePart.deleteMany({ where: { id: partId, callId, issuedAt: null } });
    if (gone.count !== 1) throw new HttpError("The spare line changed meanwhile — refresh and try again", 409);
    await touch(tx, callId);
    await audit(user.email, "SPARE_DELETE", "ServiceCall", callId, tx);
    return { id: partId, deleted: true };
  }, TX);
  return ok(result);
}

/**
 * Issue the waiting spares from stores: stock OUT (refType "SVC", refNo = call number, the same
 * negative-stock guard as every other issue) and the cost of the spares Dr COGS / Cr Stock.
 */
export async function issueSparesTx(tx: DbClient, callId: number, body: unknown, user: SessionUser, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  if (!isServiceDesk(user)) throw new HttpError("Only the service desk (stores) can issue spares", 403);
  const d = parseBody(issueSchema, body);
  const cur = await loadServiceCall(callId, tx);
  if (!cur) throw new HttpError("Service call not found", 404);
  const blocker = callActionBlocker("spares", callStateOf(cur));
  if (blocker) throw new HttpError(blocker, 409);
  const waiting = cur.spareParts.filter((p) => !p.issuedAt);
  let parts = waiting;
  // partIds picks the lines; without it every line listed in `lines` is issued. A listed line without a
  // store falls back to its own store, then the body's — it is never skipped silently.
  const lineStore = new Map<number, number>();
  const listed: number[] = [];
  for (const l of d.lines ?? []) {
    if (!l.partId) throw new HttpError("Each issue line needs the spare line id", 422);
    listed.push(l.partId);
    if (l.warehouseId) lineStore.set(l.partId, l.warehouseId);
  }
  const picked = d.partIds?.length ? d.partIds : listed.length ? listed : null;
  if (picked?.length) {
    const ids = new Set(picked);
    for (const id of ids) {
      const p = cur.spareParts.find((x) => x.id === id);
      if (!p) throw new HttpError("Spare line not found", 404);
      if (p.issuedAt) throw new HttpError(`${p.item.code} was already issued`, 409);
    }
    parts = waiting.filter((p) => ids.has(p.id));
  }
  if (!parts.length) throw new HttpError("No spares are waiting to be issued", 409);
  const date = dayOf(d.date, "issue date") ?? businessDay(now);
  const day = isoDay(date);
  if (day < todayISO(cur.openedAt)) throw new HttpError("Spares cannot be issued before the call was logged", 422);
  if (day > todayISO(now)) throw new HttpError("The issue date cannot be in the future", 422);
  const fallbackStore = d.warehouseId ? await requireStore(d.warehouseId, tx) : null;

  let cost = 0;
  const issued: { id: number; itemCode: string; qty: number; warehouse: string; value: number }[] = [];
  for (const p of parts) {
    const storeId = lineStore.get(p.id) ?? p.warehouseId ?? null;
    const store = storeId ? await requireStore(storeId, tx) : fallbackStore;
    if (!store) throw new HttpError(`Pick the store to issue ${p.item.code} from`, 422);
    const qty = Number(p.qty);
    const claim = await tx.serviceSparePart.updateMany({
      where: { id: p.id, callId, issuedAt: null },
      data: { issuedAt: date, warehouseId: store.id, stockRefNo: cur.number },
    });
    if (claim.count !== 1) throw new HttpError(`${p.item.code} was issued by someone else meanwhile — refresh the page`, 409);
    await postMovement({
      itemId: p.itemId, warehouseId: store.id, date, refType: SVC_STOCK_OUT, refId: cur.id, refNo: cur.number, qtyOut: qty,
      notes: `Spare for service call ${cur.number} — ${cur.party.name}`,
    }, tx);
    const value = r2(qty * (await itemValuationRate(p.itemId, tx)));
    if (value > 0) await autoJournalStockValue(date, SVC_NARRATION.issue(cur.number, p.id), -value, ACC.Cogs, tx);
    cost = r2(cost + value);
    issued.push({ id: p.id, itemCode: p.item.code, qty, warehouse: store.code, value });
  }
  await touch(tx, callId);
  await audit(user.email, "ISSUE", "ServiceCall", callId, tx);
  const tracked = parts.some((p) => p.item.lotTracked || p.item.serialTracked);
  return { id: callId, issued, cost, lotsToAllocate: tracked, allocateHref: tracked ? `/lots/allocate?refType=SERVICE&refId=${callId}` : null };
}

const QTY_EPS = 0.0005;

type SpareLotAllocation = { lotId: number; net: number; lastOut: number; serial: boolean };

/**
 * The call's lot allocations ("SERVICE" lot movements) of one item in one store: the net quantity
 * (Σ out − Σ in) and, per lot still holding some, the latest allocation first. `serial` marks lots
 * that moved per serial number.
 */
async function spareLotAllocations(tx: DbClient, callId: number, itemId: number, warehouseId: number) {
  const moves = await tx.lotMovement.findMany({
    where: { refType: "SERVICE", refId: callId, itemId, warehouseId, lotId: { not: null } },
    select: { id: true, lotId: true, serialId: true, qtyIn: true, qtyOut: true },
    orderBy: { id: "asc" },
  });
  const byLot = new Map<number, SpareLotAllocation>();
  let allocated = 0;
  for (const m of moves) {
    if (!m.lotId) continue;
    const a = byLot.get(m.lotId) ?? { lotId: m.lotId, net: 0, lastOut: 0, serial: false };
    const delta = Number(m.qtyOut) - Number(m.qtyIn);
    a.net = r3(a.net + delta);
    if (Number(m.qtyOut) > 0) a.lastOut = m.id;
    if (m.serialId) a.serial = true;
    byLot.set(m.lotId, a);
    allocated += delta;
  }
  const lots = [...byLot.values()].filter((a) => a.net > QTY_EPS).sort((a, b) => b.lastOut - a.lastOut);
  return { allocated: r3(allocated), lots };
}

/** Lot quantities covering `excess`, latest allocation first; null when serials would have to be picked or the lots fall short. */
function lotGiveBackPlan(lots: SpareLotAllocation[], excess: number): { lotId: number; qty: number }[] | null {
  const plan: { lotId: number; qty: number }[] = [];
  let left = r3(excess);
  for (const a of lots) {
    if (left <= QTY_EPS) break;
    if (a.serial) return null;
    const qty = r3(Math.min(a.net, left));
    plan.push({ lotId: a.lotId, qty });
    left = r3(left - qty);
  }
  return left > QTY_EPS ? null : plan;
}

/**
 * Put an issued spare back into its store: stock IN "SVC_RETURN", the exact cost reversal and, when
 * lots allocated to the call for that item and store would exceed what stays issued there, the excess
 * back to those lots (latest allocation first). Serial-tracked spares keep the 409: their serial
 * numbers must be picked on the lot allocation page.
 */
export async function returnSpareTx(tx: DbClient, callId: number, partId: number, body: unknown, user: SessionUser, opts: { now?: Date } = {}) {
  const now = opts.now ?? new Date();
  if (!isServiceDesk(user)) throw new HttpError("Only the service desk (stores) can take spares back", 403);
  const d = parseBody(returnSchema, body);
  const cur = await loadServiceCall(callId, tx);
  if (!cur) throw new HttpError("Service call not found", 404);
  const blocker = callActionBlocker("spares", callStateOf(cur));
  if (blocker) throw new HttpError(blocker, 409);
  const part = cur.spareParts.find((p) => p.id === partId);
  if (!part) throw new HttpError("Spare line not found", 404);
  if (!part.issuedAt || !part.warehouseId) throw new HttpError("This spare has not been issued", 409);
  const warehouseId = part.warehouseId;
  if (part.isChargeable && liveInvoice(cur.invoice)) {
    // Sales returns work from dispatch lines, and these spares never went through a dispatch.
    throw new HttpError(`This spare is billed on ${cur.invoice?.number} — it cannot go back to stores while that invoice stands; settle it with the customer through a credit note`, 409);
  }
  // Lots / serials allocated to the call for this item in this store may not exceed what stays issued
  // there once this line comes back (the allocation page works per item and store).
  const alloc = await spareLotAllocations(tx, callId, part.itemId, warehouseId);
  const remaining = cur.spareParts.filter((p) => p.id !== part.id && p.issuedAt && p.itemId === part.itemId && p.warehouseId === warehouseId);
  const stillIssued = r3(remaining.reduce((s, p) => s + Number(p.qty), 0));
  const excess = r3(alloc.allocated - stillIssued);
  let giveBack: { lotId: number; qty: number }[] = [];
  if (excess > QTY_EPS) {
    const mayChangeLots = can(user.role, "lots", "write");
    const plan = part.item.serialTracked || !mayChangeLots ? null : lotGiveBackPlan(alloc.lots, excess);
    if (!plan) {
      const head = `${fmtQty(alloc.allocated)} of ${part.item.code} is allocated to lots / serials on ${cur.number}`;
      const first = `return ${fmtQty(excess)} to the lot on the lot allocation page first`;
      throw new HttpError(
        !mayChangeLots ? `${head} — your role cannot change lot allocations: ask stores to ${first}`
          : part.item.serialTracked || alloc.lots.some((a) => a.serial) ? `${head} — the serial numbers coming back must be picked: ${first}`
            : `${head} — ${first}`,
        409,
      );
    }
    giveBack = plan;
  }
  const date = dayOf(d.date, "return date") ?? businessDay(now);
  if (date.getTime() < part.issuedAt.getTime()) throw new HttpError("The return cannot be before the issue date", 422);
  if (isoDay(date) > todayISO(now)) throw new HttpError("The return date cannot be in the future", 422);
  const claim = await tx.serviceSparePart.updateMany({
    where: { id: partId, callId, issuedAt: part.issuedAt },
    data: { issuedAt: null, stockRefNo: null },
  });
  if (claim.count !== 1) throw new HttpError("The spare line changed meanwhile — refresh and try again", 409);
  await postMovement({
    itemId: part.itemId, warehouseId, date, refType: SVC_STOCK_IN, refId: cur.id, refNo: cur.number, qtyIn: Number(part.qty),
    notes: `Returned unused from service call ${cur.number}${d.reason ? ` — ${d.reason}` : ""}`,
  }, tx);
  // The excess goes back to its lots after the stock is back (same transaction), dated with the return
  // but never before the allocation line it leaves: the latest issue of what stays issued here.
  const lotDay = remaining.reduce((m, p) => {
    const issued = p.issuedAt ? dayStart(p.issuedAt) : m;
    return issued.getTime() > m.getTime() ? issued : m;
  }, dayStart(date));
  const lotsReturned: { lotId: number; lotNo: string; qty: number }[] = [];
  for (const g of giveBack) {
    const back = await deallocateLotsTx(tx, {
      refType: "SERVICE", refId: callId, lotId: g.lotId, qty: g.qty, warehouseId,
      reason: `Spare returned${d.reason ? ` — ${d.reason}` : ""}`, date: isoDay(lotDay),
    }, user);
    lotsReturned.push({ lotId: g.lotId, lotNo: "", qty: back.returned });
  }
  if (lotsReturned.length) {
    const nos = new Map((await tx.inventoryLot.findMany({ where: { id: { in: lotsReturned.map((l) => l.lotId) } }, select: { id: true, lotNo: true } })).map((l) => [l.id, l.lotNo]));
    for (const l of lotsReturned) l.lotNo = nos.get(l.lotId) ?? `#${l.lotId}`;
  }
  // Reverse exactly what the latest issue of this line posted. When the latest cost journal of the line
  // is already a return, that issue posted nothing (no valuation then) and nothing is reversed.
  const issuedJe = await tx.journalEntry.findFirst({
    where: { narration: SVC_NARRATION.issue(cur.number, part.id) }, orderBy: { id: "desc" }, select: { id: true, totalDebit: true },
  });
  const returnedJe = await tx.journalEntry.findFirst({
    where: { narration: SVC_NARRATION.ret(cur.number, part.id) }, orderBy: { id: "desc" }, select: { id: true },
  });
  const value = issuedJe && (!returnedJe || returnedJe.id < issuedJe.id) ? r2(Number(issuedJe.totalDebit ?? 0)) : 0;
  if (value > 0) await autoJournalStockValue(date, SVC_NARRATION.ret(cur.number, part.id), value, ACC.Cogs, tx);
  await touch(tx, callId);
  await audit(user.email, "RETURN", "ServiceCall", callId, tx, {
    userId: user.id,
    details: {
      partId, item: part.item.code, qty: Number(part.qty), warehouseId, date: isoDay(date), value, reason: d.reason || null,
      lotsReturned: lotsReturned.map((l) => ({ lot: l.lotNo, qty: l.qty })),
    },
  });
  return { id: partId, returned: Number(part.qty), value, lotsReturned };
}

/* ───────── billing ───────── */

/** What a bill would contain now (dialog preview and GET /service-calls/:id/billing). */
export function billingPreview(call: ServiceCallFull, overrideCharge?: number | null) {
  const charge = call.isChargeable ? (overrideCharge ?? Number(call.serviceCharge)) : 0;
  const parts = sparesForBilling(call.spareParts);
  const summary = billingSummary({ isChargeable: call.isChargeable, serviceCharge: charge }, parts);
  const hours = r2(call.visits.reduce((s, v) => s + Number(v.hours ?? 0), 0));
  return {
    ...summary,
    hours,
    visits: call.visits.length,
    labourDescription: serviceChargeDescription(call.number, call.visits.length, hours),
    spareLines: call.spareParts.filter((p) => p.isChargeable).map((p) => ({
      id: p.id, itemCode: p.item.code, itemName: p.item.name, qty: Number(p.qty), rate: Number(p.rate), gstRate: Number(p.item.gstRate),
      amount: r2(Number(p.qty) * Number(p.rate)), issued: Boolean(p.issuedAt),
    })),
  };
}

/**
 * Raise the DRAFT sales invoice for the chargeable service (labour line on a SERVICE item plus the
 * issued chargeable spares). Claimed through updatedAt so it is raised once; the draft is removed
 * again when it cannot be linked.
 */
export async function billServiceCall(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!canBillService(user.role)) return bad(`Your role (${user.role}) cannot raise invoices for service calls`, 403);
  const opts = parseBody(billSchema, body);
  const call = await loadServiceCall(id);
  if (!call) return bad("Service call not found", 404);
  const override = money(opts.serviceCharge, "Service charge");
  if (override !== undefined && override !== null && override > 0 && !call.isChargeable) {
    return bad("This call is not chargeable — mark it chargeable (Edit) before billing a service charge", 422);
  }
  const preview = billingPreview(call, override);
  const state = { ...callStateOf(call), billable: preview.total };
  const blocker = callActionBlocker("bill", state);
  if (blocker) return bad(blocker, 409);
  if (preview.total <= 0.005) return bad("Enter the service charge to bill", 422);
  if (preview.unissued) return bad(`Issue the chargeable spares from stores before billing (${preview.unissued} waiting)`, 409);
  if (preview.unpriced) return bad(`Set a rate for every chargeable spare before billing (${preview.unpriced} without a rate)`, 422);
  if (call.party.type === "SUPPLIER" || !call.party.isActive) return bad(`${call.party.name} cannot be invoiced (inactive or supplier only)`, 422);
  const serviceItem = preview.labour > 0 ? await requireServiceItem(opts.serviceItemId, "SRV-FIELD-SERVICE", prisma) : null;
  const date = dayOf(opts.date, "invoice date") ?? businessDay();
  if (isoDay(date) < todayISO(call.openedAt)) return bad("The invoice date cannot be before the call was logged", 422);
  if (isoDay(date) > todayISO()) return bad("The invoice date cannot be in the future", 422);
  const dueDate = dayOf(opts.dueDate, "due date");
  if (dueDate && dueDate < date) return bad("The due date cannot be before the invoice date", 422);
  const product = call.item ? `${call.item.code}${call.serialNo ? ` S/N ${call.serialNo}` : ""}` : call.serialNo ? `S/N ${call.serialNo}` : null;
  const plan = serviceInvoiceBody({
    partyId: call.partyId,
    callNumber: call.number,
    date: isoDay(date),
    dueDate: dueDate ? isoDay(dueDate) : null,
    labour: serviceItem ? { itemId: serviceItem.id, rate: preview.labour, gstRate: Number(serviceItem.gstRate), description: preview.labourDescription } : null,
    spares: call.spareParts.filter((p) => p.isChargeable).map((p) => ({
      itemId: p.itemId, description: `${p.item.name} — spare for ${call.number}`, qty: Number(p.qty), rate: Number(p.rate), gstRate: Number(p.item.gstRate),
    })),
    context: [product, call.resolution ? `Work done: ${call.resolution.slice(0, 200)}` : null].filter(Boolean).join(" · ") || null,
  });

  const claimAt = new Date();
  const claim = await prisma.serviceCall.updateMany({
    where: { id, updatedAt: call.updatedAt, invoiceId: call.invoiceId, status: call.status },
    data: { updatedAt: claimAt },
  });
  if (claim.count !== 1) return bad("This call is being billed or was changed by someone else — refresh the page", 409);

  const res = await createDoc("invoices", plan.body, user);
  const data = (await res.json().catch(() => ({}))) as { id?: unknown; error?: string };
  const invoiceId = Number(data.id);
  if (!res.ok || !Number.isSafeInteger(invoiceId) || invoiceId <= 0) {
    return bad(data.error ?? "The invoice could not be created", res.ok ? 500 : res.status);
  }
  try {
    const result = await prisma.$transaction(async (tx) => {
      const inv = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { id: true, number: true, total: true, subtotal: true } });
      const linked = await tx.serviceCall.updateMany({
        where: { id, updatedAt: claimAt, invoiceId: call.invoiceId },
        data: { invoiceId: inv.id, ...(call.isChargeable && override !== undefined && override !== null ? { serviceCharge: override } : {}) },
      });
      if (linked.count !== 1) throw new HttpError("The call changed while billing — nothing was billed; refresh and try again", 409);
      await audit(user.email, "BILL", "ServiceCall", id, tx);
      return { id, invoiceId: inv.id, invoiceNumber: inv.number, subtotal: Number(inv.subtotal), total: Number(inv.total) };
    }, TX);
    return ok(result);
  } catch (err) {
    // The draft posted nothing (no journal, no stock) and nothing points at it yet.
    await prisma.salesInvoice.deleteMany({ where: { id: invoiceId, status: "DRAFT" } }).catch(() => undefined);
    await audit(user.email, "DELETE", "SalesInvoice", invoiceId).catch(() => undefined);
    throw err;
  }
}

/**
 * Quantity per item of service-call spares billed into `invoiceId` (already issued from stores on the
 * call). For the dispatch checks in documents.ts / actions.ts: these goods must not be shipped again.
 */
export async function serviceSpareQtyByInvoice(invoiceId: number, db: DbClient = prisma): Promise<Map<number, number>> {
  const parts = await db.serviceSparePart.findMany({
    where: { isChargeable: true, issuedAt: { not: null }, serviceCall: { invoiceId } },
    select: { itemId: true, qty: true },
  });
  const out = new Map<number, number>();
  for (const p of parts) out.set(p.itemId, r3((out.get(p.itemId) ?? 0) + Number(p.qty)));
  return out;
}

/* ───────── contracts ───────── */

export const contractInclude = {
  party: { select: { id: true, code: true, name: true, city: true, gstin: true } },
  item: { select: { id: true, code: true, name: true } },
  serial: { select: { id: true, serialNo: true, status: true, warrantyUntil: true } },
  invoice: { select: { id: true, number: true, status: true, total: true, date: true } },
  calls: {
    orderBy: { openedAt: "desc" },
    select: { id: true, number: true, status: true, callType: true, openedAt: true, issue: true, _count: { select: { visits: true } } },
  },
} satisfies Prisma.ServiceContractInclude;
export type ServiceContractFull = Prisma.ServiceContractGetPayload<{ include: typeof contractInclude }>;

export async function loadContract(id: number, db: DbClient = prisma): Promise<ServiceContractFull | null> {
  return db.serviceContract.findUnique({ where: { id }, include: contractInclude });
}

function scopeLabel(c: { itemId: number | null; serialId: number | null; serialNo: string | null; item?: { code: string; name: string } | null }) {
  const scope = contractScope(c);
  if (scope === "SERIAL") return `${c.item ? `${c.item.code} ` : ""}S/N ${c.serialNo ?? ""}`.trim();
  if (scope === "ITEM") return c.item ? `${c.item.code} · ${c.item.name}` : "One product";
  return "All equipment at the customer";
}

const scopeKey = (c: { partyId: number; contractType: string; itemId: number | null; serialId: number | null; serialNo: string | null }) => {
  const scope = contractScope(c);
  return `${c.partyId}|${c.contractType}|${scope === "SERIAL" ? `S:${c.serialId ?? ""}:${normSerial(c.serialNo)}` : scope === "ITEM" ? `I:${c.itemId}` : "P"}`;
};

async function assertNoOverlap(
  db: DbClient,
  c: { id?: number; partyId: number; contractType: string; itemId: number | null; serialId: number | null; serialNo: string | null; start: Date; end: Date },
) {
  const others = await db.serviceContract.findMany({
    where: {
      partyId: c.partyId, contractType: c.contractType as (typeof CONTRACT_TYPE_KEYS)[number], status: "ACTIVE",
      startDate: { lte: c.end }, endDate: { gte: c.start }, ...(c.id ? { id: { not: c.id } } : {}),
    },
    select: { id: true, number: true, partyId: true, contractType: true, itemId: true, serialId: true, serialNo: true, startDate: true, endDate: true },
  });
  const key = scopeKey(c);
  const clash = others.find((o) => scopeKey(o) === key);
  if (clash) {
    throw new HttpError(
      `${clash.number} already covers the same equipment from ${fmtDate(clash.startDate)} to ${fmtDate(clash.endDate)} — renew or edit it instead`,
      409,
    );
  }
}

type ParsedContract = z.infer<typeof contractSchema>;

async function contractFields(d: ParsedContract, db: DbClient, base?: ServiceContractFull) {
  const partyId = d.partyId !== undefined ? d.partyId : base?.partyId ?? null;
  if (!partyId) throw new HttpError("Select the customer", 422);
  const party = await requireCustomer(partyId, db);
  const itemIn = d.itemId !== undefined ? d.itemId : base?.itemId ?? null;
  if (itemIn) await requireProduct(itemIn, db);
  const serialIdIn = d.serialId !== undefined ? d.serialId : d.serialNo !== undefined ? null : base?.serialId ?? null;
  const serialNoIn = d.serialNo !== undefined ? d.serialNo : base?.serialNo ?? null;
  const { serial, serialNo, itemId } = await resolveSerial({ serialId: serialIdIn, serialNo: serialNoIn, itemId: itemIn }, db);
  const start = (d.startDate !== undefined ? dayOf(d.startDate, "start date") : base?.startDate) ?? null;
  if (!start) throw new HttpError("Enter the start date", 422);
  const end = (d.endDate !== undefined ? dayOf(d.endDate, "end date") : base?.endDate) ?? dayDate(defaultContractEnd(isoDay(start)));
  if (end.getTime() < start.getTime()) throw new HttpError("The end date cannot be before the start date", 422);
  if (daysBetween(isoDay(start), isoDay(end)) > MAX_CONTRACT_DAYS) throw new HttpError("A contract can run for at most 10 years", 422);
  let visitsIncluded = base?.visitsIncluded ?? null;
  if (d.visitsIncluded !== undefined) {
    if (d.visitsIncluded === null) visitsIncluded = null;
    else if (!Number.isInteger(d.visitsIncluded) || d.visitsIncluded < 0 || d.visitsIncluded > 365) throw new HttpError("Visits included must be a whole number from 0 to 365", 422);
    else visitsIncluded = d.visitsIncluded;
  }
  const value = d.value !== undefined ? money(d.value, "Contract value") ?? null : base?.value !== undefined && base?.value !== null ? Number(base.value) : null;
  return {
    party,
    data: {
      partyId: party.id,
      contractType: (d.contractType ?? base?.contractType ?? "AMC") as (typeof CONTRACT_TYPE_KEYS)[number],
      itemId,
      serialId: serial?.id ?? null,
      serialNo,
      siteAddress: d.siteAddress !== undefined ? d.siteAddress || null : base ? base.siteAddress : partySite(party),
      startDate: start,
      endDate: end,
      visitsIncluded,
      value,
      notes: d.notes !== undefined ? d.notes || null : base?.notes ?? null,
    },
  };
}

export async function createContractTx(tx: DbClient, body: unknown, user: SessionUser, opts: { number?: string } = {}) {
  if (!isServiceDesk(user)) throw new HttpError(`Your role (${user.role}) cannot create service contracts`, 403);
  const d = parseBody(contractSchema, body);
  const { data } = await contractFields(d, tx);
  await assertNoOverlap(tx, { ...data, start: data.startDate, end: data.endDate });
  const number = opts.number ?? (await nextNumber("AMC", tx));
  const created = await tx.serviceContract.create({ data: { ...data, number, status: "ACTIVE", createdById: user.id } });
  await audit(user.email, "CREATE", "ServiceContract", created.id, tx);
  return created;
}

export async function createContract(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const created = await prisma.$transaction((tx) => createContractTx(tx, body, user), TX);
  return ok({ id: created.id, number: created.number }, 201);
}

/**
 * The calls logged under a contract took their cover (free labour / spares, warranty) from it: an edit may
 * not change its type, nor move its dates or equipment so that one of those calls falls outside it.
 */
async function assertStillCoversCalls(
  db: DbClient,
  cur: ServiceContractFull,
  next: { partyId: number; contractType: string; itemId: number | null; serialId: number | null; serialNo: string | null; startDate: Date; endDate: Date },
) {
  const linked = await db.serviceCall.findMany({
    where: { contractId: cur.id, status: { not: "CANCELLED" } },
    orderBy: { openedAt: "asc" },
    select: { number: true, openedAt: true, partyId: true, itemId: true, serialId: true, serialNo: true },
  });
  if (!linked.length) return;
  if (next.contractType !== cur.contractType) {
    throw new HttpError(`Service calls were logged under ${cur.number} — the contract type cannot be changed`, 409);
  }
  const like: ContractLike = {
    id: cur.id, number: cur.number, contractType: next.contractType, status: "ACTIVE", partyId: next.partyId, itemId: next.itemId,
    serialId: next.serialId, serialNo: next.serialNo, start: isoDay(next.startDate), end: isoDay(next.endDate),
  };
  const lost = linked.filter((c) => !contractCovers(like, {
    partyId: c.partyId, itemId: c.itemId, serialId: c.serialId, serialNo: c.serialNo, day: todayISO(c.openedAt), serialWarrantyUntil: null,
  }));
  if (lost.length) {
    const names = lost.slice(0, 3).map((c) => `${c.number} (${fmtDate(c.openedAt)})`).join(", ");
    throw new HttpError(
      `${names}${lost.length > 3 ? ` and ${lost.length - 3} more` : ""} ${lost.length === 1 ? "was" : "were"} logged under ${cur.number} — the new dates or equipment would no longer cover ${lost.length === 1 ? "it" : "them"}`,
      409,
    );
  }
}

export async function updateContract(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!isServiceDesk(user)) return bad(`Your role (${user.role}) cannot edit service contracts`, 403);
  const d = parseBody(contractSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    const cur = await loadContract(id, tx);
    if (!cur) throw new HttpError("Contract not found", 404);
    if (cur.status === "CANCELLED") throw new HttpError("A cancelled contract cannot be changed", 409);
    const { data } = await contractFields(d, tx, cur);
    if (data.partyId !== cur.partyId && cur.calls.length) throw new HttpError("Service calls were logged under this contract — the customer cannot be changed", 409);
    await assertStillCoversCalls(tx, cur, data);
    if (liveInvoice(cur.invoice) && (data.value ?? 0) !== Number(cur.value ?? 0)) {
      throw new HttpError(`The contract is billed on ${cur.invoice?.number} — cancel that invoice before changing the value`, 409);
    }
    await assertNoOverlap(tx, { id, ...data, start: data.startDate, end: data.endDate });
    const status = cur.status === "EXPIRED" && isoDay(data.endDate) >= todayISO() ? "ACTIVE" : cur.status;
    const claim = await tx.serviceContract.updateMany({ where: { id, updatedAt: cur.updatedAt }, data: { ...data, status } });
    if (claim.count !== 1) throw new HttpError("The contract changed meanwhile — refresh and try again", 409);
    await audit(user.email, "UPDATE", "ServiceContract", id, tx);
    return { id, number: cur.number };
  }, TX);
  return ok(result);
}

export async function deleteContract(id: number, user: SessionUser): Promise<Response> {
  if (!isServiceDesk(user)) return bad(`Your role (${user.role}) cannot delete service contracts`, 403);
  const result = await prisma.$transaction(async (tx) => {
    const cur = await loadContract(id, tx);
    if (!cur) throw new HttpError("Contract not found", 404);
    if (cur.calls.length) throw new HttpError(`${cur.calls.length} service call(s) were logged under ${cur.number} — cancel it instead`, 409);
    if (cur.invoiceId) throw new HttpError(`${cur.number} was invoiced — cancel it instead`, 409);
    await tx.serviceContract.delete({ where: { id } });
    await audit(user.email, "DELETE", "ServiceContract", id, tx);
    return { id, deleted: true };
  }, TX);
  return ok(result);
}

export async function renewContractTx(tx: DbClient, id: number, body: unknown, user: SessionUser, opts: { number?: string; now?: Date } = {}) {
  if (!isServiceDesk(user)) throw new HttpError(`Your role (${user.role}) cannot renew service contracts`, 403);
  const now = opts.now ?? new Date();
  const d = parseBody(renewSchema, body);
  const cur = await loadContract(id, tx);
  if (!cur) throw new HttpError("Contract not found", 404);
  if (cur.status === "CANCELLED") throw new HttpError("A cancelled contract cannot be renewed — create a new contract", 409);
  const later = await tx.serviceContract.findMany({
    where: { partyId: cur.partyId, contractType: cur.contractType, status: { not: "CANCELLED" }, startDate: { gt: cur.startDate }, id: { not: cur.id } },
    select: { id: true, number: true, partyId: true, contractType: true, itemId: true, serialId: true, serialNo: true },
  });
  const renewed = later.find((o) => scopeKey(o) === scopeKey(cur));
  if (renewed) throw new HttpError(`${cur.number} was already renewed as ${renewed.number}`, 409);
  const dates = renewalDates(isoDay(cur.startDate), isoDay(cur.endDate));
  const start = dayOf(d.startDate, "start date") ?? dayDate(dates.start);
  const end = dayOf(d.endDate, "end date") ?? (d.startDate ? dayDate(defaultContractEnd(isoDay(start))) : dayDate(dates.end));
  if (start.getTime() <= cur.startDate.getTime()) throw new HttpError("The renewal must start after the current contract starts", 422);
  const created = await createContractTx(tx, {
    partyId: cur.partyId, contractType: cur.contractType, itemId: cur.itemId, serialId: cur.serialId, serialNo: cur.serialNo,
    siteAddress: cur.siteAddress, startDate: isoDay(start), endDate: isoDay(end),
    visitsIncluded: d.visitsIncluded !== undefined ? d.visitsIncluded : cur.visitsIncluded,
    value: d.value !== undefined ? d.value : cur.value === null ? null : Number(cur.value),
    notes: [`Renewal of ${cur.number}`, d.notes].filter(Boolean).join(" — "),
  }, user, { number: opts.number });
  if (cur.status === "ACTIVE" && isoDay(cur.endDate) < todayISO(now)) {
    await tx.serviceContract.update({ where: { id: cur.id }, data: { status: "EXPIRED" } });
  }
  await audit(user.email, "RENEW", "ServiceContract", cur.id, tx);
  return created;
}

export async function contractAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  switch (action) {
    case "renew": {
      const created = await prisma.$transaction((tx) => renewContractTx(tx, id, body, user), TX);
      return ok({ id: created.id, number: created.number, renewedFrom: id }, 201);
    }
    case "cancel": {
      if (!isServiceDesk(user)) return bad(`Your role (${user.role}) cannot cancel service contracts`, 403);
      const d = parseBody(reasonSchema, body);
      const reason = needReason(d.reason, "for cancelling");
      const result = await prisma.$transaction(async (tx) => {
        const cur = await tx.serviceContract.findUnique({ where: { id }, select: { id: true, number: true, status: true, notes: true, updatedAt: true } });
        if (!cur) throw new HttpError("Contract not found", 404);
        if (cur.status === "CANCELLED") throw new HttpError("The contract is already cancelled", 409);
        const notes = [cur.notes, `Cancelled on ${fmtDate(new Date())} by ${user.name}: ${reason}`].filter(Boolean).join("\n");
        const claim = await tx.serviceContract.updateMany({ where: { id, updatedAt: cur.updatedAt, status: cur.status }, data: { status: "CANCELLED", notes } });
        if (claim.count !== 1) throw new HttpError("The contract changed meanwhile — refresh and try again", 409);
        await audit(user.email, "CANCEL", "ServiceContract", id, tx);
        return { id, number: cur.number, status: "CANCELLED" };
      }, TX);
      return ok(result);
    }
    case "bill":
      return billContract(id, body, user);
    default:
      return bad(`Unknown contract action: ${action}`, 404);
  }
}

/** Invoice the contract value (DRAFT, one line on the AMC service item). */
export async function billContract(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!canBillService(user.role)) return bad(`Your role (${user.role}) cannot raise invoices for contracts`, 403);
  const opts = parseBody(contractBillSchema, body);
  const c = await loadContract(id);
  if (!c) return bad("Contract not found", 404);
  if (c.status === "CANCELLED") return bad("A cancelled contract cannot be billed", 409);
  if (liveInvoice(c.invoice)) return bad(`${c.number} is already billed on ${c.invoice?.number}`, 409);
  const value = Number(c.value ?? 0);
  if (!(value > 0)) return bad("Enter the contract value before billing it", 422);
  const item = await requireServiceItem(opts.serviceItemId, "SRV-AMC", prisma);
  const date = dayOf(opts.date, "invoice date") ?? businessDay();
  if (isoDay(date) > todayISO()) return bad("The invoice date cannot be in the future", 422);
  const dueDate = dayOf(opts.dueDate, "due date");
  if (dueDate && dueDate < date) return bad("The due date cannot be before the invoice date", 422);
  const description = `${contractTypeLabel(c.contractType)} ${c.number} — ${scopeLabel(c)} — ${fmtDate(c.startDate)} to ${fmtDate(c.endDate)}`;
  const invoiceBody = {
    partyId: c.partyId,
    date: isoDay(date),
    ...(dueDate ? { dueDate: isoDay(dueDate) } : {}),
    notes: `Against service contract ${c.number}${c.visitsIncluded ? ` · ${c.visitsIncluded} visits included` : ""}`,
    lines: [{ itemId: item.id, description, qty: 1, rate: r2(value), gstRate: Number(item.gstRate) }],
  };
  const claimAt = new Date();
  const claim = await prisma.serviceContract.updateMany({ where: { id, updatedAt: c.updatedAt, invoiceId: c.invoiceId }, data: { updatedAt: claimAt } });
  if (claim.count !== 1) return bad("This contract is being billed or was changed by someone else — refresh the page", 409);
  const res = await createDoc("invoices", invoiceBody, user);
  const data = (await res.json().catch(() => ({}))) as { id?: unknown; error?: string };
  const invoiceId = Number(data.id);
  if (!res.ok || !Number.isSafeInteger(invoiceId) || invoiceId <= 0) return bad(data.error ?? "The invoice could not be created", res.ok ? 500 : res.status);
  try {
    const result = await prisma.$transaction(async (tx) => {
      const inv = await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { id: true, number: true, total: true } });
      const linked = await tx.serviceContract.updateMany({ where: { id, updatedAt: claimAt, invoiceId: c.invoiceId }, data: { invoiceId: inv.id } });
      if (linked.count !== 1) throw new HttpError("The contract changed while billing — nothing was billed; refresh and try again", 409);
      await audit(user.email, "BILL", "ServiceContract", id, tx);
      return { id, invoiceId: inv.id, invoiceNumber: inv.number, total: Number(inv.total) };
    }, TX);
    return ok(result);
  } catch (err) {
    await prisma.salesInvoice.deleteMany({ where: { id: invoiceId, status: "DRAFT" } }).catch(() => undefined);
    await audit(user.email, "DELETE", "SalesInvoice", invoiceId).catch(() => undefined);
    throw err;
  }
}

/* ───────── contract read models ───────── */

const CONTRACT_LIST_SELECT = {
  id: true, number: true, contractType: true, status: true, startDate: true, endDate: true, visitsIncluded: true, value: true,
  serialNo: true, serialId: true, itemId: true, partyId: true, siteAddress: true, invoiceId: true, notes: true,
  party: { select: { id: true, code: true, name: true, city: true } },
  item: { select: { code: true, name: true } },
  invoice: { select: { id: true, number: true, status: true } },
  calls: { where: { status: { not: "CANCELLED" } }, select: { id: true, status: true, _count: { select: { visits: true } } } },
} satisfies Prisma.ServiceContractSelect;
type ContractListRow = Prisma.ServiceContractGetPayload<{ select: typeof CONTRACT_LIST_SELECT }>;

function contractRowOf(c: ContractListRow, today: string, renewedBy: Map<number, string>) {
  const start = isoDay(c.startDate);
  const end = isoDay(c.endDate);
  const display = contractDisplayStatus({ status: c.status, start, end }, today);
  const visitsUsed = c.calls.reduce((s, x) => s + x._count.visits, 0);
  return {
    id: c.id,
    number: c.number,
    party: c.party.name,
    partyId: String(c.partyId),
    city: c.party.city ?? "",
    contractType: c.contractType,
    typeLabel: contractTypeLabel(c.contractType),
    scope: scopeLabel(c),
    start,
    end,
    status: c.status,
    display,
    daysLeft: daysBetween(today, end),
    visitsIncluded: c.visitsIncluded,
    visitsUsed,
    visits: c.visitsIncluded !== null ? `${visitsUsed} / ${c.visitsIncluded}` : `${visitsUsed}`,
    calls: c.calls.length,
    openCalls: c.calls.filter((x) => isActiveStatus(x.status)).length,
    value: c.value === null ? null : Number(c.value),
    billed: liveInvoice(c.invoice),
    invoiceNumber: c.invoice && c.invoice.status !== "CANCELLED" ? c.invoice.number : "",
    renewedBy: renewedBy.get(c.id) ?? null,
  };
}
export type ContractRow = ReturnType<typeof contractRowOf>;

export async function contractRows(f: { partyId?: number | null; q?: string | null } = {}, today: string = todayISO(), db: DbClient = prisma): Promise<ContractRow[]> {
  const q = (f.q ?? "").trim();
  // The cap keeps the latest-ending contracts (the live and upcoming ones); shown soonest-ending first.
  const rows = (await db.serviceContract.findMany({
    where: {
      ...(f.partyId ? { partyId: f.partyId } : {}),
      ...(q ? { OR: [{ number: { contains: q } }, { serialNo: { contains: q } }, { party: { name: { contains: q } } }, { item: { code: { contains: q } } }] } : {}),
    },
    orderBy: [{ endDate: "desc" }, { id: "desc" }],
    take: 1000,
    select: CONTRACT_LIST_SELECT,
  })).reverse();
  // A later non-cancelled contract on the same scope is this one's renewal.
  const renewedBy = new Map<number, string>();
  const byScope = new Map<string, ContractListRow[]>();
  for (const r of rows) {
    if (r.status === "CANCELLED") continue;
    const k = scopeKey(r);
    byScope.set(k, [...(byScope.get(k) ?? []), r]);
  }
  for (const group of byScope.values()) {
    const sorted = [...group].sort((a, b) => a.startDate.getTime() - b.startDate.getTime());
    for (let i = 0; i < sorted.length - 1; i++) renewedBy.set(sorted[i].id, sorted[i + 1].number);
  }
  return rows.map((r) => contractRowOf(r, today, renewedBy));
}

export function contractKpis(rows: ContractRow[]) {
  const live = rows.filter((r) => r.display === "ACTIVE" || r.display === "EXPIRING");
  const expiring = rows.filter((r) => r.display === "EXPIRING" && !r.renewedBy);
  const lapsed = rows.filter((r) => r.display === "EXPIRED" && r.status !== "CANCELLED" && !r.renewedBy && r.daysLeft >= -CONTRACT_EXPIRY_ALERT_DAYS);
  return {
    active: live.length,
    expiring: expiring.length,
    lapsed: lapsed.length,
    activeValue: r2(live.reduce((s, r) => s + (r.value ?? 0), 0)),
    unbilled: rows.filter((r) => r.status !== "CANCELLED" && !r.billed && (r.value ?? 0) > 0 && r.display !== "EXPIRED").length,
  };
}

export async function listContracts(sp: URLSearchParams): Promise<Response> {
  const rows = await contractRows({ partyId: posInt(sp.get("partyId")), q: sp.get("q") });
  const status = (sp.get("status") ?? "").toUpperCase();
  const filtered = status ? rows.filter((r) => r.display === status || r.status === status) : rows;
  return ok({ rows: filtered, kpis: contractKpis(rows) });
}

export function contractView(c: ServiceContractFull, user: SessionUser, today: string = todayISO()) {
  const start = isoDay(c.startDate);
  const end = isoDay(c.endDate);
  const display = contractDisplayStatus({ status: c.status, start, end }, today);
  const visitsUsed = c.calls.filter((x) => x.status !== "CANCELLED").reduce((s, x) => s + x._count.visits, 0);
  const canWrite = isServiceDesk(user);
  const billed = liveInvoice(c.invoice);
  return {
    id: c.id,
    number: c.number,
    contractType: c.contractType,
    typeLabel: contractTypeLabel(c.contractType),
    party: c.party,
    item: c.item,
    serialNo: c.serialNo,
    serial: c.serial ? { id: c.serial.id, serialNo: c.serial.serialNo, status: c.serial.status, warrantyUntil: c.serial.warrantyUntil?.toISOString() ?? null } : null,
    scope: scopeLabel(c),
    siteAddress: c.siteAddress,
    start,
    end,
    status: c.status,
    display,
    daysLeft: daysBetween(today, end),
    visitsIncluded: c.visitsIncluded,
    visitsUsed,
    value: c.value === null ? null : Number(c.value),
    invoice: c.invoice ? { id: c.invoice.id, number: c.invoice.number, status: c.invoice.status, total: Number(c.invoice.total) } : null,
    billed,
    notes: c.notes,
    calls: c.calls.map((x) => ({
      id: x.id, number: x.number, status: x.status, callType: x.callType, openedAt: x.openedAt.toISOString(), issue: x.issue.slice(0, 140), visits: x._count.visits,
    })),
    renewal: renewalDates(start, end),
    actions: {
      edit: canWrite && c.status !== "CANCELLED",
      renew: canWrite && c.status !== "CANCELLED",
      cancel: canWrite && c.status !== "CANCELLED",
      delete: canWrite && !c.calls.length && !c.invoiceId,
      bill: canBillService(user.role) && c.status !== "CANCELLED" && !billed && Number(c.value ?? 0) > 0,
      newCall: canWrite && (display === "ACTIVE" || display === "EXPIRING"),
    },
  };
}
export type ContractView = ReturnType<typeof contractView>;

export async function getContractResponse(id: number, user: SessionUser): Promise<Response> {
  const c = await loadContract(id);
  if (!c) return bad("Contract not found", 404);
  return ok(contractView(c, user));
}

/** Stock on hand per store for the spares on a call (issue dialog). */
export async function spareStock(itemIds: number[], db: DbClient = prisma) {
  const ids = [...new Set(itemIds)].filter((x) => x > 0);
  if (!ids.length) return [];
  const rows = await db.stockLedger.groupBy({
    by: ["itemId", "warehouseId"],
    where: { itemId: { in: ids } },
    _sum: { qtyIn: true, qtyOut: true },
  });
  return rows
    .map((r) => ({ itemId: r.itemId, warehouseId: r.warehouseId, qty: r3(Number(r._sum.qtyIn ?? 0) - Number(r._sum.qtyOut ?? 0)) }))
    .filter((r) => r.qty > 0);
}

export async function spareStockResponse(callId: number): Promise<Response> {
  const call = await prisma.serviceCall.findUnique({ where: { id: callId }, select: { spareParts: { select: { itemId: true } } } });
  if (!call) return bad("Service call not found", 404);
  return ok({ stock: await spareStock(call.spareParts.map((p) => p.itemId)) });
}

export function fmtSpareQty(qty: number, uom: string) {
  return `${fmtQty(qty)}${uom ? ` ${uom}` : ""}`;
}

export const fmtInr = (n: number) => fmtMoney(n);
