import type { Company, Item, Party, Prisma, Uom } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, HttpError, ok, posInt } from "@/lib/api";
import { can } from "@/lib/permissions";
import { nextNumber } from "@/lib/numbering";
import { parseBody } from "@/lib/validation";
import { invoiceChargeSplit, invoiceLineSplit } from "@/lib/gst-tally";
import { fmtDate, fmtDateTime, fmtMoney, todayISO } from "@/lib/format";
import {
  CANCEL_WINDOW_HOURS, CLOCK_SKEW_MS, DLC_PURPOSE_SUB_TYPE, EWB_CANCEL_REASONS, EWB_CONSIGNMENT_STATUSES, EWB_DISPLAY, EWB_DOC_TYPES,
  EWB_EXTENSION_REASONS, EWB_NO_REGEX, EWB_REF_TYPES, EWB_SUB_SUPPLY_TYPES, EWB_SUPPLY_TYPES, EWB_TRANSACTION_TYPES,
  EWB_TRANS_MODES, EWB_VEHICLE_REASONS, EWB_VEHICLE_TYPES, MAX_DISTANCE_KM, MAX_ITEMS, NO_LOCKS, PIN_REGEX,
  PORTAL_SCHEMA_NOTE, TRANS_DOC_NO_REGEX, UNTRACKED_TRANSIT_HOURS,
  addDays, asEwbDoc, buildNicJson, cancelBlocker, cancelDeadline, emptyFormItem, ewbDisplayStatus, ewbRequirement, ewbThresholds,
  extendedValidUntil, extensionBlocker, istDay, istDayStart, jsonFileName, keysOf, mainHsnOf, maxValidUntil,
  normalizeEwbNo, normalizeVehicleNo, optLabel, parseDay, parseIstDateTime, r2, r3, toUqc, totalsFromItems,
  validUntilFrom, validateEwb, vehicleNoError,
  type EwbCheck, type EwbDisplayStatus, type EwbFormData, type EwbFormItem, type EwbLocks, type EwbRefTypeKey,
  type EwbThresholds,
} from "@/lib/ewayBill";

/* E-way bills (CGST Rule 138), module "eway-bills". Prepared here from an invoice, a dispatch, a
 * delivery challan or another movement; generated on the NIC portal (JSON upload); the portal's
 * number and time are then recorded here (DRAFT → GENERATED → CANCELLED, EXPIRED is derived). */

const ENTITY = "EwayBill";
const ACTIVE_STATUSES = ["DRAFT", "GENERATED"] as const;

export const thresholdsFromEnv = (): EwbThresholds => ewbThresholds(process.env);

/* ───────── input helpers ───────── */

const txt = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? undefined : String(v).trim()))
  .refine((v) => v === undefined || v.length <= max, `must be at most ${max} characters`);
const intOpt = (min: number, max: number) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : Number(v)))
  .refine((v) => v === undefined || v === null || (Number.isInteger(v) && v >= min && v <= max), `must be a whole number from ${min} to ${max}`);
const amount = (min: number, max: number) => z.union([z.number(), z.string(), z.null()]).optional()
  .transform((v) => (v === undefined || v === null || v === "" ? undefined : Number(v)))
  .refine((v) => v === undefined || (Number.isFinite(v) && v >= min && v <= max), `must be a number from ${min} to ${max}`);
const rate = amount(0, 400);
const idOpt = intOpt(1, Number.MAX_SAFE_INTEGER);
function enumOpt<T extends readonly [string, ...string[]]>(values: T) {
  return z.union([z.enum(values), z.literal(""), z.null()]).optional()
    .transform((v) => (v === "" || v === null ? null : v) as T[number] | null | undefined);
}

const itemSchema = z.object({
  itemId: idOpt,
  productName: txt(100),
  description: txt(100),
  hsnCode: txt(8),
  qty: amount(0, 1e9),
  uom: txt(10),
  taxableValue: amount(0, 1e12),
  cgstRate: rate, sgstRate: rate, igstRate: rate, cessRate: rate,
});

const ewbSchema = z.object({
  refType: enumOpt(keysOf(EWB_REF_TYPES)),
  refId: idOpt,
  partyId: idOpt,
  docType: enumOpt(keysOf(EWB_DOC_TYPES)),
  docNo: txt(16),
  docDate: txt(40),
  supplyType: enumOpt(keysOf(EWB_SUPPLY_TYPES)),
  subSupplyType: enumOpt(keysOf(EWB_SUB_SUPPLY_TYPES)),
  subSupplyDesc: txt(20),
  transactionType: enumOpt(keysOf(EWB_TRANSACTION_TYPES)),
  fromGstin: txt(15), fromName: txt(100), fromAddress1: txt(120), fromAddress2: txt(120), fromPlace: txt(50), fromPincode: txt(6),
  fromStateCode: intOpt(1, 99), actFromStateCode: intOpt(1, 99),
  toGstin: txt(15), toName: txt(100), toAddress1: txt(120), toAddress2: txt(120), toPlace: txt(50), toPincode: txt(6),
  toStateCode: intOpt(1, 99), actToStateCode: intOpt(1, 99),
  otherValue: amount(-1e9, 1e9),
  transMode: enumOpt(keysOf(EWB_TRANS_MODES)),
  vehicleNo: txt(20),
  vehicleType: enumOpt(keysOf(EWB_VEHICLE_TYPES)),
  transporterId: txt(15),
  transporterName: txt(100),
  transDocNo: txt(15),
  transDocDate: txt(40),
  distanceKm: intOpt(0, MAX_DISTANCE_KM),
  notes: txt(1000),
  items: z.array(itemSchema).max(MAX_ITEMS, `at most ${MAX_ITEMS} items`).optional(),
});
type EwbInput = z.infer<typeof ewbSchema>;
type EwbItemInput = NonNullable<EwbInput["items"]>[number];

const generateSchema = z.object({ ewbNo: txt(20), ewbDate: txt(40), distanceKm: intOpt(1, MAX_DISTANCE_KM) });
const cancelSchema = z.object({ reason: enumOpt(keysOf(EWB_CANCEL_REASONS)), remarks: txt(100), cancelledAt: txt(40) });
const vehicleSchema = z.object({
  vehicleNo: txt(20), transMode: enumOpt(keysOf(EWB_TRANS_MODES)), reason: enumOpt(keysOf(EWB_VEHICLE_REASONS)),
  remarks: txt(100), fromPlace: txt(50), fromStateCode: intOpt(1, 99), transDocNo: txt(15), transDocDate: txt(40), date: txt(40),
});
const extendSchema = z.object({
  remainingKm: intOpt(1, MAX_DISTANCE_KM), reason: enumOpt(keysOf(EWB_EXTENSION_REASONS)), remarks: txt(100),
  consignmentStatus: enumOpt(keysOf(EWB_CONSIGNMENT_STATUSES)), fromPlace: txt(50), fromPincode: txt(6), fromStateCode: intOpt(1, 99),
  vehicleNo: txt(20), transMode: enumOpt(keysOf(EWB_TRANS_MODES)), transDocNo: txt(15), transDocDate: txt(40),
  transitAddress: txt(120), extendedAt: txt(40),
});

/* ───────── shared lookups ───────── */

const SOURCE_MODULE: Record<EwbRefTypeKey, string> = { INVOICE: "invoices", DISPATCH: "dispatch", DLC: "delivery-challans", OTHER: "" };
const SOURCE_NOUN: Record<EwbRefTypeKey, string> = { INVOICE: "invoice", DISPATCH: "dispatch challan", DLC: "delivery challan", OTHER: "movement" };

export function sourceHref(refType: string, refId: number | null | undefined): string | null {
  if (!refId) return null;
  if (refType === "INVOICE") return `/invoices/${refId}`;
  if (refType === "DISPATCH") return `/dispatch/${refId}`;
  if (refType === "DLC") return `/delivery-challans/${refId}`;
  return null;
}

/** Prefill and create need read access to the source document's module too. */
export function assertSourceAccess(user: SessionUser, refType: EwbRefTypeKey) {
  const sourceModule = SOURCE_MODULE[refType];
  if (sourceModule && !can(user.role, sourceModule, "read")) {
    throw new HttpError(`Your role (${user.role}) cannot open ${SOURCE_NOUN[refType]}s, so it cannot prepare their e-way bills`, 403);
  }
}

async function companyOrThrow(db: DbClient): Promise<Company> {
  const c = await db.company.findFirst();
  if (!c) throw new HttpError("Set up the company profile (GSTIN, address and PIN code) before preparing e-way bills", 422);
  return c;
}

const ewbInclude = {
  items: { orderBy: { sequence: "asc" } },
  vehicleUpdates: { orderBy: [{ date: "asc" }, { id: "asc" }] },
} satisfies Prisma.EwayBillInclude;
export type EwbRow = Prisma.EwayBillGetPayload<{ include: typeof ewbInclude }>;

export async function loadEwayBill(id: number, db: DbClient = prisma): Promise<EwbRow | null> {
  return db.ewayBill.findUnique({ where: { id }, include: ewbInclude });
}

function issueSummary(check: EwbCheck, what: string): string {
  const n = check.errors.length;
  const first = check.errors.slice(0, 3).map((e) => e.message).join("; ");
  return `Fix ${n} issue${n === 1 ? "" : "s"} before ${what}: ${first}${n > 3 ? "; …" : ""}`;
}

/* ───────── prefill from source documents ───────── */

export type EwbExisting = {
  id: number; number: string; status: string; display: EwbDisplayStatus; ewbNo: string | null; docType: string; docNo: string;
  /** Set when the bill is on a related document that moves the same goods ("dispatch DC-26-0007", "invoice INV-26-0012"). */
  via?: string;
};

export type EwbPrefill = {
  ref: { type: EwbRefTypeKey; id: number | null; no: string | null; label: string; href: string | null; status: string | null };
  data: EwbFormData;
  locks: EwbLocks;
  notices: string[];
  existing: EwbExisting[];
  /** A draft or generated bill already covering this document (a new one would be refused). */
  active: EwbExisting | null;
};

type ItemWithUom = Item & { uom: Uom | null };
const itemWithUom = { include: { uom: true } } as const;
const invoiceInclude = { party: true, shipToAddress: true, lines: { include: { item: itemWithUom }, orderBy: { id: "asc" } } } satisfies Prisma.SalesInvoiceInclude;
type InvoiceFull = Prisma.SalesInvoiceGetPayload<{ include: typeof invoiceInclude }>;

function blankForm(refType: EwbRefTypeKey, company: Company): EwbFormData {
  return {
    refType, refId: null, partyId: null,
    docType: "CHL", docNo: "", docDate: todayISO(),
    supplyType: "OUTWARD", subSupplyType: "SUPPLY", subSupplyDesc: "", transactionType: "REGULAR",
    fromGstin: (company.gstin ?? "").trim().toUpperCase(), fromName: company.name, fromAddress1: company.addressLine ?? "", fromAddress2: "",
    fromPlace: company.city ?? "", fromPincode: company.pincode ?? "", fromStateCode: company.stateCode ?? null, actFromStateCode: null,
    toGstin: "", toName: "", toAddress1: "", toAddress2: "", toPlace: "", toPincode: "", toStateCode: null, actToStateCode: null,
    taxableValue: 0, cgst: 0, sgst: 0, igst: 0, cess: 0, otherValue: 0, totalValue: 0,
    transMode: "", vehicleNo: "", vehicleType: "REGULAR", transporterId: "", transporterName: "", transDocNo: "", transDocDate: "",
    distanceKm: null, notes: "", items: [],
  };
}

const UNREGISTERED_TYPES = new Set(["UNREGISTERED", "CONSUMER", "OVERSEAS"]);

/** Recipient fields from the party master (ship-to address when it differs from billing). */
function recipientFrom(p: Party, notices: string[]): Partial<EwbFormData> {
  const gstin = !UNREGISTERED_TYPES.has(p.gstRegType ?? "") && p.gstin?.trim() ? p.gstin.trim().toUpperCase() : "URP";
  const state = p.stateCode ?? (gstin !== "URP" ? Number(gstin.slice(0, 2)) || null : null);
  if (gstin === "URP") notices.push(`${p.name} has no GSTIN on file: the recipient goes to the portal as URP (unregistered person).`);
  const base: Partial<EwbFormData> = {
    partyId: p.id, toGstin: gstin, toName: p.legalName?.trim() || p.name, toAddress1: p.addressLine ?? "", toAddress2: p.addressLine2 ?? "",
    toPlace: p.city ?? "", toPincode: p.pincode ?? "", toStateCode: state, actToStateCode: null, transactionType: "REGULAR",
    transporterName: p.transporterName ?? "",
  };
  if (p.shipSameAsBilling === false && (p.shipAddressLine || p.shipPincode)) {
    notices.push(`${PARTY_SHIP_NOTICE}${p.shipName ? ` (${p.shipName})` : ""}, so the bill is "Bill to - ship to".`);
    return {
      ...base, toAddress1: p.shipAddressLine ?? "", toAddress2: p.shipAddressLine2 ?? "", toPlace: p.shipCity || p.city || "",
      toPincode: p.shipPincode || p.pincode || "", actToStateCode: p.shipStateCode ?? state, transactionType: "BILL_TO_SHIP_TO",
    };
  }
  return base;
}

type ShipToAddress = { label: string; addressLine: string; city: string | null; pincode: string | null; stateCode: number | null };
const PARTY_SHIP_NOTICE = "Ship-to address taken from the party master";

/**
 * Round 6: the consignee from the document's ship-to address (PartyAddress), which wins over the
 * party master's ship fields: the bill becomes "Bill to - ship to" with the address's place, PIN and
 * state as the actual ship-to state. A no-op without an address.
 */
function applyShipToAddress(data: EwbFormData, a: ShipToAddress | null | undefined, notices: string[], what: string): void {
  if (!a) return;
  const split = splitShipToAddress(a.addressLine);
  data.toAddress1 = (split.address1 || a.label).slice(0, 120);
  data.toAddress2 = split.address2;
  data.toPlace = (a.city || split.place || data.toPlace).slice(0, 50);
  data.toPincode = a.pincode || split.pincode || data.toPincode;
  data.actToStateCode = a.stateCode ?? data.toStateCode;
  data.transactionType = "BILL_TO_SHIP_TO";
  for (let i = notices.length - 1; i >= 0; i--) if (notices[i].startsWith(PARTY_SHIP_NOTICE)) notices.splice(i, 1);
  notices.push(`Ship-to from the ${what}'s consignee address "${a.label}", so the bill is "Bill to - ship to".`);
}

