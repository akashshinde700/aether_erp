/**
 * E-way bills under CGST Rule 138: when one is needed, how long it stays valid, the cancel and
 * extension windows, field checks and the NIC bulk-generation JSON mapping.
 *
 * Pure functions only (no database), so the create form checks live with exactly the rules the
 * server enforces. Business time is IST (UTC+05:30, no daylight saving): validity days end at
 * midnight IST and portal dates are written as dd/mm/yyyy in IST.
 */
import { fmtDateTime, fmtMoney } from "./format";
import { GST_STATES, checkGstin } from "./partyMaster";

/* ───────── limits and windows ───────── */

/** Consignment value (including GST) above which an e-way bill is needed (Rule 138(1)). */
export const DEFAULT_EWB_THRESHOLD = 50_000;
/** Validity: one day per 200 km or part for regular cargo (Rule 138(10)). */
export const KM_PER_DAY_REGULAR = 200;
/** Validity: one day per 20 km or part for over dimensional cargo and multimodal moves with a ship leg. */
export const KM_PER_DAY_ODC = 20;
/** A generated e-way bill can be cancelled within 24 hours of generation. */
export const CANCEL_WINDOW_HOURS = 24;
/** Validity can be extended from 8 hours before until 8 hours after it expires. */
export const EXTENSION_WINDOW_HOURS = 8;
/** The portal does not extend validity beyond 360 days from generation. */
export const MAX_VALIDITY_DAYS = 360;
export const MAX_DISTANCE_KM = 4000;
/** Same PIN code at both ends: the portal accepts at most 100 km. */
export const SAME_PIN_MAX_KM = 100;
export const MAX_ITEMS = 250;
/** Documents older than this get a warning (the portal may refuse them). */
export const OLD_DOC_WARNING_DAYS = 180;
/** Generation / cancel / update times may run this far ahead of the server clock (portal clock skew). */
export const CLOCK_SKEW_MS = 5 * 60_000;
/** Recently expired bills of documents whose delivery is not tracked stay on the "expired in transit" list this long. */
export const UNTRACKED_TRANSIT_HOURS = 72;
/** Version written in the bulk-generation JSON. */
export const NIC_JSON_VERSION = "1.0.0621";
export const PORTAL_SCHEMA_NOTE =
  "Check this file against the e-way bill portal's current bulk-generation schema (version, field names and codes) before uploading. " +
  "The portal re-validates every field, the PIN-to-PIN distance and duplicate documents.";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;

/* ───────── code lists (portal codes) ───────── */

export const EWB_REF_TYPES = [
  { value: "INVOICE", label: "Tax invoice", module: "invoices" },
  { value: "DISPATCH", label: "Dispatch challan", module: "dispatch" },
  { value: "DLC", label: "Delivery challan", module: "delivery-challans" },
  { value: "OTHER", label: "Other movement", module: "" },
] as const;

export const EWB_SUPPLY_TYPES = [
  { value: "OUTWARD", label: "Outward", code: "O" },
  { value: "INWARD", label: "Inward", code: "I" },
] as const;

export const EWB_SUB_SUPPLY_TYPES = [
  { value: "SUPPLY", label: "Supply", code: 1 },
  { value: "IMPORT", label: "Import", code: 2 },
  { value: "EXPORT", label: "Export", code: 3 },
  { value: "JOB_WORK", label: "Job work", code: 4 },
  { value: "FOR_OWN_USE", label: "For own use", code: 5 },
  { value: "JOB_WORK_RETURNS", label: "Job work returns", code: 6 },
  { value: "SALES_RETURN", label: "Sales return", code: 7 },
  { value: "OTHERS", label: "Others", code: 8 },
  { value: "SKD_CKD", label: "SKD / CKD / lots", code: 9 },
  { value: "LINE_SALES", label: "Line sales", code: 10 },
  { value: "RECIPIENT_NOT_KNOWN", label: "Recipient not known", code: 11 },
  { value: "EXHIBITION_OR_FAIRS", label: "Exhibition or fairs", code: 12 },
] as const;

export const EWB_DOC_TYPES = [
  { value: "INV", label: "Tax invoice", code: "INV" },
  { value: "BIL", label: "Bill of supply", code: "BIL" },
  { value: "CHL", label: "Delivery challan", code: "CHL" },
  { value: "CNT", label: "Credit note", code: "CNT" },
  { value: "OTH", label: "Others", code: "OTH" },
] as const;

export const EWB_TRANSACTION_TYPES = [
  { value: "REGULAR", label: "Regular", code: 1 },
  { value: "BILL_TO_SHIP_TO", label: "Bill to - ship to", code: 2 },
  { value: "BILL_FROM_DISPATCH_FROM", label: "Bill from - dispatch from", code: 3 },
  { value: "COMBINATION", label: "Combination of bill to - ship to and bill from - dispatch from", code: 4 },
] as const;

export const EWB_TRANS_MODES = [
  { value: "ROAD", label: "Road", code: 1 },
  { value: "RAIL", label: "Rail", code: 2 },
  { value: "AIR", label: "Air", code: 3 },
  { value: "SHIP", label: "Ship / road cum ship", code: 4 },
] as const;

export const EWB_VEHICLE_TYPES = [
  { value: "REGULAR", label: "Regular", code: "R" },
  { value: "ODC", label: "Over dimensional cargo (ODC)", code: "O" },
] as const;

export const EWB_CANCEL_REASONS = [
  { value: "DUPLICATE", label: "Duplicate", code: 1 },
  { value: "ORDER_CANCELLED", label: "Order cancelled", code: 2 },
  { value: "DATA_ENTRY_MISTAKE", label: "Data entry mistake", code: 3 },
  { value: "OTHERS", label: "Others", code: 4 },
] as const;

export const EWB_VEHICLE_REASONS = [
  { value: "BREAKDOWN", label: "Vehicle break down", code: 1 },
  { value: "TRANSHIPMENT", label: "Transhipment", code: 2 },
  { value: "OTHERS", label: "Others", code: 3 },
  { value: "FIRST_TIME", label: "First time (Part-B)", code: 4 },
] as const;

export const EWB_EXTENSION_REASONS = [
  { value: "NATURAL_CALAMITY", label: "Natural calamity", code: 1 },
  { value: "LAW_AND_ORDER", label: "Law and order situation", code: 2 },
  { value: "TRANSHIPMENT", label: "Transhipment", code: 4 },
  { value: "ACCIDENT", label: "Accident", code: 5 },
  { value: "OTHERS", label: "Others", code: 99 },
] as const;

export const EWB_CONSIGNMENT_STATUSES = [
  { value: "IN_MOVEMENT", label: "In movement (on a vehicle)", code: "M" },
  { value: "IN_TRANSIT", label: "In transit (warehouse or yard)", code: "T" },
] as const;

