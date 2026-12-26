/**
 * Lot / batch and serial number traceability: shared constants and pure helpers (client + server safe).
 *
 * The module is an overlay on the item + warehouse stock ledger: StockLedger stays the source of truth
 * for on-hand stock; InventoryLot / SerialNumber / LotMovement record WHICH lot (and which serial) each
 * quantity belongs to. Nothing here touches stock posting.
 */
import { todayISO } from "./format";
import { can, moduleForPath } from "./permissions";

export const LOT_STATUSES = ["QUARANTINE", "RELEASED", "ON_HOLD", "REJECTED", "CONSUMED", "EXPIRED"] as const;
export type LotStatusName = (typeof LOT_STATUSES)[number];

export const SERIAL_STATUSES = ["IN_STOCK", "RESERVED", "ISSUED", "DISPATCHED", "RETURNED", "SCRAPPED", "IN_SERVICE"] as const;
export type SerialStatusName = (typeof SERIAL_STATUSES)[number];

export const LOT_SOURCE_TYPES = ["GRN", "PRODUCTION", "OPENING", "CUSTOMER", "RETURN", "ADJUSTMENT"] as const;
export type LotSourceName = (typeof LOT_SOURCE_TYPES)[number];

export const LOT_STATUS_LABEL: Record<LotStatusName, string> = {
  QUARANTINE: "Quarantine",
  RELEASED: "Released",
  ON_HOLD: "On hold",
  REJECTED: "Rejected",
  CONSUMED: "Consumed",
  EXPIRED: "Expired",
};

export const LOT_STATUS_HINT: Record<LotStatusName, string> = {
  QUARANTINE: "Awaiting quality release; cannot be issued or dispatched.",
  RELEASED: "Usable stock; FEFO picks it for issues and dispatches.",
  ON_HOLD: "Blocked for investigation; unhold with a reason to use it again.",
  REJECTED: "Failed inspection; return it to the supplier or scrap it with an adjustment.",
  CONSUMED: "Fully used; it comes back to Released if stock returns to the lot.",
  EXPIRED: "Past its expiry date; it can no longer be issued.",
};

export const SERIAL_STATUS_LABEL: Record<SerialStatusName, string> = {
  IN_STOCK: "In stock",
  RESERVED: "Reserved",
  ISSUED: "Issued",
  DISPATCHED: "Dispatched",
  RETURNED: "Returned",
  SCRAPPED: "Scrapped",
  IN_SERVICE: "In service",
};

export const SOURCE_LABEL: Record<LotSourceName, string> = {
  GRN: "GRN receipt",
  PRODUCTION: "Production output",
  OPENING: "Opening stock",
  CUSTOMER: "Customer material",
  RETURN: "Return",
  ADJUSTMENT: "Adjustment",
};

/** Main lifecycle shown by the status stepper; the other states are side exits. */
export const LOT_FLOW: LotStatusName[] = ["QUARANTINE", "RELEASED", "CONSUMED"];

/* ───────── documents that draw stock from lots ───────── */

export const ALLOC_REF_TYPES = ["ISSUE_SLIP", "DISPATCH", "DLC", "SERVICE"] as const;
export type AllocRefType = (typeof ALLOC_REF_TYPES)[number];

export const ALLOC_META: Record<AllocRefType, {
  label: string; docLabel: string; module: string; base: string; serialStatus: SerialStatusName; toCustomer: boolean;
}> = {
  ISSUE_SLIP: { label: "Issue slip", docLabel: "issue slip", module: "issue-slips", base: "/issue-slips", serialStatus: "ISSUED", toCustomer: false },
  DISPATCH: { label: "Dispatch", docLabel: "dispatch challan", module: "dispatch", base: "/dispatch", serialStatus: "DISPATCHED", toCustomer: true },
  DLC: { label: "Delivery challan", docLabel: "delivery challan", module: "delivery-challans", base: "/delivery-challans", serialStatus: "DISPATCHED", toCustomer: true },
  SERVICE: { label: "Service call", docLabel: "service call", module: "service-calls", base: "/service-calls", serialStatus: "IN_SERVICE", toCustomer: true },
};

export function isAllocRefType(v: unknown): v is AllocRefType {
  return typeof v === "string" && (ALLOC_REF_TYPES as readonly string[]).includes(v);
}

/* ───────── job work: lots that follow material to a vendor and back ───────── */

/**
 * Lot movements the job-work flows write themselves, in the transaction that posts the stock ledger
 * (no allocation step, so these documents never wait for lots):
 *  - JOBWORK_OUT     material sent to a vendor (vendor work order issue, stand-alone jobwork challan):
 *                    FEFO from the store's released lots; refId = the jobwork challan
 *  - JOBWORK_RETURN  accepted quantity of a vendor-return GRN back into the lots it left from;
 *                    refId = the GRN
 *  - JOBWORK_IN      good quantity of a stand-alone jobwork challan back into its lots; refId = the challan
 */