/** GST rates for a line: IGST when the supply is inter-state, CGST + SGST halves otherwise. */
function splitRate(gstRate: number, inter: boolean, taxed = true) {
  const g = taxed ? Math.max(0, gstRate) : 0;
  return inter ? { cgstRate: 0, sgstRate: 0, igstRate: g, cessRate: 0 } : { cgstRate: g / 2, sgstRate: g / 2, igstRate: 0, cessRate: 0 };
}

function lineItem(item: ItemWithUom | null | undefined, fallbackName: string, extra: Partial<EwbFormItem>): EwbFormItem {
  return {
    ...emptyFormItem(),
    itemId: item?.id ?? null,
    productName: (item?.name || fallbackName || "").slice(0, 100),
    description: (fallbackName && fallbackName !== item?.name ? fallbackName : item?.code ?? "").slice(0, 100),
    hsnCode: (item?.hsnCode ?? "").replace(/\D/g, "").slice(0, 8),
    uom: toUqc(item?.uom?.code).code,
    ...extra,
  };
}

/** Items and header values exactly as the invoice carries them (discount and taxes allocated per line). */
function invoiceValues(inv: InvoiceFull): Pick<EwbFormData, "items" | "taxableValue" | "cgst" | "sgst" | "igst" | "cess" | "otherValue" | "totalValue"> {
  const split = invoiceLineSplit(inv);
  const taxed = Number(inv.cgst) + Number(inv.sgst) + Number(inv.igst) > 0;
  const inter = Number(inv.igst) > 0;
  const items = inv.lines.map((l, i) => lineItem(l.item, l.description, {
    qty: r3(Number(l.qty)),
    taxableValue: split[i]?.txval ?? 0,
    ...splitRate(Number(l.gstRate), inter, taxed),
  }));
  // Round 6: freight / packing (and their GST) are not goods. The header keeps the goods' taxable value
  // and taxes, so they agree with the items, and the charges travel in "other value" with the round-off.
  const charges = invoiceChargeSplit(inv);
  const chargeTax = (k: "camt" | "samt" | "iamt") => charges.reduce((s, c) => s + c[k], 0);
  const chargeTotal = charges.reduce((s, c) => s + c.txval + c.camt + c.samt + c.iamt, 0);
  return {
    items,
    taxableValue: r2(Math.max(0, Number(inv.subtotal) - Number(inv.discount))),
    cgst: r2(Number(inv.cgst) - chargeTax("camt")), sgst: r2(Number(inv.sgst) - chargeTax("samt")), igst: r2(Number(inv.igst) - chargeTax("iamt")), cess: 0,
    otherValue: r2(Number(inv.roundOff) + chargeTotal), totalValue: r2(Number(inv.total)),
  };
}

/* ───────── dispatch lots and consignment values ───────── */

type Num = Prisma.Decimal | number | string;
type LotLine = { itemId: number; qty: Num };
/** What the lot maths needs from an invoice: header values and lines in invoice order. */
type LotInvoice = {
  number: string; status: string; subtotal: Num; discount: Num; cgst: Num; sgst: Num; igst: Num; total: Num;
  lines: { itemId: number; qty: Num; amount: Num; gstRate: Num }[];
};
const lotInvoiceSelect = {
  id: true, number: true, status: true, subtotal: true, discount: true, cgst: true, sgst: true, igst: true, total: true,
  lines: { select: { itemId: true, qty: true, amount: true, gstRate: true }, orderBy: { id: "asc" } },
} satisfies Prisma.SalesInvoiceSelect;
type EstimateLine = LotLine & { item: { saleRate: Num | null; gstRate: Num } };
type EstimateOrder = { lines: { itemId: number; rate: Num; gstRate: Num }[] } | null;
const estimateSelect = {
  lines: { select: { qty: true, itemId: true, item: { select: { saleRate: true, gstRate: true } } }, orderBy: { id: "asc" } },
  salesOrder: { select: { lines: { select: { itemId: true, rate: true, gstRate: true } } } },
} satisfies Prisma.DispatchChallanSelect;

const usableInvoice = <T extends { status: string }>(inv: T | null | undefined): T | null =>
  inv && inv.status !== "DRAFT" && inv.status !== "CANCELLED" ? inv : null;
const invoiceTaxed = (inv: LotInvoice) => Number(inv.cgst) + Number(inv.sgst) + Number(inv.igst) > 0;
const invoiceInter = (inv: LotInvoice) => Number(inv.igst) > 0;

function qtyByItem(lines: LotLine[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const l of lines) m.set(l.itemId, (m.get(l.itemId) ?? 0) + Number(l.qty));
  return m;
}

/** True when a dispatch carries exactly the invoiced quantity of every item: one movement for the whole invoice. */
export function carriesWholeInvoice(lines: LotLine[], inv: { lines: LotLine[] }): boolean {
  const invQty = qtyByItem(inv.lines);
  const dQty = qtyByItem(lines);
  return invQty.size > 0 && invQty.size === dQty.size && [...invQty].every(([k, q]) => Math.abs((dQty.get(k) ?? 0) - q) < 1e-6);
}

/**
 * A dispatch lot priced from its invoice (Rule 55(5)): the invoice's taxable value per unit (discount
 * allocated per line) times the quantity moved. Null for a line whose item is not on the invoice.
 */