export type EwbRefTypeKey = (typeof EWB_REF_TYPES)[number]["value"];
export type EwbSupplyTypeKey = (typeof EWB_SUPPLY_TYPES)[number]["value"];
export type EwbSubSupplyTypeKey = (typeof EWB_SUB_SUPPLY_TYPES)[number]["value"];
export type EwbDocTypeKey = (typeof EWB_DOC_TYPES)[number]["value"];
export type EwbTransactionTypeKey = (typeof EWB_TRANSACTION_TYPES)[number]["value"];
export type EwbTransModeKey = (typeof EWB_TRANS_MODES)[number]["value"];
export type EwbVehicleTypeKey = (typeof EWB_VEHICLE_TYPES)[number]["value"];
export type EwbCancelReasonKey = (typeof EWB_CANCEL_REASONS)[number]["value"];
export type EwbVehicleReasonKey = (typeof EWB_VEHICLE_REASONS)[number]["value"];
export type EwbExtensionReasonKey = (typeof EWB_EXTENSION_REASONS)[number]["value"];
export type EwbConsignmentStatusKey = (typeof EWB_CONSIGNMENT_STATUSES)[number]["value"];

export const keysOf = <T extends readonly { value: string }[]>(list: T) =>
  list.map((o) => o.value) as unknown as [T[number]["value"], ...T[number]["value"][]];

export function optLabel(list: readonly { value: string; label: string }[], v: string | null | undefined): string {
  if (!v) return "-";
  return list.find((o) => o.value === v)?.label ?? v.replace(/_/g, " ").toLowerCase();
}

function codeOf<C>(list: readonly { value: string; code: C }[], v: string | null | undefined): C | undefined {
  return list.find((o) => o.value === v)?.code;
}

/** Sub-types the portal offers for each supply type. */
export const SUB_TYPES_BY_SUPPLY: Record<EwbSupplyTypeKey, EwbSubSupplyTypeKey[]> = {
  OUTWARD: ["SUPPLY", "EXPORT", "JOB_WORK", "SKD_CKD", "RECIPIENT_NOT_KNOWN", "FOR_OWN_USE", "EXHIBITION_OR_FAIRS", "LINE_SALES", "OTHERS"],
  INWARD: ["SUPPLY", "IMPORT", "SKD_CKD", "JOB_WORK_RETURNS", "SALES_RETURN", "EXHIBITION_OR_FAIRS", "FOR_OWN_USE", "OTHERS"],
};

/** Document types accepted with each sub-type. Import needs a bill of entry, which is generated on the portal. */
export const DOC_TYPES_BY_SUB_TYPE: Record<EwbSubSupplyTypeKey, EwbDocTypeKey[]> = {
  SUPPLY: ["INV", "BIL"],
  EXPORT: ["INV", "BIL"],
  IMPORT: [],
  JOB_WORK: ["CHL"],
  JOB_WORK_RETURNS: ["CHL"],
  SKD_CKD: ["INV", "BIL", "CHL"],
  RECIPIENT_NOT_KNOWN: ["CHL", "OTH"],
  FOR_OWN_USE: ["CHL"],
  EXHIBITION_OR_FAIRS: ["CHL"],
  LINE_SALES: ["CHL"],
  SALES_RETURN: ["CHL", "CNT", "OTH"],
  OTHERS: ["CHL", "OTH"],
};

/** Delivery-challan purpose → e-way bill reason for transportation. */
export const DLC_PURPOSE_SUB_TYPE: Record<string, { subSupplyType: EwbSubSupplyTypeKey; desc: string }> = {
  JOB_WORK: { subSupplyType: "JOB_WORK", desc: "" },
  EXHIBITION: { subSupplyType: "EXHIBITION_OR_FAIRS", desc: "" },
  REPAIR: { subSupplyType: "OTHERS", desc: "Repair" },
  APPROVAL: { subSupplyType: "OTHERS", desc: "Sent on approval" },
  SAMPLE: { subSupplyType: "OTHERS", desc: "Sample" },
  SUPPLY: { subSupplyType: "OTHERS", desc: "Supply on challan" },
  BRANCH_TRANSFER: { subSupplyType: "OTHERS", desc: "Branch transfer" },
  OTHER: { subSupplyType: "OTHERS", desc: "Other movement" },
};

/* ───────── units (UQC) ───────── */

export const UQC_CODES = [
  "BAG", "BAL", "BDL", "BKL", "BOU", "BOX", "BTL", "BUN", "CAN", "CBM", "CCM", "CMS", "CTN", "DOZ", "DRM", "GGK", "GMS",
  "GRS", "GYD", "KGS", "KLR", "KME", "LTR", "MLT", "MTR", "MTS", "NOS", "OTH", "PAC", "PCS", "PRS", "QTL", "ROL", "SET",
  "SQF", "SQM", "SQY", "TBS", "TGM", "THD", "TON", "TUB", "UGS", "UNT", "YDS",
] as const;
const UQC_SET = new Set<string>(UQC_CODES);
const UQC_SYNONYMS: Record<string, string> = {
  KG: "KGS", KILO: "KGS", KILOS: "KGS", KILOGRAM: "KGS", KILOGRAMS: "KGS", G: "GMS", GM: "GMS", GRAM: "GMS", GRAMS: "GMS",
  L: "LTR", LT: "LTR", LTRS: "LTR", LITRE: "LTR", LITRES: "LTR", LITER: "LTR", LITERS: "LTR", ML: "MLT",
  M: "MTR", MTRS: "MTR", METER: "MTR", METERS: "MTR", METRE: "MTR", METRES: "MTR", MT: "MTS", TONNE: "MTS", TONNES: "MTS",
  NO: "NOS", NUMBER: "NOS", NUMBERS: "NOS", EA: "NOS", EACH: "NOS", PC: "PCS", PIECE: "PCS", PIECES: "PCS",
  SETS: "SET", PAIR: "PRS", PAIRS: "PRS", PR: "PRS", DOZEN: "DOZ", DZ: "DOZ", SQMTR: "SQM", M2: "SQM", SQFT: "SQF",
  M3: "CBM", CUM: "CBM", ROLL: "ROL", ROLLS: "ROL", BUNDLE: "BDL", BUNDLES: "BDL", PKT: "PAC", PACK: "PAC", PACKET: "PAC",
  CARTON: "CTN", CARTONS: "CTN", QUINTAL: "QTL", UNIT: "UNT", UNITS: "UNT", BOXES: "BOX", BAGS: "BAG", BOTTLE: "BTL",
  BOTTLES: "BTL", DRUM: "DRM", DRUMS: "DRM", CM: "CMS", YARD: "YDS", YARDS: "YDS", TUBE: "TUB", TUBES: "TUB",
};

/** Unit as the portal knows it (UQC). Unknown units become OTH. */
export function toUqc(raw: string | null | undefined): { code: string; known: boolean } {
  const key = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!key) return { code: "OTH", known: false };
  if (UQC_SET.has(key)) return { code: key, known: true };
  const syn = UQC_SYNONYMS[key];
  return syn ? { code: syn, known: true } : { code: "OTH", known: false };
}

/* ───────── vehicles ───────── */