export const JOBWORK_LOT_REFS = ["JOBWORK_OUT", "JOBWORK_RETURN", "JOBWORK_IN"] as const;
export type JobworkLotRef = (typeof JOBWORK_LOT_REFS)[number];

/* ───────── movement ledger ───────── */

export const MOVEMENT_LABEL: Record<string, string> = {
  GRN: "GRN receipt",
  OPENING: "Opening stock",
  ISSUE_SLIP: "Issue slip",
  PRODUCTION_CONSUME: "Consumed in production",
  PRODUCTION_OUTPUT: "Production output",
  DISPATCH: "Dispatch",
  DLC: "Delivery challan",
  SERVICE: "Service call",
  SALES_RETURN: "Sales return",
  PURCHASE_RETURN: "Purchase return",
  JOBWORK_OUT: "Sent for job work",
  JOBWORK_RETURN: "Back from job work",
  JOBWORK_IN: "Back from job work",
  TRANSFER: "Transfer",
  ADJUSTMENT: "Adjustment",
  STATUS: "Status change",
};

export function movementLabel(refType: string): string {
  return MOVEMENT_LABEL[refType] ?? refType.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

/** STATUS movements carry "FROM>TO" in refNo. */
export function statusChange(refNo: string | null | undefined): { from: string; to: string } | null {
  const m = /^([A-Z_]+)>([A-Z_]+)$/.exec(refNo ?? "");
  return m ? { from: m[1], to: m[2] } : null;
}

/** Detail page of the document behind a movement, when the app has one. */
export function refHref(refType: string, refId: number | null | undefined): string | null {
  if (!refId) return null;
  switch (refType) {
    case "GRN": return `/grn/${refId}`;
    case "ISSUE_SLIP": return `/issue-slips/${refId}`;
    case "PRODUCTION_CONSUME":
    case "PRODUCTION_OUTPUT": return `/production/${refId}`;
    case "DISPATCH": return `/dispatch/${refId}`;
    case "DLC": return `/delivery-challans/${refId}`;
    case "SERVICE": return `/service-calls/${refId}`;
    case "SALES_RETURN": return `/sales-returns/${refId}`;
    case "PURCHASE_RETURN": return `/purchase-returns/${refId}`;
    case "JOBWORK_OUT":
    case "JOBWORK_IN": return `/jobwork/${refId}`;
    case "JOBWORK_RETURN": return `/grn/${refId}`;
    default: return null;
  }
}

/**
 * The link itself when the role may open that page (its module is readable), else null, so lot pages
 * and trace trees do not offer links that end on an access-denied page.
 */
export function visibleHref(role: string | null | undefined, href: string | null | undefined): string | null {
  if (!href) return null;
  const area = moduleForPath(href.split(/[?#]/)[0]);
  return !area || can(role, area, "read") ? href : null;
}

/** Store that is the shop floor: issue slips move stock there and the bay consumes it. */
export const SHOP_FLOOR_WAREHOUSE = "WH-BAY";

/* ───────── expiry ───────── */

export const EXPIRY_WARN_DAYS = 30;
export type ExpiryState = "NONE" | "OK" | "EXPIRING" | "EXPIRED";

const DAY_MS = 86_400_000;

/**
 * UTC midnight of the business (IST) calendar day of a value, the way date-only documents are stored.
 * Date-only values (already UTC midnight) come back unchanged; timestamps such as a service call's
 * openedAt map to their IST day (20:00 UTC is already the next day in India).
 */
export function dayStart(d: Date | string): Date {
  const dt = typeof d === "string" ? new Date(d) : d;
  const t = dt.getTime();
  if (Number.isNaN(t)) return new Date(Number.NaN);
  if (t % DAY_MS === 0) return new Date(t);
  return new Date(`${todayISO(dt)}T00:00:00.000Z`);
}

export function addDays(d: Date, days: number): Date {
  return new Date(dayStart(d).getTime() + days * DAY_MS);
}

/** Whole days from `today` to the expiry date (negative once expired), or null without an expiry. */
export function daysToExpiry(expiry: Date | string | null | undefined, today: Date): number | null {
  if (!expiry) return null;
  const e = dayStart(expiry).getTime();
  if (Number.isNaN(e)) return null;
  return Math.round((e - dayStart(today).getTime()) / DAY_MS);
}

/** A lot is usable up to and including its expiry date. */
export function isExpiredOn(expiry: Date | string | null | undefined, day: Date): boolean {
  const left = daysToExpiry(expiry, day);
  return left !== null && left < 0;
}

export function expiryState(expiry: Date | string | null | undefined, today: Date, warnDays = EXPIRY_WARN_DAYS): ExpiryState {
  const left = daysToExpiry(expiry, today);
  if (left === null) return "NONE";
  if (left < 0) return "EXPIRED";
  if (left <= warnDays) return "EXPIRING";
  return "OK";
}

export function expiryText(expiry: Date | string | null | undefined, today: Date): string {
  const left = daysToExpiry(expiry, today);
  if (left === null) return "No expiry";
  if (left < 0) return `Expired ${-left} day${left === -1 ? "" : "s"} ago`;
  if (left === 0) return "Expires today";
  return `${left} day${left === 1 ? "" : "s"} left`;
}

/** expiry = mfg date + shelf life (days), when both are known. */
export function expiryFrom(mfg: Date | null | undefined, shelfLifeDays: number | null | undefined): Date | null {
  if (!mfg || !shelfLifeDays || shelfLifeDays <= 0) return null;
  return addDays(mfg, shelfLifeDays);
}

/* ───────── FEFO (first expiry, first out) ───────── */

export type FefoCandidate = {
  id: number;
  status: string;
  expiryDate: Date | string | null;
  /** When the lot was received / made (oldest first after expiry). */
  receivedAt: Date | string;
  available: number;
};

function time(v: Date | string | null): number {
  if (!v) return Number.POSITIVE_INFINITY;
  const t = (typeof v === "string" ? new Date(v) : v).getTime();
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** Earliest expiry first (lots without expiry last), then the oldest receipt, then the lowest id. */
export function fefoCompare(a: FefoCandidate, b: FefoCandidate): number {
  const ea = time(a.expiryDate);
  const eb = time(b.expiryDate);
  if (ea !== eb) return ea < eb ? -1 : 1;
  const ra = time(a.receivedAt);
  const rb = time(b.receivedAt);
  if (ra !== rb) return ra < rb ? -1 : 1;
  return a.id - b.id;
}

/** Only released, unexpired lots with stock may be picked. */
export function isPickable(lot: FefoCandidate, day: Date): boolean {
  return lot.status === "RELEASED" && lot.available > 0 && !isExpiredOn(lot.expiryDate, day);
}

/** FEFO pick list for `qty`: takes released, unexpired lots in FEFO order until the quantity is covered. */
export function fefoSuggest<T extends FefoCandidate>(lots: T[], qty: number, day: Date): { lot: T; qty: number }[] {
  const out: { lot: T; qty: number }[] = [];
  let left = round3(qty);
  for (const lot of [...lots].filter((l) => isPickable(l, day)).sort(fefoCompare)) {
    if (left <= 0) break;
    const take = round3(Math.min(left, lot.available));
    if (take <= 0) continue;
    out.push({ lot, qty: take });
    left = round3(left - take);
  }
  return out;
}

export function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/* ───────── lot and serial numbers ───────── */

/** Lot numbers: letters, digits, space . _ / # - (stored in upper case). */
export const LOT_NO_RE = /^[A-Z0-9][A-Z0-9 ._/#-]{0,59}$/;
/** Serial numbers: letters, digits . _ / # - and no spaces (stored in upper case). */
export const SERIAL_NO_RE = /^[A-Z0-9][A-Z0-9._/#-]{0,59}$/;
export const MAX_SERIALS_PER_REQUEST = 2000;

export function normalizeCode(v: string): string {
  return v.trim().replace(/\s+/g, " ").toUpperCase();
}

/** LOT-YYMMDD prefix of an auto lot number, from the document's IST calendar day. */
export function lotNoPrefix(day: Date): string {
  const iso = todayISO(day);
  return `LOT-${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
}

/** Split pasted or scanned serials: one per line, or separated by commas, semicolons or tabs. */
export function parseSerialList(text: string): string[] {
  return text
    .split(/[\n\r,;\t]+/)
    .map((s) => normalizeCode(s))
    .filter(Boolean);
}

/**
 * Serial range: prefix + zero-padded running number. The start keeps its width ("0001" → 4 digits),
 * so "FLG-" + "0001" × 3 → FLG-0001, FLG-0002, FLG-0003.
 */
export function serialRange(prefix: string, start: string | number, count: number): string[] {
  const startText = String(start).trim();
  if (!/^\d{1,12}$/.test(startText)) return [];
  const n = Math.floor(count);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_SERIALS_PER_REQUEST) return [];
  const width = startText.length;
  const first = Number(startText);
  const p = normalizeCode(prefix).replace(/ /g, "");
  return Array.from({ length: n }, (_, i) => `${p}${String(first + i).padStart(width, "0")}`);
}

/** Values that appear more than once (case-insensitive), in first-seen order. */
export function findDuplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const v of values) {
    const k = v.toUpperCase();
    if (seen.has(k)) dup.add(k);
    seen.add(k);
  }
  return [...dup];
}

export function isWholeNumber(x: number): boolean {
  return Math.abs(x - Math.round(x)) < 1e-9;
}

/** "a, b, c and 4 more" for error messages and chips. */
export function listPreview(values: string[], max = 5): string {
  if (values.length <= max) return values.join(", ");
  return `${values.slice(0, max).join(", ")} and ${values.length - max} more`;
}