function lotFromInvoice(lines: LotLine[], inv: LotInvoice): ({ taxableValue: number; gstRate: number } | null)[] {
  const split = invoiceLineSplit(inv);
  return lines.map((l) => {
    const idx = inv.lines.map((x, i) => (x.itemId === l.itemId ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) return null;
    const tv = idx.reduce((s, i) => s + (split[i]?.txval ?? 0), 0);
    const q = idx.reduce((s, i) => s + Number(inv.lines[i].qty), 0);
    return { taxableValue: r2(q > 0 ? (tv / q) * Number(l.qty) : 0), gstRate: Number(inv.lines[idx[0]].gstRate) };
  });
}

/** Unit rate and GST rate of an item without an invoice: the sales order's, else the item master's. */
function rateFor(order: EstimateOrder, itemId: number, item: { saleRate: Num | null; gstRate: Num }) {
  const so = order?.lines.find((l) => l.itemId === itemId);
  return { unit: so ? Number(so.rate) : Number(item.saleRate ?? 0), gst: so ? Number(so.gstRate) : Number(item.gstRate ?? 0) };
}

/**
 * Consignment value (incl. GST) of a dispatch as its e-way bill carries it: the invoice total when it
 * moves the whole invoice, the pro-rated invoice value of a lot, otherwise an estimate from order or
 * item rates (no GST on goods returned after job work).
 */
export function dispatchConsignmentValue(
  d: { transactionId: number | null; lines: EstimateLine[]; salesOrder: EstimateOrder },
  invoice: LotInvoice | null,
  inter: boolean,
): { value: number; estimated: boolean } {
  const inv = usableInvoice(invoice);
  if (inv && carriesWholeInvoice(d.lines, inv)) return { value: r2(Number(inv.total)), estimated: false };
  const lot = inv ? lotFromInvoice(d.lines, inv) : [];
  let estimated = false;
  const items = d.lines.map((l, i) => {
    const x = lot[i];
    if (inv && x) return { taxableValue: x.taxableValue, ...splitRate(x.gstRate, invoiceInter(inv), invoiceTaxed(inv)) };
    estimated = true;
    const est = rateFor(d.salesOrder, l.itemId, l.item);
    return { taxableValue: r2(est.unit * Number(l.qty)), ...splitRate(est.gst, inter, Boolean(inv) || !d.transactionId) };
  });
  return { value: totalsFromItems(items).totalValue, estimated };
}

type Built = { data: EwbFormData; locks: EwbLocks; notices: string[]; no: string; status: string };

async function vehicleFromDispatches(inv: { id: number; lines: LotLine[] }, db: DbClient): Promise<{ vehicleNo: string; notes: string[] }> {
  const ds = await db.dispatchChallan.findMany({
    where: { invoiceId: inv.id, status: { not: "CANCELLED" } }, orderBy: { id: "desc" },
    select: { number: true, vehicleNo: true, ewayBillNo: true, lines: { select: { itemId: true, qty: true } } },
  });
  const notes: string[] = [];
  for (const d of ds) if (d.ewayBillNo) notes.push(`Dispatch ${d.number} already carries e-way bill no. ${d.ewayBillNo}.`);
  const lots = ds.filter((d) => !carriesWholeInvoice(d.lines, inv)).map((d) => d.number).reverse();
  if (lots.length) {
    notes.push(`The goods of this invoice move in lots on dispatch ${lots.join(", ")}: each lot needs its own e-way bill on its dispatch challan (Rule 55(5)), not one bill for the whole invoice.`);
  }
  const v = ds.map((d) => normalizeVehicleNo(d.vehicleNo)).find((x) => x && !vehicleNoError(x)) ?? "";
  return { vehicleNo: v, notes };
}

async function buildFromInvoice(id: number, company: Company, db: DbClient): Promise<Built> {
  const inv = await db.salesInvoice.findUnique({ where: { id }, include: { ...invoiceInclude, deliveryChallans: { select: { number: true, ewayBillNo: true } } } });
  if (!inv) throw new HttpError("Invoice not found", 404);
  if (inv.status === "DRAFT") throw new HttpError(`Issue invoice ${inv.number} before preparing its e-way bill`, 422);
  if (inv.status === "CANCELLED") throw new HttpError(`Invoice ${inv.number} is cancelled`, 422);
  const notices: string[] = [];
  const data: EwbFormData = {
    ...blankForm("INVOICE", company), ...recipientFrom(inv.party, notices), ...invoiceValues(inv),
    refId: inv.id, docType: "INV", docNo: inv.number, docDate: istDay(inv.date), subSupplyType: "SUPPLY",
  };
  applyShipToAddress(data, inv.shipToAddress, notices, "invoice");
  const v = await vehicleFromDispatches(inv, db);
  notices.push(...v.notes);
  if (v.vehicleNo) { data.vehicleNo = v.vehicleNo; data.transMode = "ROAD"; }
  for (const c of inv.deliveryChallans) {
    notices.push(`The goods went out on delivery challan ${c.number}${c.ewayBillNo ? ` (e-way bill ${c.ewayBillNo})` : ""}; a second e-way bill is needed only if they move again.`);
  }
  return { data, locks: sourcedLocks(data, true), notices, no: inv.number, status: inv.status };
}

async function buildFromDispatch(id: number, company: Company, db: DbClient): Promise<Built> {
  const d = await db.dispatchChallan.findUnique({
    where: { id },
    include: { party: true, shipToAddress: true, lines: { include: { item: itemWithUom }, orderBy: { id: "asc" } }, salesOrder: { include: { lines: true } } },
  });
  if (!d) throw new HttpError("Dispatch challan not found", 404);
  if (d.status === "CANCELLED") throw new HttpError(`Dispatch ${d.number} is cancelled`, 422);
  const notices: string[] = [];
  if (d.status === "DELIVERED") notices.push(`Dispatch ${d.number} is already marked delivered.`);
  const base: EwbFormData = { ...blankForm("DISPATCH", company), ...recipientFrom(d.party, notices), refId: d.id, docType: "CHL", docNo: d.number, docDate: istDay(d.date) };
  const vehicle = normalizeVehicleNo(d.vehicleNo);
  if (vehicle) { base.vehicleNo = vehicle; base.transMode = "ROAD"; }
  // Round 6: transporter and LR from the challan.
  if (d.transporterName) base.transporterName = d.transporterName.slice(0, 100);
  if (d.lrNo) { base.transDocNo = d.lrNo.replace(/[^A-Za-z0-9/-]/g, "").slice(0, 15); base.transDocDate = istDay(d.lrDate ?? d.date); }
  const inv = usableInvoice(d.invoiceId ? await db.salesInvoice.findUnique({ where: { id: d.invoiceId }, include: invoiceInclude }) : null);
  // Round 6: the consignee from the challan's ship-to address, else the invoice's.
  if (d.shipToAddress) applyShipToAddress(base, d.shipToAddress, notices, "dispatch challan");
  else if (inv?.shipToAddress) applyShipToAddress(base, inv.shipToAddress, notices, "invoice");
  const inter = Boolean(base.toStateCode && company.stateCode && base.toStateCode !== company.stateCode);

  if (inv) {
    if (carriesWholeInvoice(d.lines, inv)) {
      notices.push(`The dispatch carries the full quantity of invoice ${inv.number}, so the e-way bill is made on the invoice.`);
      const data: EwbFormData = { ...base, ...invoiceValues(inv), docType: "INV", docNo: inv.number, docDate: istDay(inv.date), subSupplyType: "SUPPLY" };
      return { data, locks: sourcedLocks(data, true), notices, no: d.number, status: d.status };
    }
    // part of the invoice: a lot moved on the dispatch challan (Rule 55(5)), values pro-rated from the invoice
    const lot = lotFromInvoice(d.lines, inv);
    const taxed = invoiceTaxed(inv);
    const invInter = invoiceInter(inv);
    let estimated = false;
    const items: EwbFormItem[] = d.lines.map((l, i) => {
      const x = lot[i];
      if (x) return lineItem(l.item, l.item.name, { qty: r3(Number(l.qty)), taxableValue: x.taxableValue, ...splitRate(x.gstRate, invInter, taxed) });
      estimated = true;
      const est = rateFor(d.salesOrder, l.itemId, l.item);
      return lineItem(l.item, l.item.name, { qty: r3(Number(l.qty)), taxableValue: r2(est.unit * Number(l.qty)), ...splitRate(est.gst, inter) });
    });
    notices.push(`Part of invoice ${inv.number} moves on this dispatch challan as a lot (Rule 55(5)); values are pro-rated from the invoice.`);
    if (estimated) notices.push("Some items are not on the invoice: their values are estimates from the sales order or item rate. Check them.");
    const data: EwbFormData = { ...base, items, ...totalsFromItems(items), subSupplyType: "SKD_CKD" };
    return { data, locks: sourcedLocks(data, !estimated), notices, no: d.number, status: d.status };
  }

  // no invoice yet: values are estimates the user confirms
  const jobWorkReturn = Boolean(d.transactionId);
  const items: EwbFormItem[] = d.lines.map((l) => {
    const est = rateFor(d.salesOrder, l.itemId, l.item);
    return lineItem(l.item, l.item.name, { qty: r3(Number(l.qty)), taxableValue: r2(est.unit * Number(l.qty)), ...splitRate(est.gst, inter, !jobWorkReturn) });
  });
  if (jobWorkReturn) {
    notices.push("Goods returned after job work: the portal has no outward \"job work returns\" reason, so this goes as Others - Job work return. Enter the value of the principal's goods.");
  } else {
    notices.push("No invoice is linked to this dispatch. A taxable supply needs a tax invoice when the goods leave (Section 31): raise the invoice first, or confirm the estimated values for a movement on challan.");
  }
  const data: EwbFormData = { ...base, items, ...totalsFromItems(items), subSupplyType: "OTHERS", subSupplyDesc: jobWorkReturn ? "Job work return" : "Supply on challan" };
  return { data, locks: sourcedLocks(data, false), notices, no: d.number, status: d.status };
}

/** "Plot 7, Ring Road, Rajkot - 360002" → place "Rajkot", PIN "360002", address before them. */
export function splitShipToAddress(raw: string | null | undefined): { address1: string; address2: string; place: string; pincode: string } {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim();
  let rest = s;
  let place = "";
  let pincode = "";
  const m = /(?:^|,\s*)([^,]*?)\s*-\s*([1-9]\d{5})\s*$/.exec(s);
  if (m) {
    place = m[1].trim();
    pincode = m[2];
    rest = s.slice(0, m.index).replace(/,\s*$/, "").trim();
  } else {
    const pin = /\b([1-9]\d{5})\b(?!.*\b[1-9]\d{5}\b)/.exec(s);
    if (pin) { pincode = pin[1]; rest = (s.slice(0, pin.index) + s.slice(pin.index + 6)).replace(/[,\s-]+$/, "").trim(); }
  }
  const parts = rest.split(/,\s*/).filter(Boolean);
  let address1 = "";
  let address2 = "";
  for (const p of parts) {
    if (!address1 || (address1 + ", " + p).length <= 120 && !address2) address1 = address1 ? `${address1}, ${p}` : p;
    else address2 = address2 ? `${address2}, ${p}` : p;
  }
  return { address1: address1.slice(0, 120), address2: address2.slice(0, 120), place: place.slice(0, 50), pincode };
}

async function buildFromDlc(id: number, company: Company, db: DbClient): Promise<Built> {
  const c = await db.deliveryChallan.findUnique({
    where: { id }, include: { party: true, lines: { include: { item: itemWithUom }, orderBy: { id: "asc" } } },
  });
  if (!c) throw new HttpError("Delivery challan not found", 404);
  if (c.status === "CANCELLED") throw new HttpError(`Delivery challan ${c.number} is cancelled`, 422);
  const notices: string[] = [];
  if (c.status === "DRAFT") notices.push(`Delivery challan ${c.number} is still a draft: issue it before the goods leave. The e-way bill can be recorded as generated once the challan is issued.`);
  const map = DLC_PURPOSE_SUB_TYPE[c.purpose] ?? DLC_PURPOSE_SUB_TYPE.OTHER;
  const data: EwbFormData = {
    ...blankForm("DLC", company), ...recipientFrom(c.party, notices),
    refId: c.id, docType: "CHL", docNo: c.number, docDate: istDay(c.date), subSupplyType: map.subSupplyType, subSupplyDesc: map.desc,
  };
  if (c.purpose === "BRANCH_TRANSFER") notices.push('Branch transfer: when the receiving branch has the same GSTIN, the usual reason is "For own use".');
  if (c.shipToAddress?.trim() || c.shipToStateCode) {
    const ship = splitShipToAddress(c.shipToAddress);
    data.transactionType = "BILL_TO_SHIP_TO";
    if (ship.address1) { data.toAddress1 = ship.address1; data.toAddress2 = ship.address2; }
    else if (c.shipToAddress?.trim()) { data.toAddress1 = (c.shipToName || ship.place || data.toAddress1).slice(0, 120); data.toAddress2 = ""; }
    if (ship.place) data.toPlace = ship.place;
    if (ship.pincode) data.toPincode = ship.pincode;
    data.actToStateCode = c.shipToStateCode ?? data.toStateCode;
    notices.push(`Ship-to from the challan${c.shipToName ? ` (${c.shipToName})` : ""}, so the bill is "Bill to - ship to".`);
  }
  const supply = c.purpose === "SUPPLY";
  const inter = Boolean(data.toStateCode && company.stateCode && data.toStateCode !== company.stateCode);
  data.items = c.lines.map((l) => {
    const it = lineItem(l.item, l.description, {
      qty: r3(Number(l.qty)), taxableValue: r2(Number(l.value)), ...splitRate(Number(l.gstRate), inter, supply),
    });
    if (l.hsnCode) it.hsnCode = l.hsnCode.replace(/\D/g, "").slice(0, 8);
    if (l.uom) it.uom = toUqc(l.uom).code;
    if (!l.item) { it.productName = l.description.slice(0, 100); it.description = ""; }
    return it;
  });
  Object.assign(data, totalsFromItems(data.items));
  const mode = (c.transportMode ?? "").toUpperCase();
  if (mode === "ROAD" || mode === "RAIL" || mode === "AIR" || mode === "SHIP") data.transMode = mode;
  else if (mode === "COURIER") notices.push("Sent by courier: enter the courier's transporter ID; the courier adds Part-B.");
  else if (mode === "BY_HAND") notices.push("The challan says \"by hand\": goods moved by non-motorised conveyance need no e-way bill (Rule 138(14)(b)); if a motor vehicle is used, enter it as Part-B.");
  const vehicle = normalizeVehicleNo(c.vehicleNo);
  if (vehicle) { data.vehicleNo = vehicle; if (!data.transMode) data.transMode = "ROAD"; }
  if (c.transporterName) data.transporterName = c.transporterName.slice(0, 100);
  if (c.lrNo) { data.transDocNo = c.lrNo.replace(/[^A-Za-z0-9/-]/g, "").slice(0, 15); data.transDocDate = istDay(c.date); }
  if (!supply) notices.push("No GST is charged on this challan movement, so tax rates are zero; the value is the challan value of the goods.");
  return { data, locks: sourcedLocks(data, true), notices, no: c.number, status: c.status };
}

function sourcedLocks(data: EwbFormData, values: boolean): EwbLocks {
  return {
    doc: true, values,
    fromGstin: Boolean(data.fromGstin), fromStateCode: Boolean(data.fromStateCode),
    toGstin: Boolean(data.toGstin), toStateCode: Boolean(data.toStateCode),
  };
}

async function buildOther(partyId: number | null, company: Company, db: DbClient): Promise<Built> {
  const notices: string[] = [];
  const data: EwbFormData = { ...blankForm("OTHER", company), subSupplyType: "OTHERS", items: [emptyFormItem()] };
  if (partyId) {
    const p = await db.party.findUnique({ where: { id: partyId } });
    if (!p) throw new HttpError("Party not found", 404);
    Object.assign(data, recipientFrom(p, notices));
  }
  return { data, locks: { ...NO_LOCKS }, notices, no: "", status: "" };
}

/** What identifies a bill's document: its source, and the document number per consignor (GSTIN, or name for URP). */
type DupKey = { refType: string; refId: number | null; docType: string; docNo: string; fromGstin: string | null; fromName: string };

/**
 * The same document of the same consignor. Inward documents of different suppliers may share a number,
 * so the consignor is part of the key (the name stands in for unregistered consignors).
 */
function sameDocWhere(f: DupKey): Prisma.EwayBillWhereInput {
  const gstin = (f.fromGstin ?? "").trim().toUpperCase();
  return {
    docType: f.docType as Prisma.EwayBillWhereInput["docType"], docNo: f.docNo.trim(), fromGstin: gstin || null,
    ...(!gstin || gstin === "URP" ? { fromName: f.fromName.trim() } : {}),
  };
}

type OverlapHit = { id: number; number: string; status: EwbRow["status"]; validUntil: Date | null; ewbNo: string | null; docType: string; docNo: string; via: string };

/**
 * An active bill on the same goods through the invoice ↔ dispatch link: a bill on a whole invoice and
 * bills on its dispatch lots (Rule 55(5)) cannot both be live.
 */
async function overlappingBill(f: { refType: string; refId: number | null }, selfId: number | null, db: DbClient): Promise<OverlapHit | null> {
  if (!f.refId) return null;
  const where = { status: { in: [...ACTIVE_STATUSES] }, ...(selfId ? { id: { not: selfId } } : {}) };
  const select = { id: true, number: true, status: true, validUntil: true, ewbNo: true, docType: true, docNo: true, refId: true } as const;
  if (f.refType === "INVOICE") {
    const ds = await db.dispatchChallan.findMany({ where: { invoiceId: f.refId, status: { not: "CANCELLED" } }, select: { id: true, number: true } });
    if (!ds.length) return null;
    const hit = await db.ewayBill.findFirst({ where: { ...where, refType: "DISPATCH", refId: { in: ds.map((d) => d.id) } }, select, orderBy: { id: "desc" } });
    return hit ? { ...hit, via: `dispatch ${ds.find((d) => d.id === hit.refId)?.number ?? hit.docNo}` } : null;
  }
  if (f.refType === "DISPATCH") {
    const d = await db.dispatchChallan.findUnique({ where: { id: f.refId }, select: { invoiceId: true } });
    if (!d?.invoiceId) return null;
    const hit = await db.ewayBill.findFirst({ where: { ...where, refType: "INVOICE", refId: d.invoiceId }, select, orderBy: { id: "desc" } });
    return hit ? { ...hit, via: `invoice ${hit.docNo}` } : null;
  }
  return null;
}

async function existingFor(f: DupKey, db: DbClient, now: Date) {
  const or: Prisma.EwayBillWhereInput[] = [];
  if (f.refType !== "OTHER" && f.refId) or.push({ refType: f.refType as EwbRefTypeKey, refId: f.refId });
  if (f.docNo.trim()) or.push({ ...sameDocWhere(f), status: { in: [...ACTIVE_STATUSES] } });
  const rows = or.length ? await db.ewayBill.findMany({ where: { OR: or }, orderBy: { id: "desc" }, take: 20 }) : [];
  const toExisting = (r: Omit<OverlapHit, "via">, via?: string): EwbExisting => ({
    id: r.id, number: r.number, status: r.status, display: ewbDisplayStatus(r, now), ewbNo: r.ewbNo, docType: r.docType, docNo: r.docNo,
    ...(via ? { via } : {}),
  });
  const existing = rows.map((r) => toExisting(r));
  const isActive = (e: EwbExisting) => e.status === "DRAFT" || e.status === "GENERATED";
  let active = existing.find(isActive) ?? null;
  const overlap = active ? null : await overlappingBill(f, null, db);
  if (overlap) {
    active = toExisting(overlap, overlap.via);
    existing.unshift(active);
  }
  return { existing, active };
}

async function suggestDistance(data: EwbFormData, db: DbClient, notices: string[]) {
  if (data.distanceKm || !data.toPincode || !data.fromPincode) return;
  const prev = await db.ewayBill.findFirst({
    where: { toPincode: data.toPincode, fromPincode: data.fromPincode, distanceKm: { gt: 0 }, status: { not: "CANCELLED" } },
    orderBy: { id: "desc" }, select: { number: true, distanceKm: true },
  });
  if (prev?.distanceKm) {
    data.distanceKm = prev.distanceKm;
    notices.push(`Distance ${prev.distanceKm} km taken from ${prev.number} to the same PIN code; the portal checks it against the PIN-to-PIN distance.`);
  }
}

/** Prefill for /eway-bills/new: canonical values from the source document plus what it cannot tell (transport). */
export async function buildPrefill(
  refType: EwbRefTypeKey, refId: number | null, user: SessionUser,
  opts: { partyId?: number | null; db?: DbClient; now?: Date } = {},
): Promise<EwbPrefill> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  assertSourceAccess(user, refType);
  if (refType !== "OTHER" && !refId) throw new HttpError(`Choose the ${SOURCE_NOUN[refType]} for the e-way bill`, 400);
  const company = await companyOrThrow(db);
  const built = refType === "INVOICE" ? await buildFromInvoice(refId!, company, db)
    : refType === "DISPATCH" ? await buildFromDispatch(refId!, company, db)
      : refType === "DLC" ? await buildFromDlc(refId!, company, db)
        : await buildOther(opts.partyId ?? null, company, db);
  await suggestDistance(built.data, db, built.notices);
  const { existing, active } = await existingFor(built.data, db, now);
  return {
    ref: {
      type: refType, id: built.data.refId, no: built.no || null, status: built.status || null, href: sourceHref(refType, built.data.refId),
      label: refType === "OTHER" ? "Other movement" : `${optLabel(EWB_REF_TYPES, refType)} ${built.no}`,
    },
    data: built.data, locks: built.locks, notices: built.notices, existing, active,
  };
}

/* ───────── merging user input over the canonical data ───────── */

function itemFromInput(b: EwbItemInput): EwbFormItem {
  return {
    itemId: b.itemId ?? null, productName: b.productName ?? "", description: b.description ?? "", hsnCode: (b.hsnCode ?? "").replace(/\s/g, ""),
    qty: b.qty ?? 0, uom: (b.uom ?? "").toUpperCase(), taxableValue: b.taxableValue ?? 0,
    cgstRate: b.cgstRate ?? 0, sgstRate: b.sgstRate ?? 0, igstRate: b.igstRate ?? 0, cessRate: b.cessRate ?? 0,
  };
}

/**
 * Pairs input rows with the source's item rows: by position when the item matches (or the input names
 * none), else the first unused input row for the same item, so names and values stay with their item
 * when the source's lines change between saves.
 */
function matchInputItems(base: EwbFormItem[], input: EwbItemInput[]): (EwbItemInput | undefined)[] {
  const used = new Set<number>();
  const fits = (b: EwbItemInput, it: EwbFormItem) => b.itemId === undefined || (b.itemId ?? null) === (it.itemId ?? null);
  return base.map((it, i) => {
    const b = input[i];
    if (b && !used.has(i) && fits(b, it)) { used.add(i); return b; }
    if (it.itemId == null) return undefined;
    const j = input.findIndex((x, k) => !used.has(k) && x.itemId === it.itemId);
    if (j < 0) return undefined;
    used.add(j);
    return input[j];
  });
}