/** Upper case without spaces, dots or dashes: "mh 12-ab 1234" → "MH12AB1234". */
export function normalizeVehicleNo(raw: string | null | undefined): string {
  return String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const VEHICLE_PATTERNS = [
  /^[A-Z]{2}\d{1,3}[A-Z]{0,3}\d{4}$/, // MH12AB1234, MH121234, DL1CAB1234, AB123A1234
  /^[A-Z]{3}\d{4}$/, // old series ABC1234
  /^\d{2}BH\d{4}[A-Z]{1,2}$/, // Bharat series 22BH1234AA
  /^TR[A-Z0-9]{5,13}$/, // temporary registration
  /^DF[A-Z0-9]{5,13}$/, // defence vehicles
  /^(BP|NP)[A-Z0-9]{5,13}$/, // Bhutan / Nepal vehicles
];

/** Null when the number matches a format the portal accepts. */
export function vehicleNoError(raw: string | null | undefined): string | null {
  const v = normalizeVehicleNo(raw);
  if (!v) return "Enter the vehicle number";
  if (v.length < 7 || v.length > 15 || !VEHICLE_PATTERNS.some((re) => re.test(v))) {
    return `Vehicle number ${v} is not in a format the portal accepts: use e.g. MH12AB1234 (state, RTO, series, 4 digits), ` +
      "MH121234, ABC1234, 22BH1234AA (Bharat series) or a temporary number starting with TR";
  }
  return null;
}

/* ───────── IST dates ───────── */

function toTime(d: Date | string): number {
  return typeof d === "string" ? Date.parse(d) : d.getTime();
}

/** Calendar day in IST, YYYY-MM-DD ("" for an invalid date). */
export function istDay(d: Date | string): string {
  const t = toTime(d);
  return Number.isFinite(t) ? new Date(t + IST_OFFSET_MS).toISOString().slice(0, 10) : "";
}

/** YYYY-MM-DD plus n days. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function istDayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000+05:30`);
}

/** Midnight IST at the end of the day (23:59:59.999). */
export function istDayEnd(day: string): Date {
  return new Date(`${day}T23:59:59.999+05:30`);
}

/** "YYYY-MM-DDTHH:mm" in IST, the value a datetime-local input expects. */
export function istDateTimeInput(d: Date | string | null | undefined): string {
  if (!d) return "";
  const t = toTime(d);
  if (!Number.isFinite(t)) return "";
  return new Date(t + IST_OFFSET_MS).toISOString().slice(0, 16);
}

/**
 * Parses a datetime-local value ("2026-12-24T14:30", read as IST) or a full ISO timestamp with an
 * offset. Null when empty or not a real date and time.
 */
export function parseIstDateTime(raw: string | null | undefined): Date | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/.exec(s);
  if (local) {
    const [, day, hh, mm, ss] = local;
    const d = new Date(`${day}T${hh}:${mm}:${ss ?? "00"}+05:30`);
    if (isNaN(d.getTime()) || istDateTimeInput(d) !== `${day}T${hh}:${mm}`) return null;
    return d;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) {
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * A date-only value ("YYYY-MM-DD", or a timestamp) as the app stores document dates:
 * UTC midnight of the IST calendar day. Null when empty or invalid.
 */
export function parseDay(raw: string | Date | null | undefined): Date | null {
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : new Date(`${istDay(raw)}T00:00:00.000Z`);
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00.000Z`);
    return isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(`${istDay(new Date(t))}T00:00:00.000Z`) : null;
}

/** dd/mm/yyyy (IST), the portal's date format. Empty when missing. */
export function nicDate(d: Date | string | null | undefined): string {
  if (!d) return "";
  const t = toTime(d);
  if (!Number.isFinite(t)) return "";
  const [y, m, day] = istDay(new Date(t)).split("-");
  return `${day}/${m}/${y}`;
}

/* ───────── validity, cancel and extension ───────── */

export function kmPerDay(o: { vehicleType?: string | null; transMode?: string | null } = {}): number {
  return o.vehicleType === "ODC" || o.transMode === "SHIP" ? KM_PER_DAY_ODC : KM_PER_DAY_REGULAR;
}

/** Days of validity: one per `perDay` km or part of it, at least one. */
export function validityDays(distanceKm: number | null | undefined, perDay: number = KM_PER_DAY_REGULAR): number {
  const km = Math.max(0, Math.ceil(Number(distanceKm) || 0));
  return Math.max(1, Math.ceil(km / perDay));
}

/**
 * Valid-until time for a bill whose validity starts at `start` (generation with Part-B, or the first
 * Part-B entry). Each day ends at midnight of the following day (Rule 138(10)): a bill for 150 km
 * generated at 14:00 on the 24th is valid until 23:59 on the 25th.
 */
export function validUntilFrom(
  start: Date,
  distanceKm: number | null | undefined,
  o: { vehicleType?: string | null; transMode?: string | null } = {},
): Date {
  return istDayEnd(addDays(istDay(start), validityDays(distanceKm, kmPerDay(o))));
}

/** Last moment the portal can still extend a bill generated at `ewbDate`. */
export function maxValidUntil(ewbDate: Date): Date {
  return istDayEnd(addDays(istDay(ewbDate), MAX_VALIDITY_DAYS));
}

export function cancelDeadline(ewbDate: Date): Date {
  return new Date(ewbDate.getTime() + CANCEL_WINDOW_HOURS * HOUR_MS);
}

/** Null when a bill generated at `ewbDate` can be cancelled at `at`; otherwise why not. */
export function cancelBlocker(ewbDate: Date | null | undefined, at: Date): string | null {
  if (!ewbDate) return "The e-way bill has no generation time";
  if (at.getTime() < ewbDate.getTime()) return "The cancellation time is before the e-way bill was generated";
  const deadline = cancelDeadline(ewbDate);
  if (at.getTime() > deadline.getTime()) {
    return `An e-way bill can be cancelled only within ${CANCEL_WINDOW_HOURS} hours of generation; the window closed on ${fmtDateTime(deadline)}`;
  }
  return null;
}

export function extensionWindow(validUntil: Date): { opensAt: Date; closesAt: Date } {
  return {
    opensAt: new Date(validUntil.getTime() - EXTENSION_WINDOW_HOURS * HOUR_MS),
    closesAt: new Date(validUntil.getTime() + EXTENSION_WINDOW_HOURS * HOUR_MS),
  };
}

/** Null when validity ending at `validUntil` can be extended at `at`; otherwise why not. */
export function extensionBlocker(validUntil: Date | null | undefined, at: Date): string | null {
  if (!validUntil) return "Validity has not started: enter Part-B (vehicle details) first";
  const { opensAt, closesAt } = extensionWindow(validUntil);
  if (at.getTime() < opensAt.getTime()) {
    return `Validity can be extended only from ${EXTENSION_WINDOW_HOURS} hours before it expires (from ${fmtDateTime(opensAt)})`;
  }
  if (at.getTime() > closesAt.getTime()) {
    return `Validity can be extended only up to ${EXTENSION_WINDOW_HOURS} hours after it expired; the window closed on ${fmtDateTime(closesAt)}`;
  }
  return null;
}

/** New validity after an extension made at `at` for the distance still to cover, capped at 360 days from generation. */
export function extendedValidUntil(
  at: Date,
  remainingKm: number,
  o: { vehicleType?: string | null; transMode?: string | null } = {},
  ewbDate?: Date | null,
): Date {
  const next = validUntilFrom(at, remainingKm, o);
  if (!ewbDate) return next;
  const cap = maxValidUntil(ewbDate);
  return next.getTime() > cap.getTime() ? cap : next;
}

/* ───────── status ───────── */

export type EwbDisplayStatus = "DRAFT" | "PART_B_PENDING" | "ACTIVE" | "EXPIRED" | "CANCELLED";

/** EXPIRED is derived: a generated bill whose validity has run out. */
export function ewbDisplayStatus(e: { status: string; validUntil?: Date | string | null }, now: Date = new Date()): EwbDisplayStatus {
  if (e.status === "DRAFT") return "DRAFT";
  if (e.status === "CANCELLED") return "CANCELLED";
  if (!e.validUntil) return "PART_B_PENDING";
  return toTime(e.validUntil) < now.getTime() ? "EXPIRED" : "ACTIVE";
}

/** Badge tone key (statusTone) and label for each display status. */
export const EWB_DISPLAY: Record<EwbDisplayStatus, { label: string; tone: string }> = {
  DRAFT: { label: "Draft", tone: "DRAFT" },
  PART_B_PENDING: { label: "Part-B pending", tone: "PENDING" },
  ACTIVE: { label: "Active", tone: "ACTIVE" },
  EXPIRED: { label: "Expired", tone: "EXPIRED" },
  CANCELLED: { label: "Cancelled", tone: "CANCELLED" },
};

/** "5 h 20 min", "2 days 3 h" — for countdowns. */
export function durationText(ms: number): string {
  const total = Math.max(0, Math.round(Math.abs(ms) / 60_000));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const mins = total % 60;
  if (days) return `${days} day${days === 1 ? "" : "s"}${hours ? ` ${hours} h` : ""}`;
  if (hours) return `${hours} h${mins ? ` ${mins} min` : ""}`;
  return `${mins} min`;
}

/* ───────── when is one needed ───────── */

export type EwbThresholds = { interState: number; intraState: number };
export const DEFAULT_THRESHOLDS: EwbThresholds = { interState: DEFAULT_EWB_THRESHOLD, intraState: DEFAULT_EWB_THRESHOLD };

function amountSetting(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Thresholds from the environment: EWAY_BILL_THRESHOLD (default ₹50,000) and, for movements within
 * one state, EWAY_BILL_INTRA_STATE_THRESHOLD (defaults to the main one; several states use a higher limit).
 */
export function ewbThresholds(env: Record<string, string | undefined> = {}): EwbThresholds {
  const main = amountSetting(env.EWAY_BILL_THRESHOLD) ?? DEFAULT_EWB_THRESHOLD;
  return { interState: main, intraState: amountSetting(env.EWAY_BILL_INTRA_STATE_THRESHOLD) ?? main };
}

export type EwbRequirement = {
  required: boolean;
  basis: "VALUE" | "JOB_WORK" | "NONE";
  value: number;
  threshold: number;
  interState: boolean;
  /** One line for the UI. */
  message: string;
};

/**
 * Rule 138(1): needed when the consignment value (including GST) exceeds the threshold. Goods sent
 * by a principal to a job worker in another state need one irrespective of value.
 */
export function ewbRequirement(
  x: {
    value: number;
    fromStateCode?: number | null; toStateCode?: number | null;
    actFromStateCode?: number | null; actToStateCode?: number | null;
    subSupplyType?: string | null;
  },
  t: EwbThresholds = DEFAULT_THRESHOLDS,
): EwbRequirement {
  const from = x.actFromStateCode || x.fromStateCode || null;
  const to = x.actToStateCode || x.toStateCode || null;
  const interState = Boolean(from && to && from !== to);
  const threshold = from && to && !interState ? t.intraState : t.interState;
  const value = r2(Number(x.value) || 0);
  if (x.subSupplyType === "JOB_WORK" && interState) {
    return {
      required: true, basis: "JOB_WORK", value, threshold, interState,
      message: "Required irrespective of value: goods sent to a job worker in another state (Rule 138(1), second proviso).",
    };
  }
  if (value > threshold) {
    return {
      required: true, basis: "VALUE", value, threshold, interState,
      message: `Required: consignment value ${fmtMoney(value)} exceeds ${fmtMoney(threshold)} (Rule 138(1)).`,
    };
  }
  return {
    required: false, basis: "NONE", value, threshold, interState,
    message: `Not required: consignment value ${fmtMoney(value)} does not exceed ${fmtMoney(threshold)}. You can still generate one voluntarily.`,
  };
}

/* ───────── documents ───────── */

export type EwbItemLike = {
  itemId?: number | null;
  productName: string;
  description?: string | null;
  hsnCode?: string | null;
  qty: number;
  uom?: string | null;
  taxableValue: number;
  cgstRate: number;
  sgstRate: number;
  igstRate: number;
  cessRate: number;
};

/** An e-way bill as plain values (numbers, not Decimals). */
export type EwbDocLike = {
  docType: string;
  docNo: string;
  docDate: Date | string | null;
  supplyType: string;
  subSupplyType: string;
  subSupplyDesc?: string | null;
  transactionType?: string | null;
  fromGstin?: string | null;
  fromName: string;
  fromAddress1?: string | null;
  fromAddress2?: string | null;
  fromPlace?: string | null;
  fromPincode?: string | null;
  fromStateCode?: number | null;
  actFromStateCode?: number | null;
  toGstin?: string | null;
  toName: string;
  toAddress1?: string | null;
  toAddress2?: string | null;
  toPlace?: string | null;
  toPincode?: string | null;
  toStateCode?: number | null;
  actToStateCode?: number | null;
  taxableValue: number;
  cgst: number;
  sgst: number;
  igst: number;
  cess: number;
  otherValue: number;
  totalValue: number;
  mainHsn?: string | null;
  transMode?: string | null;
  vehicleNo?: string | null;
  vehicleType?: string | null;
  transporterId?: string | null;
  transporterName?: string | null;
  transDocNo?: string | null;
  transDocDate?: Date | string | null;
  distanceKm?: number | null;
  items: EwbItemLike[];
};

type Numeric = number | string | { toString(): string } | null | undefined;
const n0 = (v: Numeric) => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
export const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
export const r3 = (x: number) => Math.round((x + Number.EPSILON) * 1000) / 1000;

type Loose<T> = { [K in keyof T]?: T[K] extends number ? Numeric : T[K] extends number | null | undefined ? Numeric : T[K] };

/** Plain values from a stored row (Prisma Decimals and nulls allowed). */
export function asEwbDoc(row: Loose<Omit<EwbDocLike, "items">> & { items?: Loose<EwbItemLike>[] | null }): EwbDocLike {
  const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const st = (v: Numeric) => (v === null || v === undefined || v === "" ? null : n0(v));
  return {
    docType: s(row.docType) ?? "", docNo: s(row.docNo) ?? "", docDate: (row.docDate as Date | string | null | undefined) ?? null,
    supplyType: s(row.supplyType) ?? "OUTWARD", subSupplyType: s(row.subSupplyType) ?? "SUPPLY",
    subSupplyDesc: s(row.subSupplyDesc), transactionType: s(row.transactionType) ?? "REGULAR",
    fromGstin: s(row.fromGstin), fromName: s(row.fromName) ?? "", fromAddress1: s(row.fromAddress1), fromAddress2: s(row.fromAddress2),
    fromPlace: s(row.fromPlace), fromPincode: s(row.fromPincode), fromStateCode: st(row.fromStateCode), actFromStateCode: st(row.actFromStateCode),
    toGstin: s(row.toGstin), toName: s(row.toName) ?? "", toAddress1: s(row.toAddress1), toAddress2: s(row.toAddress2),
    toPlace: s(row.toPlace), toPincode: s(row.toPincode), toStateCode: st(row.toStateCode), actToStateCode: st(row.actToStateCode),
    taxableValue: n0(row.taxableValue), cgst: n0(row.cgst), sgst: n0(row.sgst), igst: n0(row.igst), cess: n0(row.cess),
    otherValue: n0(row.otherValue), totalValue: n0(row.totalValue), mainHsn: s(row.mainHsn),
    transMode: s(row.transMode), vehicleNo: s(row.vehicleNo), vehicleType: s(row.vehicleType) ?? "REGULAR",
    transporterId: s(row.transporterId), transporterName: s(row.transporterName), transDocNo: s(row.transDocNo),
    transDocDate: (row.transDocDate as Date | string | null | undefined) ?? null, distanceKm: st(row.distanceKm),
    items: (row.items ?? []).map((it) => ({
      itemId: it.itemId === null || it.itemId === undefined ? null : n0(it.itemId),
      productName: s(it.productName) ?? "", description: s(it.description), hsnCode: s(it.hsnCode), qty: n0(it.qty), uom: s(it.uom),
      taxableValue: n0(it.taxableValue), cgstRate: n0(it.cgstRate), sgstRate: n0(it.sgstRate), igstRate: n0(it.igstRate), cessRate: n0(it.cessRate),
    })),
  };
}

export type EwbTotals = { taxableValue: number; cgst: number; sgst: number; igst: number; cess: number; otherValue: number; totalValue: number };

/** Header values from the items: tax per line rounded to paise, then summed. */
export function totalsFromItems(items: Pick<EwbItemLike, "taxableValue" | "cgstRate" | "sgstRate" | "igstRate" | "cessRate">[], otherValue = 0): EwbTotals {
  let taxable = 0, cgst = 0, sgst = 0, igst = 0, cess = 0;
  for (const it of items) {
    const tv = r2(n0(it.taxableValue));
    taxable += tv;
    cgst += r2((tv * n0(it.cgstRate)) / 100);
    sgst += r2((tv * n0(it.sgstRate)) / 100);
    igst += r2((tv * n0(it.igstRate)) / 100);
    cess += r2((tv * n0(it.cessRate)) / 100);
  }
  const other = r2(n0(otherValue));
  const t = { taxableValue: r2(taxable), cgst: r2(cgst), sgst: r2(sgst), igst: r2(igst), cess: r2(cess), otherValue: other, totalValue: 0 };
  t.totalValue = r2(t.taxableValue + t.cgst + t.sgst + t.igst + t.cess + t.otherValue);
  return t;
}

const digitsOnly = (v: string | null | undefined) => String(v ?? "").replace(/\D/g, "");
const isService = (hsn: string) => hsn.startsWith("99");

/** HSN of the goods with the largest taxable value. */
export function mainHsnOf(items: Pick<EwbItemLike, "hsnCode" | "taxableValue">[]): string | null {
  const sums = new Map<string, number>();
  for (const it of items) {
    const h = digitsOnly(it.hsnCode);
    if (!h || isService(h)) continue;
    sums.set(h, (sums.get(h) ?? 0) + n0(it.taxableValue));
  }
  let best: string | null = null;
  let bestValue = -1;
  for (const [h, v] of sums) if (v > bestValue) { best = h; bestValue = v; }
  return best;
}

/** Part-B is present when road has a vehicle, or rail / air / ship has a transport document. */
export function hasPartB(d: Pick<EwbDocLike, "transMode" | "vehicleNo" | "transDocNo">): boolean {
  if (!d.transMode) return false;
  return d.transMode === "ROAD" ? Boolean(normalizeVehicleNo(d.vehicleNo)) : Boolean(String(d.transDocNo ?? "").trim());
}

/* ───────── text the portal accepts ───────── */

/** Printable ASCII only, single spaces, cut to the portal's field length. */
export function portalText(raw: unknown, max: number): string {
  const s = String(raw ?? "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, "'").replace(/[\u2013\u2014]/g, "-").replace(/\u20B9/g, "Rs ")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/["\\<>{}|^~`]/g, " ")
    .replace(/\s+/g, " ").trim();
  return s.slice(0, max).trim();
}

