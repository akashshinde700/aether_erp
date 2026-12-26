/**
 * Document number series: formats, keys and validation shared by the server (lib/numbering.ts,
 * ext/numberSeries.ts) and the Settings → Number series screen. Client-safe: no database access.
 *
 * Without a NumberSeries row a document type keeps the original format and sequence key:
 *   INV-26-00001  (calendar year of the IST day, key "INV-26")
 * With a row an Admin chooses the printed prefix, the padding and the financial-year format:
 *   INV/26-27/00001  (FY of the IST day using Company.fyStartMonth, key "INV.FY26-27")
 *   LRV-26-00001     (calendar format with an edited prefix keeps the key "INV-26", so the count carries on)
 * Sequence keys never contain "/" (they travel in URL paths) and FY keys contain "." which a
 * calendar key never does, so the two kinds cannot collide.
 */

/** GST (Rule 46) allows at most 16 characters, letters, digits, "/" and "-", in an invoice number. */
export const DOC_NUMBER_MAX_LEN = 16;
export const MANUAL_NUMBER_RE = /^[A-Z0-9][A-Z0-9/-]{0,15}$/;
export const PREFIX_RE = /^[A-Z0-9][A-Z0-9/-]{0,9}$/;
export const PADDING_MIN = 3;
export const PADDING_MAX = 8;

export type SeriesFormat = { prefix: string; fyBased: boolean; padding: number };
export type SeriesConfig = SeriesFormat & { docType: string; allowManual: boolean };

/**
 * Document types an Admin can configure. `manual` marks the types whose create path accepts a typed
 * number (Admin/Manager only, unique, when the series allows it). The rest always draw from the series.
 */
export const SERIES_CATALOGUE: ReadonlyArray<{ docType: string; label: string; group: string; manual?: boolean }> = [
  { docType: "QTN", label: "Quotation", group: "Sales", manual: true },
  { docType: "SO", label: "Sales order", group: "Sales", manual: true },
  { docType: "PI", label: "Proforma invoice", group: "Sales" },
  { docType: "DC", label: "Dispatch challan", group: "Sales" },
  { docType: "INV", label: "Sales invoice", group: "Sales", manual: true },
  { docType: "SR", label: "Sales return", group: "Sales" },
  { docType: "CN", label: "Credit note", group: "Sales" },
  { docType: "DN", label: "Debit note", group: "Purchase" },
  { docType: "DLC", label: "Delivery challan (Rule 55)", group: "Sales" },
  { docType: "EWB", label: "e-Way bill record", group: "Sales" },
  { docType: "REQ", label: "Purchase requisition", group: "Purchase" },
  { docType: "RFQ", label: "Request for quotation", group: "Purchase" },
  { docType: "PO", label: "Purchase order", group: "Purchase", manual: true },
  { docType: "GRN", label: "Goods receipt note", group: "Purchase" },
  { docType: "VB", label: "Vendor bill", group: "Purchase" },
  { docType: "PR", label: "Purchase return", group: "Purchase" },
  { docType: "PAY", label: "Receipt / payment voucher", group: "Accounts", manual: true },
  { docType: "ADV", label: "Advance", group: "Accounts" },
  { docType: "JE", label: "Journal voucher", group: "Accounts" },
  { docType: "EXP", label: "Expense", group: "Accounts" },
  { docType: "TDS", label: "TDS deduction", group: "Accounts" },
  { docType: "SE", label: "Stock entry", group: "Inventory" },
  { docType: "ST", label: "Stock transfer", group: "Inventory" },
  { docType: "IS", label: "Issue slip", group: "Inventory" },
  { docType: "JC", label: "Job card", group: "Production" },
  { docType: "PB", label: "Production batch", group: "Production" },
  { docType: "BOM", label: "Bill of material", group: "Production" },
  { docType: "JW", label: "Job work", group: "Production" },
  { docType: "LEAD", label: "Lead", group: "CRM" },
  { docType: "DEAL", label: "Deal", group: "CRM" },
];