/**
 * Sourced bills keep document numbers, quantities and values from the source; the user edits names,
 * addresses, reason, transaction type and transport. OTHER bills take everything from the input.
 */
export function applyInput(base: EwbFormData, input: EwbInput, locks: EwbLocks): EwbFormData {
  const out: EwbFormData = { ...base, items: base.items.map((it) => ({ ...it })) };
  const str = (v: string | undefined, cur: string) => (v === undefined ? cur : v);
  const intv = (v: number | null | undefined, cur: number | null) => (v === undefined ? cur : v);
  if (!locks.doc) {
    out.docType = input.docType ?? out.docType;
    out.docNo = str(input.docNo, out.docNo);
    out.docDate = str(input.docDate, out.docDate);
    out.supplyType = input.supplyType ?? out.supplyType;
    if (input.partyId !== undefined) out.partyId = input.partyId;
  }
  out.subSupplyType = input.subSupplyType ?? out.subSupplyType;
  out.subSupplyDesc = str(input.subSupplyDesc, out.subSupplyDesc);
  out.transactionType = input.transactionType ?? out.transactionType;
  if (!locks.fromGstin) out.fromGstin = str(input.fromGstin, out.fromGstin).toUpperCase();
  if (!locks.fromStateCode) out.fromStateCode = intv(input.fromStateCode, out.fromStateCode);
  if (!locks.toGstin) out.toGstin = str(input.toGstin, out.toGstin).toUpperCase();
  if (!locks.toStateCode) out.toStateCode = intv(input.toStateCode, out.toStateCode);
  out.fromName = str(input.fromName, out.fromName);
  out.fromAddress1 = str(input.fromAddress1, out.fromAddress1);
  out.fromAddress2 = str(input.fromAddress2, out.fromAddress2);
  out.fromPlace = str(input.fromPlace, out.fromPlace);
  out.fromPincode = str(input.fromPincode, out.fromPincode);
  out.actFromStateCode = intv(input.actFromStateCode, out.actFromStateCode);
  out.toName = str(input.toName, out.toName);
  out.toAddress1 = str(input.toAddress1, out.toAddress1);
  out.toAddress2 = str(input.toAddress2, out.toAddress2);
  out.toPlace = str(input.toPlace, out.toPlace);
  out.toPincode = str(input.toPincode, out.toPincode);
  out.actToStateCode = intv(input.actToStateCode, out.actToStateCode);
  if (input.transMode !== undefined) out.transMode = input.transMode ?? "";
  out.vehicleNo = normalizeVehicleNo(str(input.vehicleNo, out.vehicleNo));
  out.vehicleType = input.vehicleType ?? out.vehicleType;
  out.transporterId = str(input.transporterId, out.transporterId).toUpperCase();
  out.transporterName = str(input.transporterName, out.transporterName);
  out.transDocNo = str(input.transDocNo, out.transDocNo);
  out.transDocDate = str(input.transDocDate, out.transDocDate);
  out.distanceKm = intv(input.distanceKm, out.distanceKm);
  out.notes = str(input.notes, out.notes);

  if (base.refType === "OTHER") {
    if (input.items) out.items = input.items.map(itemFromInput);
  } else if (input.items) {
    const paired = matchInputItems(out.items, input.items);
    out.items = out.items.map((it, i) => {
      const b = paired[i];
      if (!b) return it;
      const next = { ...it };
      if (b.productName) next.productName = b.productName;
      if (b.description !== undefined) next.description = b.description;
      if (b.uom) next.uom = b.uom.toUpperCase();
      if (!it.hsnCode && b.hsnCode) next.hsnCode = b.hsnCode.replace(/\s/g, "");
      if (!locks.values) {
        if (b.taxableValue !== undefined) next.taxableValue = b.taxableValue;
        next.cgstRate = b.cgstRate ?? next.cgstRate;
        next.sgstRate = b.sgstRate ?? next.sgstRate;
        next.igstRate = b.igstRate ?? next.igstRate;
        next.cessRate = b.cessRate ?? next.cessRate;
      }
      return next;
    });
  }
  if (base.refType === "OTHER" || !locks.values) {
    Object.assign(out, totalsFromItems(out.items, input.otherValue ?? out.otherValue));
  }
  return out;
}

/** Stored row → form data (edit page, and the base for re-saving a draft). */
export function rowToForm(row: EwbRow): EwbFormData {
  const day = (d: Date | null) => (d ? istDay(d) : "");
  return {
    refType: row.refType, refId: row.refId, partyId: row.partyId,
    docType: row.docType, docNo: row.docNo, docDate: day(row.docDate),
    supplyType: row.supplyType, subSupplyType: row.subSupplyType, subSupplyDesc: row.subSupplyDesc ?? "", transactionType: row.transactionType,
    fromGstin: row.fromGstin ?? "", fromName: row.fromName, fromAddress1: row.fromAddress1 ?? "", fromAddress2: row.fromAddress2 ?? "",
    fromPlace: row.fromPlace ?? "", fromPincode: row.fromPincode ?? "", fromStateCode: row.fromStateCode, actFromStateCode: row.actFromStateCode,
    toGstin: row.toGstin ?? "", toName: row.toName, toAddress1: row.toAddress1 ?? "", toAddress2: row.toAddress2 ?? "",
    toPlace: row.toPlace ?? "", toPincode: row.toPincode ?? "", toStateCode: row.toStateCode, actToStateCode: row.actToStateCode,
    taxableValue: Number(row.taxableValue), cgst: Number(row.cgst), sgst: Number(row.sgst), igst: Number(row.igst), cess: Number(row.cess),
    otherValue: Number(row.otherValue), totalValue: Number(row.totalValue),
    transMode: row.transMode ?? "", vehicleNo: row.vehicleNo ?? "", vehicleType: row.vehicleType, transporterId: row.transporterId ?? "",
    transporterName: row.transporterName ?? "", transDocNo: row.transDocNo ?? "", transDocDate: day(row.transDocDate),
    distanceKm: row.distanceKm, notes: row.notes ?? "",
    items: row.items.map((it) => ({
      itemId: it.itemId, productName: it.productName, description: it.description ?? "", hsnCode: it.hsnCode ?? "", qty: Number(it.qty),
      uom: it.uom ?? "", taxableValue: Number(it.taxableValue), cgstRate: Number(it.cgstRate), sgstRate: Number(it.sgstRate),
      igstRate: Number(it.igstRate), cessRate: Number(it.cessRate),
    })),
  };
}

/** Editable fields of a stored draft laid over a fresh prefill (so edits survive "refresh from source"). */
export function storedEdits(row: EwbRow): EwbInput {
  const { transMode, items, ...rest } = rowToForm(row);
  return { ...rest, transMode: transMode || null, items: items.map((it) => ({ ...it })) };
}

/* ───────── persistence ───────── */

function dbFields(f: EwbFormData, refNo: string | null) {
  const docDate = parseDay(f.docDate);
  if (!docDate) throw new HttpError("Enter a valid document date", 422);
  const transDocDate = f.transDocDate ? parseDay(f.transDocDate) : null;
  if (f.transDocDate && !transDocDate) throw new HttpError("Enter a valid transport document date", 422);
  if (!f.docNo.trim()) throw new HttpError("Enter the document number", 422);
  if (!f.fromName.trim()) throw new HttpError("Enter the consignor (from) name", 422);
  if (!f.toName.trim()) throw new HttpError("Enter the consignee (to) name", 422);
  const nul = (s: string) => (s.trim() ? s.trim() : null);
  return {
    refType: f.refType, refId: f.refType === "OTHER" ? null : f.refId, refNo,
    docType: f.docType, docNo: f.docNo.trim(), docDate,
    supplyType: f.supplyType, subSupplyType: f.subSupplyType, subSupplyDesc: nul(f.subSupplyDesc), transactionType: f.transactionType,
    fromGstin: nul(f.fromGstin.toUpperCase()), fromName: f.fromName.trim(), fromAddress1: nul(f.fromAddress1), fromAddress2: nul(f.fromAddress2),
    fromPlace: nul(f.fromPlace), fromPincode: nul(f.fromPincode), fromStateCode: f.fromStateCode, actFromStateCode: f.actFromStateCode,
    toGstin: nul(f.toGstin.toUpperCase()), toName: f.toName.trim(), toAddress1: nul(f.toAddress1), toAddress2: nul(f.toAddress2),
    toPlace: nul(f.toPlace), toPincode: nul(f.toPincode), toStateCode: f.toStateCode, actToStateCode: f.actToStateCode,
    partyId: f.partyId,
    taxableValue: r2(f.taxableValue), cgst: r2(f.cgst), sgst: r2(f.sgst), igst: r2(f.igst), cess: r2(f.cess),
    otherValue: r2(f.otherValue), totalValue: r2(f.totalValue), mainHsn: mainHsnOf(f.items),
    transMode: f.transMode || null, vehicleNo: nul(normalizeVehicleNo(f.vehicleNo)), vehicleType: f.vehicleType,
    transporterId: nul(f.transporterId.toUpperCase()), transporterName: nul(f.transporterName), transDocNo: nul(f.transDocNo), transDocDate,
    distanceKm: f.distanceKm || null, notes: nul(f.notes),
  };
}

function itemRows(items: EwbFormItem[]) {
  return items.map((it, i) => ({
    sequence: i + 1, itemId: it.itemId, productName: it.productName.trim() || "-", description: it.description.trim() || null,
    hsnCode: it.hsnCode.trim() || null, qty: r3(it.qty), uom: it.uom.trim() || null, taxableValue: r2(it.taxableValue),
    cgstRate: it.cgstRate, sgstRate: it.sgstRate, igstRate: it.igstRate, cessRate: it.cessRate,
  }));
}

async function assertNoActiveDuplicate(f: DupKey, selfId: number | null, db: DbClient) {
  const notSelf = selfId ? { id: { not: selfId } } : {};
  if (f.refType !== "OTHER" && f.refId) {
    const dup = await db.ewayBill.findFirst({
      where: { refType: f.refType as EwbRefTypeKey, refId: f.refId, status: { in: [...ACTIVE_STATUSES] }, ...notSelf },
      select: { number: true, status: true },
    });
    if (dup) throw new HttpError(`This ${SOURCE_NOUN[f.refType as EwbRefTypeKey]} already has e-way bill ${dup.number} (${dup.status === "DRAFT" ? "draft" : "generated"}); open it instead of creating another`, 409);
  }
  const same = await db.ewayBill.findFirst({
    where: { ...sameDocWhere(f), status: { in: [...ACTIVE_STATUSES] }, ...notSelf },
    select: { number: true },
  });
  if (same) throw new HttpError(`E-way bill ${same.number} already covers ${f.docType} ${f.docNo.trim()} of this consignor; the portal allows one e-way bill per document`, 409);
  await assertNoOverlap(f, selfId, db);
}

/** One bill per movement of goods: refuses a whole-invoice bill next to bills on its dispatch lots, and the reverse. */
async function assertNoOverlap(f: { refType: string; refId: number | null }, selfId: number | null, db: DbClient) {
  const hit = await overlappingBill(f, selfId, db);
  if (!hit) return;
  const state = hit.status === "DRAFT" ? "draft" : "generated";
  throw new HttpError(f.refType === "INVOICE"
    ? `Goods of this invoice already move on ${hit.via} under e-way bill ${hit.number} (${state}): each dispatch lot has its own e-way bill, so the invoice cannot get another one for the same goods`
    : `E-way bill ${hit.number} (${state}) already covers the whole ${hit.via}, including the goods on this dispatch; delete or cancel it before preparing e-way bills per dispatch lot`, 409);
}

async function assertItemsExist(items: EwbFormItem[], db: DbClient) {
  const ids = [...new Set(items.map((i) => i.itemId).filter((x): x is number => Boolean(x)))];
  if (!ids.length) return;
  const found = await db.item.findMany({ where: { id: { in: ids } }, select: { id: true } });
  const have = new Set(found.map((f) => f.id));
  const missing = ids.filter((i) => !have.has(i));
  if (missing.length) throw new HttpError(`Item #${missing[0]} not found`, 422);
}

/**
 * Canonical data from the source document, then (on update) the draft's stored edits, then the input:
 * a partial PUT keeps the fields it does not mention.
 */
async function resolveInput(
  input: EwbInput, user: SessionUser, db: DbClient,
  fixedRef?: { refType: EwbRefTypeKey; refId: number | null; stored?: EwbInput },
) {
  const refType = fixedRef?.refType ?? input.refType ?? "OTHER";
  const refId = fixedRef ? fixedRef.refId : input.refId ?? null;
  const partyId = input.partyId !== undefined ? input.partyId : fixedRef?.stored?.partyId ?? null;
  const prefill = await buildPrefill(refType, refType === "OTHER" ? null : refId, user, { db, partyId: refType === "OTHER" ? partyId ?? null : null });
  const base = fixedRef?.stored ? applyInput(prefill.data, fixedRef.stored, prefill.locks) : prefill.data;
  const data = applyInput(base, input, prefill.locks);
  if (refType === "OTHER" && data.partyId) {
    const p = await db.party.findUnique({ where: { id: data.partyId }, select: { id: true } });
    if (!p) throw new HttpError("Party not found", 422);
  }
  await assertItemsExist(data.items, db);
  return { data, prefill };
}

export async function createEwayBill(body: Record<string, unknown>, user: SessionUser) {
  const input = parseBody(ewbSchema, body);
  const created = await prisma.$transaction(async (tx) => {
    const { data, prefill } = await resolveInput(input, user, tx);
    await assertNoActiveDuplicate(data, null, tx);
    const number = await nextNumber("EWB", tx);
    const row = await tx.ewayBill.create({
      data: { number, ...dbFields(data, prefill.ref.no), createdById: user.id, items: { create: itemRows(data.items) } },
      select: { id: true, number: true },
    });
    await audit(user.email, "CREATE", ENTITY, row.id, tx);
    return row;
  });
  return ok(created, 201);
}