/** Document numbers: letters, digits, "/" and "-", at most 16 characters. */
export function portalDocNo(raw: unknown): string {
  return String(raw ?? "").replace(/[^A-Za-z0-9/-]/g, "").slice(0, 16);
}

export const DOC_NO_REGEX = /^[A-Za-z1-9][A-Za-z0-9/-]{0,15}$/;
export const TRANS_DOC_NO_REGEX = /^[A-Za-z0-9/-]{1,15}$/;
export const TRANSPORTER_ID_REGEX = /^\d{2}[0-9A-Z]{13}$/;
export const PIN_REGEX = /^[1-9]\d{5}$/;
export const EWB_NO_REGEX = /^\d{12}$/;

/** "3310 0987 6543" / "3310-0987-6543" → "331009876543". */
export function normalizeEwbNo(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[\s-]/g, "");
}

/** First digit of PIN codes in each state (postal zones); a mismatch is flagged before the portal rejects it. */
const PIN_ZONES: Record<number, string> = {
  1: "1", 2: "1", 3: "1", 4: "1", 5: "2", 6: "1", 7: "1", 8: "3", 9: "2", 10: "8", 11: "7", 12: "7", 13: "7", 14: "7",
  15: "7", 16: "7", 17: "7", 18: "7", 19: "7", 20: "8", 21: "7", 22: "4", 23: "4", 24: "3", 25: "3", 26: "3", 27: "4",
  29: "5", 30: "4", 31: "6", 32: "6", 33: "6", 34: "56", 35: "7", 36: "5", 37: "5", 38: "1",
};