export const DOC_TYPES: ReadonlySet<string> = new Set(SERIES_CATALOGUE.map((s) => s.docType));
export const MANUAL_DOC_TYPES: ReadonlySet<string> = new Set(SERIES_CATALOGUE.filter((s) => s.manual).map((s) => s.docType));

/** "2026-27" → "26-27"; "2026" (January-start FY) → "26". */
export function fyShort(label: string): string {
  const long = /^(\d{4})-(\d{2})$/.exec(label);
  if (long) return `${long[1].slice(2)}-${long[2]}`;
  const short = /^(\d{4})$/.exec(label);
  return short ? short[1].slice(2) : label;
}

/** Sequence key for a document type and period ("26" calendar, "26-27" financial year). */
export function seriesKey(docType: string, fyBased: boolean, period: string): string {
  return fyBased ? `${docType}.FY${period}` : `${docType}-${period}`;
}

/** The printed number for one draw. */
export function formatSeriesNumber(f: SeriesFormat, period: string, seq: number): string {
  const n = String(seq).padStart(f.padding, "0");
  return f.fyBased ? `${f.prefix}/${period}/${n}` : `${f.prefix}-${period}-${n}`;
}

/** Longest number this format prints until the counter outgrows the padding. */
export function maxSeriesLength(f: SeriesFormat, period: string): number {
  return formatSeriesNumber(f, period, 0).length;
}

/**
 * Parse a stored sequence key back into its document type and period, so the settings screen can
 * show what the next draw looks like. Null for keys it does not recognise.
 */
export function parseSeriesKey(key: string): { docType: string; fyBased: boolean; period: string } | null {
  const fy = /^(.+)\.FY(\d{2}(?:-\d{2})?)$/.exec(key);
  if (fy) return { docType: fy[1], fyBased: true, period: fy[2] };
  const cal = /^(.+)-(\d{2})$/.exec(key);
  if (cal) return { docType: cal[1], fyBased: false, period: cal[2] };
  return null;
}

/** Normalise and validate an Admin's series settings. Returns the cleaned values or an error. */
export function validateSeriesInput(
  input: { prefix?: unknown; fyBased?: unknown; padding?: unknown; allowManual?: unknown },
  docType: string,
  samplePeriods: { fy: string; calendar: string },
): { ok: true; value: Omit<SeriesConfig, "docType"> } | { ok: false; error: string } {
  const prefix = String(input.prefix ?? "").trim().toUpperCase();
  if (!PREFIX_RE.test(prefix)) {
    return { ok: false, error: "Prefix: 1-10 letters or digits, and / or - (it must start with a letter or digit)" };
  }
  const fyBased = input.fyBased === true;
  const padding = Number(input.padding ?? 5);
  if (!Number.isInteger(padding) || padding < PADDING_MIN || padding > PADDING_MAX) {
    return { ok: false, error: `Digits must be ${PADDING_MIN}-${PADDING_MAX}` };
  }
  const allowManual = input.allowManual === true;
  if (allowManual && !MANUAL_DOC_TYPES.has(docType)) {
    return { ok: false, error: "This document type always draws its number from the series" };
  }
  const f = { prefix, fyBased, padding };
  const len = maxSeriesLength(f, fyBased ? samplePeriods.fy : samplePeriods.calendar);
  if (len > DOC_NUMBER_MAX_LEN) {
    return {
      ok: false,
      error: `Numbers would be ${len} characters; GST allows at most ${DOC_NUMBER_MAX_LEN}. Shorten the prefix or use fewer digits.`,
    };
  }
  return { ok: true, value: { prefix, fyBased, padding, allowManual } };
}

/** Normalise a typed (manual) document number; null when it is not a valid GST document number. */
export function normaliseManualNumber(v: unknown): string | null {
  const s = String(v ?? "").trim().toUpperCase();
  return MANUAL_NUMBER_RE.test(s) ? s : null;
}