export async function updateEwayBill(id: number, body: Record<string, unknown>, user: SessionUser) {
  const input = parseBody(ewbSchema, body);
  const updated = await prisma.$transaction(async (tx) => {
    const row = await loadEwayBill(id, tx);
    if (!row) throw new HttpError("E-way bill not found", 404);
    if (row.status !== "DRAFT") throw new HttpError(`Only a draft can be edited; ${row.number} is ${row.status === "GENERATED" ? "generated" : "cancelled"}`, 409);
    const { data, prefill } = await resolveInput(input, user, tx, { refType: row.refType, refId: row.refId, stored: storedEdits(row) });
    await assertNoActiveDuplicate(data, id, tx);
    await tx.ewayBillItem.deleteMany({ where: { ewbId: id } });
    await tx.ewayBill.update({ where: { id }, data: { ...dbFields(data, prefill.ref.no), items: { create: itemRows(data.items) } } });
    await audit(user.email, "UPDATE", ENTITY, id, tx);
    return { id, number: row.number };
  });
  return ok(updated);
}

export async function deleteEwayBill(id: number, user: SessionUser) {
  await prisma.$transaction(async (tx) => {
    const row = await tx.ewayBill.findUnique({ where: { id }, select: { number: true, status: true } });
    if (!row) throw new HttpError("E-way bill not found", 404);
    if (row.status !== "DRAFT") {
      throw new HttpError(row.status === "GENERATED"
        ? `${row.number} is generated and cannot be deleted; cancel it (within ${CANCEL_WINDOW_HOURS} hours of generation) instead`
        : `${row.number} is cancelled and kept for the record`, 409);
    }
    await tx.ewayBill.delete({ where: { id } });
    await audit(user.email, "DELETE", ENTITY, id, tx);
  });
  return ok({ id, deleted: true });
}

/* ───────── source documents ───────── */

async function assertSourceUsable(row: { refType: string; refId: number | null }, db: DbClient) {
  if (!row.refId) return;
  if (row.refType === "INVOICE") {
    const inv = await db.salesInvoice.findUnique({ where: { id: row.refId }, select: { number: true, status: true } });
    if (!inv) throw new HttpError("The source invoice no longer exists", 422);
    if (inv.status === "CANCELLED") throw new HttpError(`Invoice ${inv.number} is cancelled`, 422);
    if (inv.status === "DRAFT") throw new HttpError(`Invoice ${inv.number} is not issued`, 422);
  } else if (row.refType === "DISPATCH") {
    const d = await db.dispatchChallan.findUnique({ where: { id: row.refId }, select: { number: true, status: true } });
    if (!d) throw new HttpError("The source dispatch no longer exists", 422);
    if (d.status === "CANCELLED") throw new HttpError(`Dispatch ${d.number} is cancelled`, 422);
  } else if (row.refType === "DLC") {
    const c = await db.deliveryChallan.findUnique({ where: { id: row.refId }, select: { number: true, status: true } });
    if (!c) throw new HttpError("The source delivery challan no longer exists", 422);
    if (c.status === "CANCELLED") throw new HttpError(`Delivery challan ${c.number} is cancelled`, 422);
    // a draft challan can still be edited, which would leave the live e-way bill describing other goods
    if (c.status === "DRAFT") throw new HttpError(`Issue delivery challan ${c.number} before recording its e-way bill: a draft challan can still be edited`, 422);
  }
}

/**
 * Keeps the e-way bill number on the dispatch / delivery challan in step: set on generation (when
 * empty or the same number), cleared on cancellation (when it still shows this number).
 */
async function syncSourceEwbNo(
  row: { refType: string; refId: number | null }, set: string | null, clear: string | null, db: DbClient, userEmail: string,
) {
  if (!row.refId) return;
  const next = (current: string | null) => {
    const cur = normalizeEwbNo(current);
    if (set && (!cur || cur === set)) return current === set ? undefined : set;
    if (clear && cur === clear) return null;
    return undefined;
  };
  if (row.refType === "DLC") {
    const c = await db.deliveryChallan.findUnique({ where: { id: row.refId }, select: { ewayBillNo: true } });
    const v = c ? next(c.ewayBillNo) : undefined;
    if (v !== undefined) {
      await db.deliveryChallan.update({ where: { id: row.refId }, data: { ewayBillNo: v } });
      await audit(userEmail, "EWAY_BILL_NO", "DeliveryChallan", row.refId, db);
    }
    return;
  }
  const dispatches = row.refType === "DISPATCH"
    ? await db.dispatchChallan.findMany({ where: { id: row.refId }, select: { id: true, ewayBillNo: true } })
    : row.refType === "INVOICE"
      ? await db.dispatchChallan.findMany({ where: { invoiceId: row.refId, status: { not: "CANCELLED" } }, select: { id: true, ewayBillNo: true } })
      : [];
  for (const d of dispatches) {
    const v = next(d.ewayBillNo);
    if (v === undefined) continue;
    await db.dispatchChallan.update({ where: { id: d.id }, data: { ewayBillNo: v } });
    await audit(userEmail, "EWAY_BILL_NO", "DispatchChallan", d.id, db);
  }
}

/* ───────── generate / cancel / vehicle / extend ───────── */

function atOrNow(raw: string | undefined, now: Date, label: string): Date {
  if (!raw) return now;
  const at = parseIstDateTime(raw);
  if (!at) throw new HttpError(`Enter a valid ${label} date and time`, 422);
  if (at.getTime() > now.getTime() + CLOCK_SKEW_MS) throw new HttpError(`The ${label} time cannot be in the future`, 422);
  return at;
}

/** Part-B history is a timeline: a new entry (vehicle change or extension) cannot predate the last one. */
async function assertAfterLastPartB(ewbId: number, at: Date, label: string, db: DbClient) {
  const last = await db.ewayBillVehicleUpdate.findFirst({ where: { ewbId }, orderBy: [{ date: "desc" }, { id: "desc" }], select: { date: true } });
  if (last && at.getTime() < last.date.getTime()) {
    throw new HttpError(`The ${label} time is before the last Part-B entry (${fmtDateTime(last.date)})`, 422);
  }
}

export async function generateEwayBill(id: number, body: Record<string, unknown>, user: SessionUser) {
  const input = parseBody(generateSchema, body);
  const now = new Date();
  const ewbNo = normalizeEwbNo(input.ewbNo);
  if (!EWB_NO_REGEX.test(ewbNo)) throw new HttpError("Enter the 12-digit e-way bill number shown by the portal", 422);
  const at = atOrNow(input.ewbDate, now, "generation");
  const thresholds = thresholdsFromEnv();
  const result = await prisma.$transaction(async (tx) => {
    const row = await tx.ewayBill.findUnique({ where: { id }, include: { items: { orderBy: { sequence: "asc" } } } });
    if (!row) throw new HttpError("E-way bill not found", 404);
    if (row.status === "GENERATED") throw new HttpError(`${row.number} is already generated (e-way bill no. ${row.ewbNo})`, 409);
    if (row.status === "CANCELLED") throw new HttpError(`${row.number} is cancelled; prepare a new e-way bill for the document`, 409);
    if (at.getTime() < istDayStart(istDay(row.docDate)).getTime()) throw new HttpError("The generation time cannot be before the document date", 422);
    await assertSourceUsable(row, tx);
    const drift = await sourceDrift(row, tx);
    if (drift.length) throw new HttpError(drift[0], 409);
    const distanceKm = input.distanceKm ?? row.distanceKm;
    const company = await tx.company.findFirst();
    const doc = asEwbDoc({ ...row, distanceKm });
    const check = validateEwb(doc, { now, thresholds, ownGstin: company?.gstin });
    if (check.errors.length) throw new HttpError(issueSummary(check, "generating"), 422);
    const taken = await tx.ewayBill.findFirst({ where: { ewbNo, id: { not: id } }, select: { number: true } });
    if (taken) throw new HttpError(`E-way bill no. ${ewbNo} is already recorded on ${taken.number}`, 409);
    await assertNoActiveDuplicate(row, id, tx);
    const validUntil = check.partB ? validUntilFrom(at, distanceKm, { vehicleType: row.vehicleType, transMode: row.transMode }) : null;
    await tx.ewayBill.update({ where: { id }, data: { status: "GENERATED", ewbNo, ewbDate: at, validUntil, distanceKm } });
    if (check.partB) {
      await tx.ewayBillVehicleUpdate.create({
        data: {
          ewbId: id, date: at, vehicleNo: row.vehicleNo ?? "", transMode: row.transMode, fromPlace: row.fromPlace,
          fromStateCode: row.actFromStateCode ?? row.fromStateCode, reason: "FIRST_TIME", remarks: "Part-B entered at generation",
          transDocNo: row.transDocNo, transDocDate: row.transDocDate, createdById: user.id,
        },
      });
    }
    await syncSourceEwbNo(row, ewbNo, null, tx, user.email);
    await audit(user.email, "GENERATE", ENTITY, id, tx);
    return { validUntil, warnings: check.warnings, requirement: check.requirement };
  });
  return ok({ id, status: "GENERATED", ewbNo, ewbDate: at, ...result });
}

export async function cancelEwayBill(id: number, body: Record<string, unknown>, user: SessionUser) {
  const input = parseBody(cancelSchema, body);
  const now = new Date();
  if (!input.reason) throw new HttpError("Select the reason for cancellation", 422);
  if (input.reason === "OTHERS" && !input.remarks) throw new HttpError("Describe the reason in the remarks", 422);
  const at = atOrNow(input.cancelledAt, now, "cancellation");
  await prisma.$transaction(async (tx) => {
    const row = await tx.ewayBill.findUnique({ where: { id }, select: { id: true, number: true, status: true, ewbNo: true, ewbDate: true, refType: true, refId: true } });
    if (!row) throw new HttpError("E-way bill not found", 404);
    if (row.status === "DRAFT") throw new HttpError(`${row.number} is a draft: delete it instead of cancelling`, 409);
    if (row.status === "CANCELLED") throw new HttpError(`${row.number} is already cancelled`, 409);
    const blocker = cancelBlocker(row.ewbDate, at);
    if (blocker) throw new HttpError(blocker, 422);
    await tx.ewayBill.update({
      where: { id },
      data: { status: "CANCELLED", cancelReason: input.reason, cancelRemarks: input.remarks || null, cancelledAt: at },
    });
    await syncSourceEwbNo(row, null, row.ewbNo, tx, user.email);
    await audit(user.email, "CANCEL", ENTITY, id, tx);
  });
  return ok({ id, status: "CANCELLED", cancelledAt: at });
}

export async function updateEwbVehicle(id: number, body: Record<string, unknown>, user: SessionUser) {
  const input = parseBody(vehicleSchema, body);
  const now = new Date();
  const at = atOrNow(input.date, now, "update");
  const result = await prisma.$transaction(async (tx) => {
    const row = await tx.ewayBill.findUnique({ where: { id } });
    if (!row) throw new HttpError("E-way bill not found", 404);
    if (row.status !== "GENERATED") throw new HttpError(`Part-B can be updated only on a generated e-way bill; ${row.number} is ${row.status === "DRAFT" ? "a draft (edit it instead)" : "cancelled"}`, 409);
    if (row.ewbDate && at.getTime() < row.ewbDate.getTime()) throw new HttpError("The update time is before the e-way bill was generated", 422);
    await assertAfterLastPartB(id, at, "update", tx);
    if (row.validUntil && at.getTime() > row.validUntil.getTime()) {
      throw new HttpError(`${row.number} expired on ${fmtDateTime(row.validUntil)}; extend its validity (up to 8 hours after expiry) instead`, 422);
    }
    const first = !row.validUntil;
    const mode = input.transMode ?? row.transMode ?? "ROAD";
    const vehicleNo = normalizeVehicleNo(input.vehicleNo);
    const transDocNo = (input.transDocNo ?? "").trim();
    if (mode === "ROAD") {
      const v = vehicleNoError(vehicleNo);
      if (v) throw new HttpError(v, 422);
    } else {
      if (!transDocNo) throw new HttpError("Enter the transport document number (RR / airway bill / bill of lading)", 422);
      if (!input.transDocDate) throw new HttpError("Enter the transport document date", 422);
      if (vehicleNo) { const v = vehicleNoError(vehicleNo); if (v) throw new HttpError(v, 422); }
    }
    if (transDocNo && !/^[A-Za-z0-9/-]{1,15}$/.test(transDocNo)) throw new HttpError("Transport document number: up to 15 letters, digits, / or -", 422);
    const transDocDate = input.transDocDate ? parseDay(input.transDocDate) : null;
    if (input.transDocDate && !transDocDate) throw new HttpError("Enter a valid transport document date", 422);
    if (transDocDate && istDay(transDocDate) > istDay(now)) throw new HttpError("The transport document date cannot be in the future", 422);
    if (transDocDate && istDay(transDocDate) < istDay(row.docDate)) throw new HttpError("The transport document date cannot be before the document date", 422);
    let reason = input.reason ?? null;
    if (first) reason = "FIRST_TIME";
    else {
      if (!reason || reason === "FIRST_TIME") throw new HttpError("Select why the vehicle changes (break down, transhipment or others)", 422);
      if (!input.remarks) throw new HttpError("Enter remarks for the vehicle change", 422);
      if (mode === "ROAD" && vehicleNo && vehicleNo === normalizeVehicleNo(row.vehicleNo) && (row.transMode ?? "ROAD") === "ROAD") {
        throw new HttpError(`${vehicleNo} is already the vehicle on this e-way bill`, 422);
      }
    }
    const fromPlace = (input.fromPlace || (first ? row.fromPlace ?? "" : "")).trim();
    const fromStateCode = input.fromStateCode ?? (first ? row.actFromStateCode ?? row.fromStateCode : null);
    if (!fromPlace) throw new HttpError("Enter the place where the vehicle changes", 422);
    if (!fromStateCode) throw new HttpError("Select the state where the vehicle changes", 422);
    const validUntil = first ? validUntilFrom(at, row.distanceKm, { vehicleType: row.vehicleType, transMode: mode }) : row.validUntil;
    await tx.ewayBill.update({
      where: { id },
      data: {
        transMode: mode, vehicleNo: vehicleNo || null, validUntil,
        ...(transDocNo ? { transDocNo, transDocDate } : {}),
      },
    });
    await tx.ewayBillVehicleUpdate.create({
      data: {
        ewbId: id, date: at, vehicleNo, transMode: mode, fromPlace, fromStateCode, reason: reason ?? "OTHERS",
        remarks: input.remarks || (first ? "Part-B entered" : null), transDocNo: transDocNo || null, transDocDate, createdById: user.id,
      },
    });
    await audit(user.email, "UPDATE_VEHICLE", ENTITY, id, tx);
    return { validUntil, first };
  });
  return ok({ id, ...result });
}