export function pinMatchesState(pin: string | null | undefined, stateCode: number | null | undefined): boolean {
  const p = String(pin ?? "");
  if (!PIN_REGEX.test(p) || !stateCode) return true;
  const zones = PIN_ZONES[stateCode];
  return !zones || zones.includes(p[0]);
}

export function stateText(code: number | null | undefined): string {
  if (!code) return "-";
  const name = GST_STATES[code];
  return name ? `${String(code).padStart(2, "0")} ${name}` : String(code);
}

const IGST_RATES = new Set([0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40]);
const HALF_RATES = new Set([0, 0.05, 0.125, 0.5, 0.75, 1.5, 2.5, 3, 3.75, 6, 9, 14, 20]);

/* ───────── validation ───────── */

export type EwbIssue = { field: string; message: string };
export type EwbCheck = { errors: EwbIssue[]; warnings: EwbIssue[]; requirement: EwbRequirement; partB: boolean };

export type EwbCheckOptions = {
  now?: Date;
  thresholds?: EwbThresholds;
  /** Our GSTIN: the supplier for outward bills, the recipient for inward ones. */
  ownGstin?: string | null;
};

function gstinIssues(field: string, label: string, raw: string | null | undefined, stateCode: number | null | undefined, allowUrp: boolean, out: EwbCheck) {
  const g = String(raw ?? "").trim().toUpperCase();
  if (!g) {
    out.errors.push({ field, message: `${label}: enter the GSTIN${allowUrp ? ' or "URP" for an unregistered person' : ""}` });
    return;
  }
  if (g === "URP") {
    if (!allowUrp) out.errors.push({ field, message: `${label}: a GSTIN is required here` });
    return;
  }
  const strict = checkGstin(g, true);
  if (!strict.ok) {
    const loose = checkGstin(g, false);
    if (!loose.ok) {
      out.errors.push({ field, message: `${label}: ${loose.error}` });
      return;
    }
    out.warnings.push({ field, message: `${label}: ${strict.error}` });
  }
  if (stateCode && Number(g.slice(0, 2)) !== stateCode) {
    out.errors.push({ field: field.replace("Gstin", "StateCode"), message: `${label}: GSTIN ${g} belongs to state ${g.slice(0, 2)}, but the state code is ${String(stateCode).padStart(2, "0")}` });
  }
}

function partyIssues(side: "from" | "to", d: EwbDocLike, out: EwbCheck, exportImport: boolean) {
  const label = side === "from" ? "From" : "To";
  const name = side === "from" ? d.fromName : d.toName;
  const pin = String((side === "from" ? d.fromPincode : d.toPincode) ?? "").trim();
  const state = side === "from" ? d.fromStateCode : d.toStateCode;
  const actState = side === "from" ? d.actFromStateCode : d.actToStateCode;
  if (!String(name ?? "").trim()) out.errors.push({ field: `${side}Name`, message: `${label}: enter the trade name` });
  if (!pin) out.errors.push({ field: `${side}Pincode`, message: `${label}: enter the PIN code` });
  else if (exportImport && pin === "999999") { /* place outside India */ }
  else if (!PIN_REGEX.test(pin)) out.errors.push({ field: `${side}Pincode`, message: `${label}: PIN code must be 6 digits and not start with 0` });
  else if (!pinMatchesState(pin, actState || state)) {
    out.warnings.push({ field: `${side}Pincode`, message: `${label}: PIN code ${pin} does not belong to ${stateText(actState || state)}; the portal rejects a PIN outside the state` });
  }
  if (!state) out.errors.push({ field: `${side}StateCode`, message: `${label}: select the state` });
  else if (!GST_STATES[state] && !(exportImport && state === 99)) out.errors.push({ field: `${side}StateCode`, message: `${label}: ${state} is not a GST state code` });
  if (actState && !GST_STATES[actState] && !(exportImport && actState === 99)) {
    out.errors.push({ field: `${side === "from" ? "actFrom" : "actTo"}StateCode`, message: `${label}: ${actState} is not a GST state code` });
  }
}

/**
 * Field checks before generation or JSON export. Errors block (the portal would reject the bill);
 * warnings are worth a second look. Fields are keyed for inline display in the form.
 */