/** Remarks prefix that marks an extension row in the Part-B history. */
export const EXTENSION_MARK = "Validity extension";

export async function extendEwayBill(id: number, body: Record<string, unknown>, user: SessionUser) {
  const input = parseBody(extendSchema, body);
  const now = new Date();
  const at = atOrNow(input.extendedAt, now, "extension");
  if (!input.remainingKm) throw new HttpError("Enter the remaining distance in km", 422);
  if (!input.reason) throw new HttpError("Select the reason for the extension", 422);
  if (!input.remarks) throw new HttpError("Enter remarks for the extension", 422);
  const status = input.consignmentStatus ?? "IN_MOVEMENT";
  const fromPlace = (input.fromPlace ?? "").trim();
  if (!fromPlace) throw new HttpError("Enter the current place of the goods", 422);
  if (!input.fromStateCode) throw new HttpError("Select the current state of the goods", 422);
  if (!input.fromPincode || !PIN_REGEX.test(input.fromPincode)) throw new HttpError("Enter the 6-digit PIN code of the current place", 422);
  const transDocNo = (input.transDocNo ?? "").trim();
  if (transDocNo && !TRANS_DOC_NO_REGEX.test(transDocNo)) throw new HttpError("Transport document number: up to 15 letters, digits, / or -", 422);
  const transDocDate = input.transDocDate ? parseDay(input.transDocDate) : null;
  if (input.transDocDate && !transDocDate) throw new HttpError("Enter a valid transport document date", 422);
  if (transDocDate && istDay(transDocDate) > istDay(now)) throw new HttpError("The transport document date cannot be in the future", 422);
  if (transDocNo && !transDocDate) throw new HttpError("Enter the date of the transport document", 422);
  const result = await prisma.$transaction(async (tx) => {
    const row = await tx.ewayBill.findUnique({ where: { id } });
    if (!row) throw new HttpError("E-way bill not found", 404);
    if (row.status !== "GENERATED") throw new HttpError(`Only a generated e-way bill can be extended; ${row.number} is ${row.status === "DRAFT" ? "a draft" : "cancelled"}`, 409);
    const blocker = extensionBlocker(row.validUntil, at);
    if (blocker) throw new HttpError(blocker, 422);
    await assertAfterLastPartB(id, at, "extension", tx);
    if (transDocDate && istDay(transDocDate) < istDay(row.docDate)) throw new HttpError("The transport document date cannot be before the document date", 422);
    if (row.distanceKm && input.remainingKm! > row.distanceKm) {
      throw new HttpError(`The remaining distance (${input.remainingKm} km) cannot exceed the e-way bill distance (${row.distanceKm} km)`, 422);
    }
    if (row.ewbDate && at.getTime() > maxValidUntil(row.ewbDate).getTime()) {
      throw new HttpError("Validity cannot be extended beyond 360 days from generation", 422);
    }
    const mode = input.transMode ?? row.transMode ?? "ROAD";
    let vehicleNo = normalizeVehicleNo(row.vehicleNo);
    if (status === "IN_MOVEMENT") {
      if (mode === "ROAD") {
        const v = vehicleNoError(input.vehicleNo || row.vehicleNo);
        if (v) throw new HttpError(v, 422);
        vehicleNo = normalizeVehicleNo(input.vehicleNo || row.vehicleNo);
      } else if (!(transDocNo || row.transDocNo)) {
        throw new HttpError("Enter the transport document number for the goods in movement", 422);
      }
    } else if (!input.transitAddress) {
      throw new HttpError("Enter the address where the goods are held in transit", 422);
    }
    const validUntil = extendedValidUntil(at, input.remainingKm!, { vehicleType: row.vehicleType, transMode: mode }, row.ewbDate);
    if (row.validUntil && validUntil.getTime() <= row.validUntil.getTime()) {
      throw new HttpError("The e-way bill already has the longest validity the portal allows", 422);
    }
    const count = row.extensionCount + 1;
    const reasonLabel = optLabel(EWB_EXTENSION_REASONS, input.reason);
    const remarks = `${EXTENSION_MARK} ${count}: ${reasonLabel}, ${input.remainingKm} km remaining, ${status === "IN_TRANSIT" ? `in transit at ${input.transitAddress}` : "in movement"}. ${input.remarks}`.slice(0, 500);
    await tx.ewayBill.update({
      where: { id },
      data: {
        validUntil, extensionCount: count, transMode: mode,
        ...(status === "IN_MOVEMENT" && vehicleNo ? { vehicleNo } : {}),
        ...(transDocNo ? { transDocNo, transDocDate } : {}),
      },
    });
    await tx.ewayBillVehicleUpdate.create({
      data: {
        ewbId: id, date: at, vehicleNo: status === "IN_MOVEMENT" ? vehicleNo : "", transMode: mode, fromPlace: `${fromPlace} ${input.fromPincode}`.trim(),
        fromStateCode: input.fromStateCode, reason: input.reason === "TRANSHIPMENT" ? "TRANSHIPMENT" : "OTHERS",
        remarks, transDocNo: transDocNo || null, transDocDate, createdById: user.id,
      },
    });
    await audit(user.email, "EXTEND", ENTITY, id, tx);
    return { validUntil, extensionCount: count };
  });
  return ok({ id, ...result });
}

/* ───────── portal JSON ───────── */