export function validateEwb(d: EwbDocLike, opts: EwbCheckOptions = {}): EwbCheck {
  const now = opts.now ?? new Date();
  const out: EwbCheck = {
    errors: [], warnings: [], partB: hasPartB(d),
    requirement: ewbRequirement({ ...d, value: d.totalValue }, opts.thresholds ?? DEFAULT_THRESHOLDS),
  };
  const err = (field: string, message: string) => out.errors.push({ field, message });
  const warn = (field: string, message: string) => out.warnings.push({ field, message });

  // document and reason for transportation
  const supply = d.supplyType === "INWARD" ? "INWARD" : "OUTWARD";
  if (d.supplyType !== "OUTWARD" && d.supplyType !== "INWARD") err("supplyType", "Select outward or inward");
  const sub = d.subSupplyType as EwbSubSupplyTypeKey;
  if (!EWB_SUB_SUPPLY_TYPES.some((o) => o.value === sub)) err("subSupplyType", "Select the reason for transportation");
  else if (!SUB_TYPES_BY_SUPPLY[supply].includes(sub)) {
    err("subSupplyType", `"${optLabel(EWB_SUB_SUPPLY_TYPES, sub)}" is not available for ${supply.toLowerCase()} movements`);
  } else if (sub === "IMPORT") {
    err("subSupplyType", "Imports move on a bill of entry: generate that e-way bill on the portal");
  } else if (!DOC_TYPES_BY_SUB_TYPE[sub].includes(d.docType as EwbDocTypeKey)) {
    err("docType", `A ${optLabel(EWB_DOC_TYPES, d.docType).toLowerCase()} cannot be used for "${optLabel(EWB_SUB_SUPPLY_TYPES, sub)}"; use ${DOC_TYPES_BY_SUB_TYPE[sub].map((t) => optLabel(EWB_DOC_TYPES, t).toLowerCase()).join(" or ")}`);
  }
  if (sub === "OTHERS") {
    const desc = String(d.subSupplyDesc ?? "").trim();
    if (!desc) err("subSupplyDesc", 'Describe the reason when it is "Others" (e.g. Repair)');
    else if (desc.length > 20) err("subSupplyDesc", "The reason description can be at most 20 characters");
  }
  const docNo = String(d.docNo ?? "").trim();
  if (!docNo) err("docNo", "Enter the document number");
  else if (!DOC_NO_REGEX.test(docNo)) err("docNo", "Document number: up to 16 letters, digits, / or -, not starting with 0, / or -");
  const docDay = d.docDate ? istDay(d.docDate) : "";
  if (!docDay) err("docDate", "Enter the document date");
  else {
    const today = istDay(now);
    if (docDay > today) err("docDate", "The document date cannot be in the future");
    else if (docDay < addDays(today, -OLD_DOC_WARNING_DAYS)) warn("docDate", `The document is more than ${OLD_DOC_WARNING_DAYS} days old; the portal may not accept it`);
  }

  // parties
  const exportImport = sub === "EXPORT" || sub === "IMPORT";
  gstinIssues("fromGstin", "From", d.fromGstin, d.fromStateCode, supply === "INWARD", out);
  gstinIssues("toGstin", "To", d.toGstin, d.toStateCode, supply === "OUTWARD", out);
  if (opts.ownGstin) {
    const own = opts.ownGstin.trim().toUpperCase();
    const userGstin = String((supply === "OUTWARD" ? d.fromGstin : d.toGstin) ?? "").trim().toUpperCase();
    if (userGstin && userGstin !== own) {
      err(supply === "OUTWARD" ? "fromGstin" : "toGstin", `${supply === "OUTWARD" ? "From" : "To"} GSTIN must be your GSTIN ${own} for ${supply.toLowerCase()} movements`);
    }
  }
  partyIssues("from", d, out, exportImport);
  partyIssues("to", d, out, exportImport);
  const tt = d.transactionType ?? "REGULAR";
  const shipElsewhere = Boolean(d.actToStateCode && d.toStateCode && d.actToStateCode !== d.toStateCode);
  const dispatchElsewhere = Boolean(d.actFromStateCode && d.fromStateCode && d.actFromStateCode !== d.fromStateCode);
  if (shipElsewhere && (tt === "REGULAR" || tt === "BILL_FROM_DISPATCH_FROM")) {
    warn("transactionType", 'The ship-to state differs from the bill-to state: use "Bill to - ship to"');
  }
  if (dispatchElsewhere && (tt === "REGULAR" || tt === "BILL_TO_SHIP_TO")) {
    warn("transactionType", 'The dispatch-from state differs from the supplier state: use "Bill from - dispatch from"');
  }

  // items and values
  if (!d.items.length) err("items", "Add at least one item");
  if (d.items.length > MAX_ITEMS) err("items", `The portal takes at most ${MAX_ITEMS} items per e-way bill`);
  const interSupply = Boolean(d.fromStateCode && d.toStateCode && d.fromStateCode !== d.toStateCode);
  let goods = 0;
  d.items.forEach((it, i) => {
    const at = `items.${i}`;
    const row = `Item ${i + 1}`;
    if (!String(it.productName ?? "").trim()) err(`${at}.productName`, `${row}: enter the product name`);
    const hsn = String(it.hsnCode ?? "").trim();
    if (!hsn) err(`${at}.hsnCode`, `${row}: enter the HSN code`);
    else if (!/^\d{4,8}$/.test(hsn)) err(`${at}.hsnCode`, `${row}: HSN code must be 4 to 8 digits`);
    else if (!isService(hsn)) goods++;
    if (!(it.qty >= 0)) err(`${at}.qty`, `${row}: quantity cannot be negative`);
    else if (it.qty === 0) warn(`${at}.qty`, `${row}: quantity is zero`);
    if (!toUqc(it.uom).known) warn(`${at}.uom`, `${row}: unit "${it.uom || "-"}" is not a portal unit; it will be sent as OTH`);
    if (!(it.taxableValue >= 0)) err(`${at}.taxableValue`, `${row}: taxable value cannot be negative`);
    if (n0(it.cgstRate) !== n0(it.sgstRate)) err(`${at}.cgstRate`, `${row}: CGST and SGST rates must be equal`);
    if (n0(it.igstRate) > 0 && (n0(it.cgstRate) > 0 || n0(it.sgstRate) > 0)) err(`${at}.igstRate`, `${row}: charge either IGST or CGST + SGST, not both`);
    if (!IGST_RATES.has(n0(it.igstRate))) warn(`${at}.igstRate`, `${row}: ${n0(it.igstRate)}% is not a standard IGST rate`);
    if (!HALF_RATES.has(n0(it.cgstRate))) warn(`${at}.cgstRate`, `${row}: ${n0(it.cgstRate)}% is not a standard CGST / SGST rate`);
    if (interSupply && (n0(it.cgstRate) > 0 || n0(it.sgstRate) > 0)) warn(`${at}.cgstRate`, `${row}: an inter-state supply normally carries IGST, not CGST + SGST`);
    if (!interSupply && d.fromStateCode && d.toStateCode && n0(it.igstRate) > 0) warn(`${at}.igstRate`, `${row}: IGST on a supply within one state (fine only for SEZ supplies)`);
    if (n0(it.cessRate) < 0 || n0(it.cessRate) > 400) err(`${at}.cessRate`, `${row}: cess rate is out of range`);
  });
  if (d.items.length && !goods && !d.items.some((it) => !/^\d{4,8}$/.test(String(it.hsnCode ?? "").trim()))) {
    err("items", "An e-way bill cannot carry only services (HSN 99...): add the goods being moved");
  }
  const sum = totalsFromItems(d.items, d.otherValue);
  if (!(d.totalValue > 0)) err("totalValue", "The total value must be more than zero");
  if (Math.abs(sum.taxableValue - r2(d.taxableValue)) > 1) {
    err("taxableValue", `Item taxable values add up to ${fmtMoney(sum.taxableValue)} but the total taxable value is ${fmtMoney(d.taxableValue)}`);
  }
  for (const [key, label] of [["cgst", "CGST"], ["sgst", "SGST"], ["igst", "IGST"], ["cess", "Cess"]] as const) {
    if (Math.abs(sum[key] - r2(n0(d[key]))) > 1) {
      warn(key, `${label} ${fmtMoney(d[key])} differs from the item rates (${fmtMoney(sum[key])})`);
    }
  }
  const headerTotal = r2(n0(d.taxableValue) + n0(d.cgst) + n0(d.sgst) + n0(d.igst) + n0(d.cess) + n0(d.otherValue));
  if (Math.abs(headerTotal - r2(d.totalValue)) > 1) {
    err("totalValue", `Total value ${fmtMoney(d.totalValue)} does not equal taxable value + taxes + other charges (${fmtMoney(headerTotal)})`);
  }

  // transport
  const km = d.distanceKm ?? 0;
  if (!km || km < 1) err("distanceKm", "Enter the approximate distance in km");
  else if (km > MAX_DISTANCE_KM) err("distanceKm", `The distance can be at most ${MAX_DISTANCE_KM} km`);
  else if (d.fromPincode && d.fromPincode === d.toPincode && km > SAME_PIN_MAX_KM) {
    err("distanceKm", `From and to PIN codes are the same: the portal allows at most ${SAME_PIN_MAX_KM} km`);
  }
  const tid = String(d.transporterId ?? "").trim().toUpperCase();
  if (tid && !TRANSPORTER_ID_REGEX.test(tid)) err("transporterId", "Transporter ID must be the transporter's 15-character GSTIN or TRANSIN");
  const mode = d.transMode ?? "";
  if (mode && !EWB_TRANS_MODES.some((m) => m.value === mode)) err("transMode", "Select the mode of transport");
  const vehicle = normalizeVehicleNo(d.vehicleNo);
  const transDocNo = String(d.transDocNo ?? "").trim();
  if (!mode) {
    if (vehicle || transDocNo) err("transMode", "Select the mode of transport for the vehicle / transport document");
    else if (!tid) err("transporterId", "Without Part-B (vehicle or transport document) enter the transporter ID so the transporter can add Part-B");
    else warn("transMode", "Part-B is not entered: validity starts only when the vehicle is added, and goods must not move before that (except up to 50 km to the transporter within the state)");
  } else if (mode === "ROAD") {
    const v = vehicleNoError(d.vehicleNo);
    if (v) err("vehicleNo", v);
  } else {
    if (!transDocNo) err("transDocNo", `Enter the ${mode === "RAIL" ? "railway receipt" : mode === "AIR" ? "airway bill" : "bill of lading"} number`);
    if (!d.transDocDate) err("transDocDate", "Enter the transport document date");
    if (vehicle) { const v = vehicleNoError(vehicle); if (v) err("vehicleNo", v); }
  }
  if (transDocNo && !TRANS_DOC_NO_REGEX.test(transDocNo)) err("transDocNo", "Transport document number: up to 15 letters, digits, / or -");
  const td = d.transDocDate ? istDay(d.transDocDate) : "";
  if (d.transDocDate && !td) err("transDocDate", "The transport document date is not a valid date");
  if (td) {
    if (td > istDay(now)) err("transDocDate", "The transport document date cannot be in the future");
    else if (docDay && td < docDay) err("transDocDate", "The transport document date cannot be before the document date");
  }
  if (d.vehicleType === "ODC" && mode && mode !== "ROAD") warn("vehicleType", "Over dimensional cargo applies to road transport");
  return out;
}

/* ───────── NIC bulk-generation JSON ───────── */

export type NicItem = {
  itemNo: number; productName: string; productDesc: string; hsnCode: number; quantity: number; qtyUnit: string;
  taxableAmount: number; sgstRate: number; cgstRate: number; igstRate: number; cessRate: number; cessNonAdvol: number;
};