function jsonAttachment(payload: unknown, fileName: string): Response {
  return new NextResponse(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${fileName}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

const capitalised = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Differences between a sourced draft and its source document as it stands now. A draft copies the
 * document, parties, items, quantities and (when locked) values; when the source is edited afterwards,
 * the draft must be saved again before it goes to the portal. Empty when nothing changed.
 */
export async function sourceDrift(row: Omit<EwbRow, "vehicleUpdates">, db: DbClient = prisma): Promise<string[]> {
  if (row.status !== "DRAFT" || row.refType === "OTHER" || !row.refId) return [];
  const company = await db.company.findFirst();
  if (!company) return [];
  let built: Built;
  try {
    built = row.refType === "INVOICE" ? await buildFromInvoice(row.refId, company, db)
      : row.refType === "DISPATCH" ? await buildFromDispatch(row.refId, company, db)
        : await buildFromDlc(row.refId, company, db);
  } catch (err) {
    if (err instanceof HttpError) return [err.message];
    throw err;
  }
  const src = built.data;
  const locks = built.locks;
  const diffs: string[] = [];
  if (src.docType !== row.docType || src.docNo !== row.docNo) diffs.push(`document ${row.docType} ${row.docNo} is now ${src.docType} ${src.docNo}`);
  else if (src.docDate !== istDay(row.docDate)) diffs.push(`document date is now ${fmtDate(src.docDate)}`);
  if ((src.partyId ?? null) !== (row.partyId ?? null)) diffs.push("party");
  if (locks.toGstin && src.toGstin !== (row.toGstin ?? "")) diffs.push(`recipient GSTIN is now ${src.toGstin}`);
  if (locks.toStateCode && src.toStateCode !== row.toStateCode) diffs.push("recipient state");
  if (locks.fromGstin && src.fromGstin !== (row.fromGstin ?? "")) diffs.push("consignor GSTIN");
  if (src.items.length !== row.items.length) diffs.push(`${row.items.length} item${row.items.length === 1 ? "" : "s"} on the draft, ${src.items.length} now`);
  else if (src.items.some((it, i) => {
    const s = row.items[i];
    return (it.itemId ?? null) !== (s.itemId ?? null) || Math.abs(it.qty - Number(s.qty)) > 0.0005 || Boolean(it.hsnCode && it.hsnCode !== (s.hsnCode ?? ""));
  })) diffs.push("items or quantities");
  if (locks.values && (Math.abs(src.totalValue - Number(row.totalValue)) > 0.005 || Math.abs(src.taxableValue - Number(row.taxableValue)) > 0.005)) {
    diffs.push(`value ${fmtMoney(Number(row.totalValue))} is now ${fmtMoney(src.totalValue)}`);
  }
  if (!diffs.length) return [];
  return [`${capitalised(SOURCE_NOUN[row.refType])} ${built.no} changed after this draft was saved (${diffs.join("; ")}): open the draft and save it again to take the current details`];
}

async function sourceStatus(refType: string, refId: number | null, db: DbClient): Promise<{ no: string; status: string } | null> {
  if (!refId) return null;
  const r = refType === "INVOICE" ? await db.salesInvoice.findUnique({ where: { id: refId }, select: { number: true, status: true } })
    : refType === "DISPATCH" ? await db.dispatchChallan.findUnique({ where: { id: refId }, select: { number: true, status: true } })
      : refType === "DLC" ? await db.deliveryChallan.findUnique({ where: { id: refId }, select: { number: true, status: true } })
        : null;
  return r ? { no: r.number, status: r.status } : null;
}

/** A live bill whose source document was cancelled afterwards: the portal bill must be cancelled too. */
async function cancelledSourceWarning(row: Pick<EwbRow, "refType" | "refId" | "ewbNo" | "ewbDate">, db: DbClient, now: Date): Promise<string | null> {
  const src = await sourceStatus(row.refType, row.refId, db);
  if (src?.status !== "CANCELLED") return null;
  const noun = SOURCE_NOUN[row.refType];
  return row.ewbDate && !cancelBlocker(row.ewbDate, now)
    ? `${capitalised(noun)} ${src.no} is cancelled but e-way bill no. ${row.ewbNo} is live: cancel it on the portal (possible until ${fmtDateTime(cancelDeadline(row.ewbDate))}) and record the cancellation here`
    : `${capitalised(noun)} ${src.no} is cancelled; the portal's ${CANCEL_WINDOW_HOURS}-hour window to cancel e-way bill no. ${row.ewbNo} has closed, so keep the cancelled ${noun} on record with it`;
}

/** Validation for one stored bill (detail page, ?check=1): the portal rules, plus drift from the source for drafts. */
export async function checkEwayBill(row: EwbRow, db: DbClient = prisma, now = new Date()): Promise<EwbCheck> {
  const company = await db.company.findFirst({ select: { gstin: true } });
  const check = validateEwb(asEwbDoc(row), { now, thresholds: thresholdsFromEnv(), ownGstin: company?.gstin });
  if (row.status === "DRAFT") {
    for (const message of await sourceDrift(row, db)) check.errors.unshift({ field: "source", message });
  } else if (row.status === "GENERATED") {
    const warning = await cancelledSourceWarning(row, db, now);
    if (warning) check.warnings.unshift({ field: "source", message: warning });
  }
  return check;
}

export async function ewayBillJson(id: number, check: boolean, user: SessionUser) {
  const row = await loadEwayBill(id);
  if (!row) throw new HttpError("E-way bill not found", 404);
  const result = await checkEwayBill(row);
  if (check) {
    return ok({
      id, number: row.number, valid: result.errors.length === 0, errors: result.errors, warnings: result.warnings,
      requirement: result.requirement, partB: result.partB, note: PORTAL_SCHEMA_NOTE,
    });
  }
  if (row.status === "CANCELLED") {
    throw new HttpError(`${row.number} is cancelled: uploading its JSON again would generate a new e-way bill that this record does not track. Prepare a new e-way bill for the document instead`, 409);
  }
  if (result.errors.length) throw new HttpError(issueSummary(result, "downloading the portal JSON"), 422);
  const payload = buildNicJson([asEwbDoc(row)]);
  await audit(user.email, "EXPORT", ENTITY, id);
  return jsonAttachment(payload, jsonFileName(`ewaybill-${row.number}`));
}

export const BULK_EXPORT_LIMIT = 100;

export async function exportEwayBills(rawIds: string | null, user: SessionUser) {
  const parts = String(rawIds ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = parts.find((s) => !/^\d{1,15}$/.test(s) || posInt(s) === null);
  if (bad) throw new HttpError(`"${bad.slice(0, 20)}" is not an e-way bill id; list ids as ?ids=1,2,3`, 400);
  const ids = [...new Set(parts.map((s) => posInt(s)!))];
  if (!ids.length) throw new HttpError("Choose the e-way bills to export (?ids=1,2,3)", 400);
  if (ids.length > BULK_EXPORT_LIMIT) throw new HttpError(`Export at most ${BULK_EXPORT_LIMIT} e-way bills per file`, 422);
  const rows = await prisma.ewayBill.findMany({ where: { id: { in: ids } }, include: ewbInclude });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.filter((i) => !byId.has(i));
  if (missing.length) throw new HttpError(`E-way bill #${missing[0]} not found`, 404);
  const notDraft = rows.filter((r) => r.status !== "DRAFT");
  if (notDraft.length) {
    throw new HttpError(`Only drafts go into a bulk-generation file: ${notDraft.map((r) => `${r.number} is ${r.status === "GENERATED" ? "generated" : "cancelled"}`).join(", ")}`, 409);
  }
  const company = await prisma.company.findFirst({ select: { gstin: true } });
  const now = new Date();
  const thresholds = thresholdsFromEnv();
  const ordered = ids.map((i) => byId.get(i)!);
  const failures: string[] = [];
  for (const r of ordered) {
    const c = validateEwb(asEwbDoc(r), { now, thresholds, ownGstin: company?.gstin });
    const errors = [...(await sourceDrift(r)), ...c.errors.map((e) => e.message)];
    if (errors.length) failures.push(`${r.number}: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more)` : ""}`);
  }
  if (failures.length) {
    throw new HttpError(`${failures.length} of ${ordered.length} e-way bills need fixing before export: ${failures.slice(0, 5).join("; ")}`, 422);
  }
  const payload = buildNicJson(ordered.map((r) => asEwbDoc(r)));
  await prisma.$transaction(async (tx) => {
    for (const r of ordered) await audit(user.email, "EXPORT", ENTITY, r.id, tx);
  });
  const stamp = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  return jsonAttachment(payload, jsonFileName(`ewaybills-${stamp}-${ordered.length}`));
}

/* ───────── lists, attention and panels ───────── */

export type EwbListRow = {
  id: number; number: string; refType: string; refLabel: string; refNo: string; docLabel: string; docNo: string; docDate: string;
  toName: string; toPlace: string; value: number; ewbNo: string; ewbDate: string; validUntil: string; validUntilText: string;
  display: EwbDisplayStatus; statusLabel: string; vehicleNo: string; distanceKm: number | null; reason: string; transMode: string;
  extensionCount: number;
};

export async function ewbListRows(now = new Date(), db: DbClient = prisma, where: Prisma.EwayBillWhereInput = {}): Promise<EwbListRow[]> {
  const rows = await db.ewayBill.findMany({ where, orderBy: [{ id: "desc" }], take: 2000 });
  return rows.map((r) => {
    const display = ewbDisplayStatus(r, now);
    return {
      id: r.id, number: r.number, refType: r.refType, refLabel: optLabel(EWB_REF_TYPES, r.refType), refNo: r.refNo ?? "",
      docLabel: `${r.docType} ${r.docNo}`, docNo: r.docNo, docDate: r.docDate.toISOString(),
      toName: r.toName, toPlace: [r.toPlace, r.toPincode].filter(Boolean).join(" "), value: Number(r.totalValue),
      ewbNo: r.ewbNo ?? "", ewbDate: r.ewbDate?.toISOString() ?? "", validUntil: r.validUntil?.toISOString() ?? "",
      validUntilText: r.validUntil ? fmtDateTime(r.validUntil) : r.status === "GENERATED" ? "Part-B pending" : "-",
      display, statusLabel: EWB_DISPLAY[display].label, vehicleNo: r.vehicleNo ?? "", distanceKm: r.distanceKm,
      reason: optLabel(EWB_SUB_SUPPLY_TYPES, r.subSupplyType), transMode: r.transMode ?? "", extensionCount: r.extensionCount,
    };
  });
}

export type EwbAttentionRow = { id: number; number: string; ewbNo: string; docLabel: string; toName: string; validUntil: string; note: string };
export type EwbMissingDoc = {
  key: string; refType: EwbRefTypeKey; refId: number; no: string; date: string; partyName: string; value: number;
  reason: string; draftId: number | null; draftNumber: string | null; href: string;
};
export type EwbAttention = {
  expiring: EwbAttentionRow[];
  expiredInTransit: EwbAttentionRow[];
  /** Newest first, at most MISSING_LIST_LIMIT rows; counts.missing is the full number. */
  missing: EwbMissingDoc[];
  counts: { draft: number; active: number; partBPending: number; expired: number; cancelled: number; missing: number };
  thresholds: EwbThresholds;
};
export const MISSING_LIST_LIMIT = 100;

type ShipStateParty = { stateCode: number | null; shipSameAsBilling?: boolean | null; shipStateCode?: number | null };
/** State the goods go to: the party's ship-to state when it ships elsewhere, else its billing state. */
const shipState = (p: ShipStateParty) => (p.shipSameAsBilling === false && p.shipStateCode ? p.shipStateCode : p.stateCode);
const partyShipSelect = { name: true, stateCode: true, shipSameAsBilling: true, shipStateCode: true } as const;
const goodsMoved = (status: string) => status === "DISPATCHED" || status === "DELIVERED";
const isLive = (r: { status: string }) => r.status === "DRAFT" || r.status === "GENERATED";

export async function ewbAttention(now = new Date(), db: DbClient = prisma, thresholds: EwbThresholds = thresholdsFromEnv()): Promise<EwbAttention> {
  const in24h = new Date(now.getTime() + 24 * 3_600_000);
  const since30 = new Date(now.getTime() - 30 * 86_400_000);
  const sinceDay = new Date(`${addDays(todayISO(now), -30)}T00:00:00.000Z`);
  const [company, draft, active, partBPending, expired, cancelled, expiringRows, expiredRows] = await Promise.all([
    db.company.findFirst({ select: { stateCode: true } }),
    db.ewayBill.count({ where: { status: "DRAFT" } }),
    db.ewayBill.count({ where: { status: "GENERATED", validUntil: { gte: now } } }),
    db.ewayBill.count({ where: { status: "GENERATED", validUntil: null } }),
    db.ewayBill.count({ where: { status: "GENERATED", validUntil: { lt: now } } }),
    db.ewayBill.count({ where: { status: "CANCELLED" } }),
    db.ewayBill.findMany({ where: { status: "GENERATED", validUntil: { gte: now, lte: in24h } }, orderBy: { validUntil: "asc" }, take: 50 }),
    db.ewayBill.findMany({ where: { status: "GENERATED", validUntil: { lt: now, gte: since30 } }, orderBy: { validUntil: "desc" }, take: 200 }),
  ]);
  const ourState = company?.stateCode ?? null;

  // where the goods of live bills are: the dispatch's status, or the dispatches of an invoice-level bill
  const liveRows = [...expiringRows, ...expiredRows];
  const dispatchIds = [...new Set(liveRows.filter((r) => r.refType === "DISPATCH" && r.refId).map((r) => r.refId!))];
  const invoiceIds = [...new Set(liveRows.filter((r) => r.refType === "INVOICE" && r.refId).map((r) => r.refId!))];
  const [dispatchRows, invoiceDispatches] = await Promise.all([
    dispatchIds.length ? db.dispatchChallan.findMany({ where: { id: { in: dispatchIds } }, select: { id: true, number: true, status: true } }) : [],
    invoiceIds.length ? db.dispatchChallan.findMany({ where: { invoiceId: { in: invoiceIds }, status: { not: "CANCELLED" } }, select: { invoiceId: true, number: true, status: true } }) : [],
  ]);
  const dispatchById = new Map(dispatchRows.map((d) => [d.id, d]));
  /** The goods are off the road: the dispatch is delivered (or cancelled), or every dispatch of the invoice is delivered. */
  const offRoad = (r: { refType: string; refId: number | null }) => {
    if (!r.refId) return false;
    if (r.refType === "DISPATCH") {
      const status = dispatchById.get(r.refId)?.status;
      return status === "DELIVERED" || status === "CANCELLED";
    }
    if (r.refType === "INVOICE") {
      const linked = invoiceDispatches.filter((d) => d.invoiceId === r.refId);
      return linked.length > 0 && linked.every((d) => d.status === "DELIVERED");
    }
    return false;
  };

  const expiring: EwbAttentionRow[] = expiringRows.filter((r) => !offRoad(r)).map((r) => ({
    id: r.id, number: r.number, ewbNo: r.ewbNo ?? "", docLabel: `${r.docType} ${r.docNo}`, toName: r.toName,
    validUntil: r.validUntil!.toISOString(),
    note: `Expires ${fmtDateTime(r.validUntil)}; extension opens 8 h before expiry${r.vehicleNo ? ` · ${r.vehicleNo}` : ""}`,
  }));

  // expired while the goods are still on the road
  const expiredInTransit: EwbAttentionRow[] = [];
  for (const r of expiredRows) {
    const ago = now.getTime() - r.validUntil!.getTime();
    let note: string | null = null;
    if (r.refType === "DISPATCH" && r.refId) {
      const d = dispatchById.get(r.refId);
      if (d?.status === "DISPATCHED") note = `Dispatch ${d.number} is not marked delivered`;
    } else if (r.refType === "INVOICE" && r.refId) {
      const linked = invoiceDispatches.filter((d) => d.invoiceId === r.refId);
      const moving = linked.find((d) => d.status === "DISPATCHED");
      if (moving) note = `Dispatch ${moving.number} is not marked delivered`;
      else if (!linked.length && ago <= UNTRACKED_TRANSIT_HOURS * 3_600_000) note = "Delivery is not tracked for this invoice";
    } else if (ago <= UNTRACKED_TRANSIT_HOURS * 3_600_000) {
      note = "Delivery is not tracked for this document";
    }
    if (note) {
      expiredInTransit.push({
        id: r.id, number: r.number, ewbNo: r.ewbNo ?? "", docLabel: `${r.docType} ${r.docNo}`, toName: r.toName,
        validUntil: r.validUntil!.toISOString(), note: `Expired ${fmtDateTime(r.validUntil)} · ${note}`,
      });
    }
  }

  // documents of the last 30 days that need an e-way bill and have none
  const [invoices, dispatches, challans] = await Promise.all([
    db.salesInvoice.findMany({
      where: { date: { gte: sinceDay }, status: { notIn: ["DRAFT", "CANCELLED"] } },
      select: { ...lotInvoiceSelect, date: true, party: { select: partyShipSelect }, deliveryChallans: { select: { id: true } } },
    }),
    db.dispatchChallan.findMany({
      where: { date: { gte: sinceDay }, status: { in: ["DISPATCHED", "DELIVERED"] } },
      select: { id: true, number: true, date: true, invoiceId: true, ewayBillNo: true, transactionId: true, party: { select: partyShipSelect }, ...estimateSelect },
    }),
    db.deliveryChallan.findMany({
      where: { date: { gte: sinceDay }, status: { notIn: ["DRAFT", "CANCELLED"] } },
      select: {
        id: true, number: true, date: true, purpose: true, ewayBillNo: true, shipToStateCode: true, totalValue: true,
        party: { select: { name: true, stateCode: true } }, lines: { select: { value: true, gstRate: true } },
      },
    }),
  ]);
  // the invoices of these dispatches, in one query (also those dated before the window)
  const invoiceById = new Map<number, LotInvoice & { id: number }>(invoices.map((i) => [i.id, i]));
  const older = [...new Set(dispatches.map((d) => d.invoiceId).filter((id): id is number => id !== null && !invoiceById.has(id)))];
  if (older.length) {
    for (const inv of await db.salesInvoice.findMany({ where: { id: { in: older } }, select: lotInvoiceSelect })) invoiceById.set(inv.id, inv);
  }
  const invoiceDispatchRows = invoices.length
    ? await db.dispatchChallan.findMany({
      where: { invoiceId: { in: invoices.map((i) => i.id) }, status: { not: "CANCELLED" } },
      select: { id: true, invoiceId: true, ewayBillNo: true, status: true, lines: { select: { itemId: true, qty: true } } },
    })
    : [];

  // live bills of these documents only
  const bills = await db.ewayBill.findMany({
    where: {
      status: { in: [...ACTIVE_STATUSES] },
      OR: [
        { refType: "INVOICE", refId: { in: [...invoiceById.keys()] } },
        { refType: "DISPATCH", refId: { in: [...new Set([...dispatches.map((d) => d.id), ...invoiceDispatchRows.map((d) => d.id)])] } },
        { refType: "DLC", refId: { in: challans.map((c) => c.id) } },
        { supplyType: "OUTWARD", docType: "INV", docNo: { in: [...invoiceById.values()].map((i) => i.number) } },
        { supplyType: "OUTWARD", docType: "CHL", docNo: { in: [...dispatches.map((d) => d.number), ...challans.map((c) => c.number)] } },
      ],
    },
    select: { id: true, number: true, status: true, refType: true, refId: true, docType: true, docNo: true },
  });
  const generated = bills.filter((b) => b.status === "GENERATED");
  const coveredRef = new Set(generated.map((b) => `${b.refType}:${b.refId}`));
  const coveredDoc = new Set(generated.map((b) => `${b.docType}:${b.docNo}`));
  const draftRef = new Map(bills.filter((b) => b.status === "DRAFT").map((b) => [`${b.refType}:${b.refId}`, b]));
  const missing: EwbMissingDoc[] = [];
  const push = (
    refType: EwbRefTypeKey, refId: number, no: string, date: Date, partyName: string, value: number, reason: string,
    relatedDraft?: { id: number; number: string },
  ) => {
    const d = draftRef.get(`${refType}:${refId}`) ?? relatedDraft;
    missing.push({
      key: `${refType}:${refId}`, refType, refId, no, date: date.toISOString(), partyName, value, reason,
      draftId: d?.id ?? null, draftNumber: d?.number ?? null,
      href: d ? `/eway-bills/${d.id}` : `/eway-bills/new?refType=${refType}&refId=${refId}`,
    });
  };

  for (const inv of invoices) {
    if (inv.deliveryChallans.length) continue; // moved earlier under a delivery challan
    const linked = invoiceDispatchRows.filter((d) => d.invoiceId === inv.id);
    // the goods moved (or will move in lots) on dispatches: each dispatch is listed below once it leaves
    if (linked.some((d) => goodsMoved(d.status) || !carriesWholeInvoice(d.lines, inv))) continue;
    if (linked.some((d) => d.ewayBillNo || coveredRef.has(`DISPATCH:${d.id}`))) continue;
    if (coveredRef.has(`INVOICE:${inv.id}`) || coveredDoc.has(`INV:${inv.number}`)) continue;
    const req = ewbRequirement({ value: Number(inv.total), fromStateCode: ourState, toStateCode: shipState(inv.party), subSupplyType: "SUPPLY" }, thresholds);
    if (!req.required) continue;
    const lotDraft = linked.map((d) => draftRef.get(`DISPATCH:${d.id}`)).find((b) => b !== undefined);
    push("INVOICE", inv.id, inv.number, inv.date, inv.party.name, r2(Number(inv.total)), req.message, lotDraft);
  }
  for (const d of dispatches) {
    if (d.ewayBillNo || coveredRef.has(`DISPATCH:${d.id}`) || coveredDoc.has(`CHL:${d.number}`)) continue;
    const inv = d.invoiceId ? invoiceById.get(d.invoiceId) ?? null : null;
    if (d.invoiceId && (coveredRef.has(`INVOICE:${d.invoiceId}`) || (inv && coveredDoc.has(`INV:${inv.number}`)))) continue;
    const toState = shipState(d.party);
    const { value } = dispatchConsignmentValue(d, inv, Boolean(toState && ourState && toState !== ourState));
    const req = ewbRequirement({ value, fromStateCode: ourState, toStateCode: toState, subSupplyType: "SUPPLY" }, thresholds);
    if (!req.required) continue;
    push("DISPATCH", d.id, d.number, d.date, d.party.name, value, req.message, d.invoiceId ? draftRef.get(`INVOICE:${d.invoiceId}`) : undefined);
  }
  for (const c of challans) {
    if (c.ewayBillNo || coveredRef.has(`DLC:${c.id}`) || coveredDoc.has(`CHL:${c.number}`)) continue;
    const taxable = Number(c.totalValue);
    const gst = c.purpose === "SUPPLY" ? c.lines.reduce((s, l) => s + (Number(l.value) * Number(l.gstRate)) / 100, 0) : 0;
    const value = r2(taxable + gst);
    const sub = (DLC_PURPOSE_SUB_TYPE[c.purpose] ?? DLC_PURPOSE_SUB_TYPE.OTHER).subSupplyType;
    const req = ewbRequirement({ value, fromStateCode: ourState, toStateCode: c.shipToStateCode ?? c.party.stateCode, subSupplyType: sub }, thresholds);
    if (!req.required) continue;
    push("DLC", c.id, c.number, c.date, c.party.name, value, req.message);
  }
  missing.sort((a, b) => b.date.localeCompare(a.date) || a.no.localeCompare(b.no));

  return {
    expiring, expiredInTransit, missing: missing.slice(0, MISSING_LIST_LIMIT),
    counts: { draft, active, partBPending, expired, cancelled, missing: missing.length }, thresholds,
  };
}

export type EwbPanelBill = { id: number; number: string; display: EwbDisplayStatus; ewbNo: string; validUntil: string; docLabel: string };
/** A dispatch carrying part of an invoice (a lot, Rule 55(5)): it needs its own e-way bill. */
export type EwbPanelLot = {
  id: number; number: string; status: string; href: string;
  bill: { id: number; number: string; display: EwbDisplayStatus; ewbNo: string } | null;
  prepareHref: string | null;
};
export type EwbPanelData = {
  /** Bills of this document, of the document it belongs to (a dispatch's invoice) and, for an invoice, of its dispatches. */
  bills: EwbPanelBill[];
  active: boolean;
  requirement: { required: boolean; message: string } | null;
  createHref: string | null;
  blocked: string | null;
  /** E-way bill number typed on the dispatch / challan itself that no bill here carries. */
  manualNo: string | null;
  /** Invoice only: dispatches that carry part of it. */
  lots: EwbPanelLot[];
};

/** E-way bills of one invoice / dispatch / challan, for the panel on its detail page. */
export async function ewbPanelData(refType: Exclude<EwbRefTypeKey, "OTHER">, refId: number, now = new Date(), db: DbClient = prisma): Promise<EwbPanelData> {
  const thresholds = thresholdsFromEnv();
  const company = await db.company.findFirst({ select: { stateCode: true } });
  const ourState = company?.stateCode ?? null;
  let requirement: EwbPanelData["requirement"] = null;
  let blocked: string | null = null;
  let typedNo: string | null = null;
  let lotRows: { id: number; number: string; status: string }[] = [];
  const or: Prisma.EwayBillWhereInput[] = [{ refType, refId }];
  if (refType === "INVOICE") {
    const inv = await db.salesInvoice.findUnique({
      where: { id: refId },
      select: { number: true, status: true, total: true, party: { select: partyShipSelect }, lines: { select: { itemId: true, qty: true } } },
    });
    if (inv) {
      or.push({ supplyType: "OUTWARD", docType: "INV", docNo: inv.number });
      requirement = ewbRequirement({ value: Number(inv.total), fromStateCode: ourState, toStateCode: shipState(inv.party), subSupplyType: "SUPPLY" }, thresholds);
      if (inv.status === "DRAFT") blocked = "Issue the invoice to prepare its e-way bill.";
      if (inv.status === "CANCELLED") blocked = "The invoice is cancelled.";
      const ds = await db.dispatchChallan.findMany({
        where: { invoiceId: refId, status: { not: "CANCELLED" } }, orderBy: { id: "asc" },
        select: { id: true, number: true, status: true, lines: { select: { itemId: true, qty: true } } },
      });
      if (ds.length) or.push({ refType: "DISPATCH", refId: { in: ds.map((d) => d.id) } });
      lotRows = ds.filter((d) => !carriesWholeInvoice(d.lines, inv));
    }
  } else if (refType === "DISPATCH") {
    const d = await db.dispatchChallan.findUnique({
      where: { id: refId },
      select: { number: true, status: true, ewayBillNo: true, invoiceId: true, transactionId: true, party: { select: partyShipSelect }, ...estimateSelect },
    });
    if (d) {
      or.push({ supplyType: "OUTWARD", docType: "CHL", docNo: d.number });
      typedNo = d.ewayBillNo;
      const inv = d.invoiceId ? await db.salesInvoice.findUnique({ where: { id: d.invoiceId }, select: lotInvoiceSelect }) : null;
      // a bill on the whole invoice covers the goods of this dispatch too
      if (inv) or.push({ refType: "INVOICE", refId: inv.id }, { supplyType: "OUTWARD", docType: "INV", docNo: inv.number });
      const toState = shipState(d.party);
      const { value, estimated } = dispatchConsignmentValue(d, inv, Boolean(toState && ourState && toState !== ourState));
      const req = ewbRequirement({ value, fromStateCode: ourState, toStateCode: toState, subSupplyType: "SUPPLY" }, thresholds);
      requirement = { required: req.required, message: estimated ? `${req.message} (value estimated from order rates)` : req.message };
      if (d.status === "CANCELLED") blocked = "The dispatch is cancelled.";
    }
  } else {
    const c = await db.deliveryChallan.findUnique({
      where: { id: refId },
      select: {
        number: true, status: true, purpose: true, totalValue: true, shipToStateCode: true, ewayBillNo: true,
        party: { select: { stateCode: true } }, lines: { select: { value: true, gstRate: true } },
      },
    });
    if (c) {
      or.push({ supplyType: "OUTWARD", docType: "CHL", docNo: c.number });
      typedNo = c.ewayBillNo;
      const gst = c.purpose === "SUPPLY" ? c.lines.reduce((s, l) => s + (Number(l.value) * Number(l.gstRate)) / 100, 0) : 0;
      const sub = (DLC_PURPOSE_SUB_TYPE[c.purpose] ?? DLC_PURPOSE_SUB_TYPE.OTHER).subSupplyType;
      const req = ewbRequirement({ value: Number(c.totalValue) + gst, fromStateCode: ourState, toStateCode: c.shipToStateCode ?? c.party.stateCode, subSupplyType: sub }, thresholds);
      requirement = { required: req.required, message: req.message };
      if (c.status === "CANCELLED") blocked = "The delivery challan is cancelled.";
    }
  }
  const typed = normalizeEwbNo(typedNo);
  if (typed) or.push({ ewbNo: typed });
  const rows = await db.ewayBill.findMany({ where: { OR: or }, orderBy: { id: "desc" }, take: 20 });
  const bills: EwbPanelBill[] = rows.map((r) => ({
    id: r.id, number: r.number, display: ewbDisplayStatus(r, now), ewbNo: r.ewbNo ?? "",
    validUntil: r.validUntil ? fmtDateTime(r.validUntil) : "", docLabel: `${r.docType} ${r.docNo}`,
  }));
  const active = rows.some(isLive);
  const lotIds = new Set(lotRows.map((d) => d.id));
  const wholeBill = rows.some((r) => isLive(r) && !(r.refType === "DISPATCH" && r.refId !== null && lotIds.has(r.refId)));
  const lots: EwbPanelLot[] = lotRows.map((d) => {
    const bill = rows.find((r) => isLive(r) && r.refType === "DISPATCH" && r.refId === d.id) ?? null;
    return {
      id: d.id, number: d.number, status: d.status, href: `/dispatch/${d.id}`,
      bill: bill ? { id: bill.id, number: bill.number, display: ewbDisplayStatus(bill, now), ewbNo: bill.ewbNo ?? "" } : null,
      prepareHref: !bill && !wholeBill && !blocked ? `/eway-bills/new?refType=DISPATCH&refId=${d.id}` : null,
    };
  });
  const manualNo = typed && !rows.some((r) => normalizeEwbNo(r.ewbNo) === typed) ? typedNo!.trim() : null;
  return {
    bills, active, blocked, manualNo, requirement, lots,
    createHref: !active && !blocked && !lots.length ? `/eway-bills/new?refType=${refType}&refId=${refId}` : null,
  };
}

/** Source documents for the "new e-way bill" picker: recent ones whose goods have no live bill yet. */
export async function ewbSourceChoices(user: SessionUser, now = new Date(), db: DbClient = prisma) {
  const since = new Date(`${addDays(todayISO(now), -60)}T00:00:00.000Z`);
  const recent = { date: { gte: since } };
  const [invoices, dispatches, challans] = await Promise.all([
    can(user.role, "invoices", "read")
      ? db.salesInvoice.findMany({
        where: { ...recent, status: { notIn: ["DRAFT", "CANCELLED"] } }, orderBy: [{ date: "desc" }, { id: "desc" }], take: 40,
        select: { id: true, number: true, date: true, total: true, status: true, party: { select: { name: true } } },
      })
      : [],
    can(user.role, "dispatch", "read")
      ? db.dispatchChallan.findMany({
        where: { ...recent, status: { not: "CANCELLED" } }, orderBy: [{ date: "desc" }, { id: "desc" }], take: 40,
        select: { id: true, number: true, date: true, status: true, ewayBillNo: true, invoiceId: true, party: { select: { name: true } } },
      })
      : [],
    can(user.role, "delivery-challans", "read")
      ? db.deliveryChallan.findMany({
        where: { ...recent, status: { not: "CANCELLED" } }, orderBy: [{ date: "desc" }, { id: "desc" }], take: 40,
        select: { id: true, number: true, date: true, status: true, totalValue: true, ewayBillNo: true, party: { select: { name: true } } },
      })
      : [],
  ]);
  // a bill on an invoice covers its dispatches, and bills on dispatch lots cover their invoice
  const lotRows = invoices.length
    ? await db.dispatchChallan.findMany({ where: { invoiceId: { in: invoices.map((i) => i.id) }, status: { not: "CANCELLED" } }, select: { id: true, invoiceId: true } })
    : [];
  const bills = await db.ewayBill.findMany({
    where: {
      status: { in: [...ACTIVE_STATUSES] },
      OR: [
        { refType: "INVOICE", refId: { in: [...invoices.map((i) => i.id), ...dispatches.map((d) => d.invoiceId).filter((x): x is number => x !== null)] } },
        { refType: "DISPATCH", refId: { in: [...dispatches.map((d) => d.id), ...lotRows.map((d) => d.id)] } },
        { refType: "DLC", refId: { in: challans.map((c) => c.id) } },
      ],
    },
    select: { refType: true, refId: true },
  });
  const taken = new Set(bills.map((b) => `${b.refType}:${b.refId}`));
  type Choice = { refType: EwbRefTypeKey; refId: number; no: string; date: string; party: string; value: number; status: string };
  const out: Choice[] = [];
  for (const r of invoices) {
    if (taken.has(`INVOICE:${r.id}`) || lotRows.some((d) => d.invoiceId === r.id && taken.has(`DISPATCH:${d.id}`))) continue;
    out.push({ refType: "INVOICE", refId: r.id, no: r.number, date: r.date.toISOString(), party: r.party.name, value: Number(r.total), status: r.status });
  }
  for (const r of dispatches) {
    if (taken.has(`DISPATCH:${r.id}`) || r.ewayBillNo || (r.invoiceId && taken.has(`INVOICE:${r.invoiceId}`))) continue;
    out.push({ refType: "DISPATCH", refId: r.id, no: r.number, date: r.date.toISOString(), party: r.party.name, value: 0, status: r.status });
  }
  for (const r of challans) {
    if (taken.has(`DLC:${r.id}`) || r.ewayBillNo) continue;
    out.push({ refType: "DLC", refId: r.id, no: r.number, date: r.date.toISOString(), party: r.party.name, value: Number(r.totalValue), status: r.status });
  }
  return out;
}

/* ───────── API handlers (list and detail) ───────── */

const DISPLAY_KEYS = ["DRAFT", "PART_B_PENDING", "ACTIVE", "EXPIRED", "CANCELLED"] as const satisfies readonly EwbDisplayStatus[];
const listQuerySchema = z.object({
  status: z.enum(["DRAFT", "GENERATED", "CANCELLED"]).optional(),
  refType: z.enum(keysOf(EWB_REF_TYPES)).optional(),
  display: z.enum(DISPLAY_KEYS).optional(),
  q: z.string().max(100, "must be at most 100 characters").optional(),
});

export async function listEwayBills(req: Request) {
  const url = new URL(req.url);
  const raw: Record<string, string> = {};
  for (const key of ["status", "refType", "display", "q"]) {
    const v = url.searchParams.get(key)?.trim();
    if (v) raw[key] = key === "q" ? v : v.toUpperCase();
  }
  const query = parseBody(listQuerySchema, raw);
  const where: Prisma.EwayBillWhereInput = {};
  if (query.status) where.status = query.status;
  if (query.refType) where.refType = query.refType as EwbRefTypeKey;
  const rows = await ewbListRows(new Date(), prisma, where);
  const q = (query.q ?? "").toLowerCase();
  return ok(rows.filter((r) =>
    (!q || [r.number, r.ewbNo, r.docNo, r.toName, r.vehicleNo].some((v) => v.toLowerCase().includes(q))) &&
    (!query.display || r.display === query.display)));
}

export async function getEwayBillDetail(id: number) {
  const row = await loadEwayBill(id);
  if (!row) throw new HttpError("E-way bill not found", 404);
  const now = new Date();
  const check = await checkEwayBill(row, prisma, now);
  return ok({ ...row, display: ewbDisplayStatus(row, now), check, sourceHref: sourceHref(row.refType, row.refId) });
}

export async function prefillResponse(url: URL, user: SessionUser) {
  const refType = (url.searchParams.get("refType") ?? "OTHER").toUpperCase();
  if (!EWB_REF_TYPES.some((r) => r.value === refType)) throw new HttpError("refType must be INVOICE, DISPATCH, DLC or OTHER", 400);
  const refId = posInt(url.searchParams.get("refId"));
  const partyId = posInt(url.searchParams.get("partyId"));
  const prefill = await buildPrefill(refType as EwbRefTypeKey, refId, user, { partyId });
  const check = validateEwb(
    { ...prefill.data, docDate: prefill.data.docDate || null, transMode: prefill.data.transMode || null, transDocDate: prefill.data.transDocDate || null },
    { thresholds: thresholdsFromEnv() },
  );
  return ok({ ...prefill, check });
}

export async function attentionResponse() {
  return ok(await ewbAttention());
}

/** For pages: value + date strings in one place. */
export function ewbMoney(v: unknown): string {
  return fmtMoney(Number(v ?? 0));
}
export function ewbDay(d: Date | string | null | undefined): string {
  return d ? fmtDate(d) : "-";
}