export type NicBill = {
  userGstin: string; supplyType: "O" | "I"; subSupplyType: number; subSupplyDesc: string; docType: string; docNo: string; docDate: string;
  transType: number;
  fromGstin: string; fromTrdName: string; fromAddr1: string; fromAddr2: string; fromPlace: string; fromPincode: number;
  fromStateCode: number; actualFromStateCode: number;
  toGstin: string; toTrdName: string; toAddr1: string; toAddr2: string; toPlace: string; toPincode: number;
  toStateCode: number; actualToStateCode: number;
  totalValue: number; cgstValue: number; sgstValue: number; igstValue: number; cessValue: number;
  TotNonAdvolVal: number; OthValue: number; totInvValue: number;
  transMode: number | ""; transDistance: number; transporterName: string; transporterId: string;
  transDocNo: string; transDocDate: string; vehicleNo: string; vehicleType: "R" | "O";
  mainHsnCode: number; itemList: NicItem[];
};

export type NicJson = { version: string; billLists: NicBill[] };

const gstinOrUrp = (g: string | null | undefined) => String(g ?? "").trim().toUpperCase() || "URP";

/** One bill in the portal's bulk-generation layout (field names and codes as the NIC tool writes them). */
export function buildNicBill(d: EwbDocLike): NicBill {
  const partB = hasPartB(d);
  const inward = d.supplyType === "INWARD";
  const mainHsn = digitsOnly(d.mainHsn) || mainHsnOf(d.items) || "";
  return {
    userGstin: gstinOrUrp(inward ? d.toGstin : d.fromGstin),
    supplyType: inward ? "I" : "O",
    subSupplyType: codeOf(EWB_SUB_SUPPLY_TYPES, d.subSupplyType) ?? 8,
    subSupplyDesc: d.subSupplyType === "OTHERS" ? portalText(d.subSupplyDesc, 20) : "",
    docType: d.docType,
    docNo: portalDocNo(d.docNo),
    docDate: nicDate(d.docDate),
    transType: codeOf(EWB_TRANSACTION_TYPES, d.transactionType ?? "REGULAR") ?? 1,
    fromGstin: gstinOrUrp(d.fromGstin),
    fromTrdName: portalText(d.fromName, 100),
    fromAddr1: portalText(d.fromAddress1, 120),
    fromAddr2: portalText(d.fromAddress2, 120),
    fromPlace: portalText(d.fromPlace, 50),
    fromPincode: Number(digitsOnly(d.fromPincode)) || 0,
    fromStateCode: d.fromStateCode ?? 0,
    actualFromStateCode: d.actFromStateCode || d.fromStateCode || 0,
    toGstin: gstinOrUrp(d.toGstin),
    toTrdName: portalText(d.toName, 100),
    toAddr1: portalText(d.toAddress1, 120),
    toAddr2: portalText(d.toAddress2, 120),
    toPlace: portalText(d.toPlace, 50),
    toPincode: Number(digitsOnly(d.toPincode)) || 0,
    toStateCode: d.toStateCode ?? 0,
    actualToStateCode: d.actToStateCode || d.toStateCode || 0,
    totalValue: r2(d.taxableValue),
    cgstValue: r2(d.cgst),
    sgstValue: r2(d.sgst),
    igstValue: r2(d.igst),
    cessValue: r2(d.cess),
    TotNonAdvolVal: 0,
    OthValue: r2(d.otherValue),
    totInvValue: r2(d.totalValue),
    transMode: partB ? codeOf(EWB_TRANS_MODES, d.transMode) ?? "" : "",
    transDistance: Math.round(d.distanceKm ?? 0),
    transporterName: portalText(d.transporterName, 100),
    transporterId: String(d.transporterId ?? "").trim().toUpperCase(),
    transDocNo: portalText(d.transDocNo, 15),
    transDocDate: String(d.transDocNo ?? "").trim() && d.transDocDate ? nicDate(d.transDocDate) : "",
    vehicleNo: partB ? normalizeVehicleNo(d.vehicleNo) : "",
    vehicleType: d.vehicleType === "ODC" ? "O" : "R",
    mainHsnCode: Number(mainHsn) || 0,
    itemList: d.items.map((it, i) => ({
      itemNo: i + 1,
      productName: portalText(it.productName, 100),
      productDesc: portalText(it.description || it.productName, 100),
      hsnCode: Number(digitsOnly(it.hsnCode)) || 0,
      quantity: r3(n0(it.qty)),
      qtyUnit: toUqc(it.uom).code,
      taxableAmount: r2(n0(it.taxableValue)),
      sgstRate: n0(it.sgstRate),
      cgstRate: n0(it.cgstRate),
      igstRate: n0(it.igstRate),
      cessRate: n0(it.cessRate),
      cessNonAdvol: 0,
    })),
  };
}

export function buildNicJson(docs: EwbDocLike[]): NicJson {
  return { version: NIC_JSON_VERSION, billLists: docs.map(buildNicBill) };
}

/** Safe download name: letters, digits, dot, dash and underscore only. */
export function jsonFileName(base: string): string {
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/_+/g, "_").replace(/^[_.]+|[_.]+$/g, "").slice(0, 80);
  return `${clean || "ewaybill"}.json`;
}

/* ───────── form data (serializable, shared by the form and the server) ───────── */

export type EwbFormItem = {
  itemId: number | null; productName: string; description: string; hsnCode: string; qty: number; uom: string;
  taxableValue: number; cgstRate: number; sgstRate: number; igstRate: number; cessRate: number;
};

export type EwbFormData = {
  refType: EwbRefTypeKey; refId: number | null; partyId: number | null;
  docType: EwbDocTypeKey; docNo: string; docDate: string;
  supplyType: EwbSupplyTypeKey; subSupplyType: EwbSubSupplyTypeKey; subSupplyDesc: string; transactionType: EwbTransactionTypeKey;
  fromGstin: string; fromName: string; fromAddress1: string; fromAddress2: string; fromPlace: string; fromPincode: string;
  fromStateCode: number | null; actFromStateCode: number | null;
  toGstin: string; toName: string; toAddress1: string; toAddress2: string; toPlace: string; toPincode: string;
  toStateCode: number | null; actToStateCode: number | null;
  taxableValue: number; cgst: number; sgst: number; igst: number; cess: number; otherValue: number; totalValue: number;
  transMode: EwbTransModeKey | ""; vehicleNo: string; vehicleType: EwbVehicleTypeKey; transporterId: string; transporterName: string;
  transDocNo: string; transDocDate: string; distanceKm: number | null; notes: string;
  items: EwbFormItem[];
};

/** Which parts of a prefilled bill come from its source document and cannot be edited. */
export type EwbLocks = { doc: boolean; values: boolean; fromGstin: boolean; fromStateCode: boolean; toGstin: boolean; toStateCode: boolean };
export const NO_LOCKS: EwbLocks = { doc: false, values: false, fromGstin: false, fromStateCode: false, toGstin: false, toStateCode: false };

export function formToDoc(f: EwbFormData): EwbDocLike {
  return {
    ...f,
    docDate: f.docDate || null,
    transMode: f.transMode || null,
    transDocDate: f.transDocDate || null,
    mainHsn: mainHsnOf(f.items),
    items: f.items.map((it) => ({ ...it })),
  };
}

export const emptyFormItem = (): EwbFormItem => ({
  itemId: null, productName: "", description: "", hsnCode: "", qty: 1, uom: "NOS",
  taxableValue: 0, cgstRate: 0, sgstRate: 0, igstRate: 0, cessRate: 0,
});
