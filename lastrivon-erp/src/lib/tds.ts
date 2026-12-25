/**
 * TDS (tax deducted at source) rules. Pure and client safe: no database access, so the server
 * routes, the pages and the client forms all compute with the same code.
 *
 * Covered:
 *  - PAN check (with the PAN inside a GSTIN as fallback) and deductee type from the 4th PAN character
 *  - the section rate by deductee type, the no-PAN rate (s.206AA) and lower-deduction certificates (s.197)
 *  - thresholds: one bill against thresholdSingle, the financial-year total against thresholdAnnual,
 *    catch-up on the year total once it is crossed, and 194Q (purchase of goods) on the excess only;
 *    bills entered out of date order count towards the year total of the bills dated before them
 *  - the challan major head (0020 company / 0021 non-company deductees)
 *  - Indian financial year / quarter of an IST business date
 *  - deposit due dates (7th of the next month, 30 April for March), interest for late deposit
 *    (1.5 % per month or part of a month, s.201(1A)(ii)), 26Q return and Form 16A due dates
 *
 * Rates and thresholds come from the editable section master. The defaults use the Income-tax
 * Act 1961 section numbers; the Income-tax Act 2025 renumbers them from 1 April 2026. Verify every
 * rate and threshold with your tax advisor.
 */
import type { TdsDeducteeType } from "@prisma/client";
import { todayISO } from "./format";

export const TDS_DISCLAIMER =
  "Default rates and thresholds are a starting point only: verify rates and thresholds with your tax advisor. " +
  "Section codes follow the Income-tax Act 1961 numbering (the Income-tax Act 2025 renumbers them from 1 April 2026).";

const r2 = (n: number) => Math.round(n * 100) / 100;

/* ───────────────────────── PAN and deductee type ───────────────────────── */

export const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

export const DEDUCTEE_TYPES: readonly TdsDeducteeType[] = ["COMPANY", "INDIVIDUAL", "HUF", "FIRM", "AOP", "TRUST", "OTHER"];

export const DEDUCTEE_TYPE_LABELS: Record<TdsDeducteeType, string> = {
  COMPANY: "Company",
  INDIVIDUAL: "Individual",
  HUF: "HUF",
  FIRM: "Firm / LLP",
  AOP: "AOP / BOI",
  TRUST: "Trust",
  OTHER: "Other",
};

export function isValidPan(v: string | null | undefined): boolean {
  return PAN_REGEX.test(String(v ?? "").trim().toUpperCase());
}

export type PanResolution = {
  /** Valid PAN to use, or null when the deductee has none. */
  pan: string | null;
  source: "PAN" | "GSTIN" | null;
  /** The party-master PAN when it is present but not a valid PAN. */
  invalid: string | null;
};

/**
 * The party's PAN: the PAN field when valid, else characters 3-12 of a regular GSTIN (they are the
 * holder's PAN), else none.
 */
export function resolvePan(panNo: string | null | undefined, gstin: string | null | undefined): PanResolution {
  const pan = String(panNo ?? "").trim().toUpperCase();
  const invalid = pan && !PAN_REGEX.test(pan) ? pan : null;
  if (pan && !invalid) return { pan, source: "PAN", invalid: null };
  const g = String(gstin ?? "").trim().toUpperCase();
  if (g.length === 15) {
    const fromGstin = g.slice(2, 12);
    if (PAN_REGEX.test(fromGstin)) return { pan: fromGstin, source: "GSTIN", invalid };
  }
  return { pan: null, source: null, invalid };
}

/** Deductee type from the 4th character of the PAN: C company, P individual, H HUF, F firm, A AOP, T trust, else other. */
export function deducteeTypeFromPan(pan: string | null | undefined): TdsDeducteeType | null {
  const p = String(pan ?? "").trim().toUpperCase();
  if (!PAN_REGEX.test(p)) return null;
  switch (p[3]) {
    case "C": return "COMPANY";
    case "P": return "INDIVIDUAL";
    case "H": return "HUF";
    case "F": return "FIRM";
    case "A": return "AOP";
    case "T": return "TRUST";
    default: return "OTHER";
  }
}

/** 26Q deductee code: 01 company, 02 any other deductee. */
export function deducteeCode26Q(type: TdsDeducteeType): "01" | "02" {
  return type === "COMPANY" ? "01" : "02";
}

/* ───────────────────────── Section rate ───────────────────────── */

export type TdsSectionRates = {
  code: string;
  natureOfPayment?: string | null;
  rateIndividual: number;
  rateOthers: number;
  rateNoPan: number;
  thresholdSingle: number | null;
  thresholdAnnual: number | null;
};

export type RateBasis = "INDIVIDUAL" | "OTHERS" | "NO_PAN" | "LOWER_CERT";

export const RATE_BASIS_LABELS: Record<RateBasis, string> = {
  INDIVIDUAL: "individual / HUF rate",
  OTHERS: "rate for companies, firms and others",
  NO_PAN: "no valid PAN (s.206AA)",
  LOWER_CERT: "lower-deduction certificate (s.197)",
};

/** Normal section rate for the deductee: rateIndividual for individuals and HUFs, rateOthers for the rest. */
export function normalRate(section: TdsSectionRates, type: TdsDeducteeType): number {
  return type === "INDIVIDUAL" || type === "HUF" ? Number(section.rateIndividual) : Number(section.rateOthers);
}

/**
 * Rate to deduct at. Without a valid (operative) PAN: the section's no-PAN rate (20 % by default,
 * s.206AA) or twice the normal rate, whichever is higher.
 */
export function rateFor(section: TdsSectionRates, type: TdsDeducteeType, hasPan: boolean): { rate: number; basis: RateBasis } {
  const normal = normalRate(section, type);
  if (!hasPan) return { rate: Math.max(Number(section.rateNoPan), r2(normal * 2)), basis: "NO_PAN" };
  return { rate: normal, basis: type === "INDIVIDUAL" || type === "HUF" ? "INDIVIDUAL" : "OTHERS" };
}

/**
 * True when a recorded deduction was made at the higher no-PAN rate (s.206AA): the deductee had no
 * valid PAN, or the rate is at least the section's no-PAN rate (PAN inoperative). Compared with the
 * no-PAN rate rather than the normal rate, so a later cut of the normal section rate does not turn
 * older normal-rate deductions into "higher rate" ones. A lower-deduction certificate never is.
 */
export function isHigherRateDeduction(
  row: { rate: number; panNo?: string | null; lowerDeductionCertNo?: string | null; deducteeType: TdsDeducteeType },
  section: TdsSectionRates,
): boolean {
  if (row.lowerDeductionCertNo) return false;
  if (!isValidPan(row.panNo)) return true;
  return Number(row.rate) >= rateFor(section, row.deducteeType, false).rate - 0.0001;
}

/** TDS on a base, rounded to the rupee. */
export function tdsAmountOf(base: number, rate: number): number {
  if (!(base > 0) || !(rate > 0)) return 0;
  return Math.round((base * rate) / 100);
}

/* ───────────────────────── Thresholds ───────────────────────── */

/**
 * AGGREGATE: deduct when one bill is above thresholdSingle, or when the year total (this bill
 * included) is above thresholdAnnual; once the year total is crossed, deduct on every credit of the
 * year not taxed yet (catch-up). EXCESS (194Q, purchase of goods): deduct only on the part of the
 * year total above thresholdAnnual.
 */
export type ThresholdMethod = "AGGREGATE" | "EXCESS";

export function thresholdMethod(section: Pick<TdsSectionRates, "code" | "natureOfPayment">): ThresholdMethod {
  const code = String(section.code ?? "").replace(/\s+/g, "").toUpperCase();
  if (code.startsWith("194Q")) return "EXCESS";
  if (/purchase of goods/i.test(String(section.natureOfPayment ?? ""))) return "EXCESS";
  return "AGGREGATE";
}

export type ThresholdInput = {
  /** Taxable value (excluding GST) of this credit. */
  thisBase: number;
  /** Credits of the same party, section and financial year before this one (taxable values). */
  priorCredits: number;
  /** Base already subjected to TDS on those earlier credits. */
  alreadyTaxed: number;
  /**
   * Credits of the same party, section and year dated after this one (a bill entered late). They
   * count towards the annual limit ("aggregate credited during the year"), not towards the base.
   */
  laterCredits?: number;
  /**
   * EXCESS only: the part of the excess over the annual limit that deductions on later-dated
   * credits did not cover because this credit was entered after them. Taxed on this credit.
   */
  laterShortfall?: number;
  thresholdSingle: number | null;
  thresholdAnnual: number | null;
  method: ThresholdMethod;
  /** Deduct on this credit even though no threshold is crossed. */
  ignoreThreshold?: boolean;
};

export type ThresholdResult = {
  /** Year total up to and including this credit. */
  aggregate: number;
  /** Year total including the credits dated after this one. */
  yearTotal: number;
  /** Base to deduct on now (0 = no TDS). */
  base: number;
  applies: boolean;
  /** Part of the base that belongs to other credits (catch-up once the year limit is crossed). */
  catchUp: number;
  reason: string;
};

const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

export function applyThresholds(input: ThresholdInput): ThresholdResult {
  const thisBase = r2(Math.max(0, input.thisBase));
  const aggregate = r2(Math.max(0, input.priorCredits) + thisBase);
  const later = r2(Math.max(0, input.laterCredits ?? 0));
  const yearTotal = r2(aggregate + later);
  const taxed = r2(Math.max(0, input.alreadyTaxed));
  const single = input.thresholdSingle != null && Number(input.thresholdSingle) > 0 ? Number(input.thresholdSingle) : null;
  const annual = input.thresholdAnnual != null && Number(input.thresholdAnnual) > 0 ? Number(input.thresholdAnnual) : null;
  const done = (base: number, reason: string): ThresholdResult => {
    const b = r2(Math.max(0, base));
    return { aggregate, yearTotal, base: b, applies: b > 0, catchUp: r2(Math.max(0, b - thisBase)), reason };
  };
  if (thisBase <= 0) return done(0, "Nothing to deduct on: the taxable value is zero.");

  if (input.method === "EXCESS") {
    if (annual == null) return done(thisBase, "The section has no annual limit: TDS on the whole taxable value.");
    const excess = r2(Math.max(0, aggregate - annual));
    const own = r2(Math.max(0, excess - taxed));
    const shortfall = r2(Math.max(0, input.laterShortfall ?? 0));
    if (shortfall > own) {
      return done(shortfall, `Year total ${inr(yearTotal)} with the bills dated after this one is above ${inr(annual)}: TDS on the ${inr(shortfall)} of the excess that the deductions on those bills did not cover.`);
    }
    if (own > 0) {
      return done(own, `Year total ${inr(aggregate)} is above ${inr(annual)}: TDS only on the part above the limit not taxed yet (${inr(own)}).`);
    }
    if (input.ignoreThreshold) return done(thisBase, `No untaxed amount above the ${inr(annual)} limit; deducting on this bill as chosen.`);
    if (excess > 0) return done(0, `Year total ${inr(aggregate)} is above ${inr(annual)}, but TDS was already deducted on the whole excess.`);
    if (yearTotal > annual) {
      return done(0, `Year total up to this bill ${inr(aggregate)} is within the ${inr(annual)} limit: the TDS falls on the later bills that take the year total (${inr(yearTotal)}) over it.`);
    }
    return done(0, `Year total ${inr(aggregate)} is within the ${inr(annual)} limit: no TDS on purchases up to the limit.`);
  }

  if (single == null && annual == null) return done(thisBase, "The section has no threshold: TDS on the whole taxable value.");
  if (annual != null && yearTotal > annual) {
    const base = r2(Math.max(0, aggregate - taxed));
    const catchUp = r2(Math.max(0, base - thisBase));
    const total = aggregate > annual
      ? `Year total ${inr(aggregate)}`
      : `Year total ${inr(yearTotal)} with ${inr(later)} of bills dated after this one`;
    if (base <= 0) {
      if (input.ignoreThreshold) return done(thisBase, "Earlier deductions already cover the year total; deducting on this bill as chosen.");
      return done(0, `${total} is above ${inr(annual)}, but earlier deductions already cover it.`);
    }
    return done(base, catchUp > 0
      ? `${total} is above ${inr(annual)}: TDS on this bill plus ${inr(catchUp)} of earlier credits not taxed yet.`
      : `${total} is above ${inr(annual)}: TDS on this bill.`);
  }
  if (single != null && thisBase > single) {
    return done(thisBase, `This bill ${inr(thisBase)} is above the single-bill limit ${inr(single)}.`);
  }
  const limits = [single != null ? `single bill ${inr(single)}` : "", annual != null ? `year ${inr(annual)}` : ""].filter(Boolean).join(", ");
  if (input.ignoreThreshold) return done(thisBase, `Below the threshold (${limits}); deducting on this bill as chosen.`);
  return done(0, `Below the threshold (${limits}; year total so far ${inr(yearTotal)}): no TDS on this bill.`);
}

/* ───────────────────────── Financial year and quarter ───────────────────────── */

/** IST calendar day of a stored date (YYYY-MM-DD). */
export function istDay(d: Date | string): string {
  return todayISO(typeof d === "string" ? new Date(d) : d);
}

function ymd(d: Date | string): [number, number, number] {
  const [y, m, day] = istDay(d).split("-").map(Number);
  return [y, m, day];
}

/** "2026-27" for any date from 1 April 2026 to 31 March 2027 (IST). */
export function financialYearOf(d: Date | string): string {
  const [y, m] = ymd(d);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** 1 = Apr-Jun, 2 = Jul-Sep, 3 = Oct-Dec, 4 = Jan-Mar. */
export function quarterOf(d: Date | string): 1 | 2 | 3 | 4 {
  const [, m] = ymd(d);
  if (m >= 4 && m <= 6) return 1;
  if (m >= 7 && m <= 9) return 2;
  if (m >= 10) return 3;
  return 4;
}

export const FY_REGEX = /^(\d{4})-(\d{2})$/;

export function isFinancialYear(v: string | null | undefined): boolean {
  const m = FY_REGEX.exec(String(v ?? ""));
  return !!m && (Number(m[1]) + 1) % 100 === Number(m[2]);
}

export function fyStartYear(fy: string): number {
  const m = FY_REGEX.exec(fy);
  if (!m || !isFinancialYear(fy)) throw new Error(`Invalid financial year ${fy}`);
  return Number(m[1]);
}

/** IST midnight of a calendar day, as an instant. */
export function istMidnight(iso: string): Date {
  return new Date(`${iso}T00:00:00.000+05:30`);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** [start, end) instants of a financial year (IST). */
export function fyBounds(fy: string): { start: Date; end: Date } {
  const y = fyStartYear(fy);
  return { start: istMidnight(`${y}-04-01`), end: istMidnight(`${y + 1}-04-01`) };
}

/** [start, end) instants of a quarter of a financial year (IST). */
export function quarterBounds(fy: string, quarter: number): { start: Date; end: Date } {
  const y = fyStartYear(fy);
  const startMonth = [4, 7, 10, 1][quarter - 1];
  if (!startMonth) throw new Error(`Invalid quarter ${quarter}`);
  const sy = quarter === 4 ? y + 1 : y;
  const em = startMonth + 3;
  const endIso = em > 12 ? `${sy + 1}-${pad(em - 12)}-01` : `${sy}-${pad(em)}-01`;
  return { start: istMidnight(`${sy}-${pad(startMonth)}-01`), end: istMidnight(endIso) };
}

export function quarterLabel(q: number): string {
  return ["", "Q1 (Apr-Jun)", "Q2 (Jul-Sep)", "Q3 (Oct-Dec)", "Q4 (Jan-Mar)"][q] ?? `Q${q}`;
}

/** Financial years for pickers: the current one first, then `back` earlier ones. */
export function recentFinancialYears(now: Date = new Date(), back = 3): string[] {
  const start = fyStartYear(financialYearOf(now));
  const out: string[] = [];
  for (let y = start; y >= start - back; y--) out.push(`${y}-${pad((y + 1) % 100)}`);
  return out;
}

/* ───────────────────────── Due dates and interest ───────────────────────── */

/** Business-day Date (UTC midnight of the IST day), the convention of date-only documents. */
function dayDate(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

/** Deposit due date: the 7th of the next month; tax deducted in March is due by 30 April. */
export function depositDueDate(deductionDate: Date | string): Date {
  const [y, m] = ymd(deductionDate);
  if (m === 3) return dayDate(`${y}-04-30`);
  if (m === 12) return dayDate(`${y + 1}-01-07`);
  return dayDate(`${y}-${pad(m + 1)}-07`);
}

/** True when the deposit due date lies before `asOf` (IST day): depositing on the due date is on time. */
export function isDepositOverdue(deductionDate: Date | string, asOf: Date | string = new Date()): boolean {
  return istDay(asOf) > istDay(depositDueDate(deductionDate));
}

/**
 * Months of interest for late deposit: every calendar month or part of a month from the date of
 * deduction to the date of deposit (as TRACES counts it), when the deposit is after the due date.
 */
export function lateDepositMonths(deductionDate: Date | string, depositDate: Date | string): number {
  if (istDay(depositDate) <= istDay(depositDueDate(deductionDate))) return 0;
  const [ky, km] = ymd(deductionDate);
  const [dy, dm] = ymd(depositDate);
  return Math.max(1, dy * 12 + dm - (ky * 12 + km) + 1);
}

export const LATE_DEPOSIT_INTEREST_PCT = 1.5;

/** Interest for late deposit (s.201(1A)(ii)), 1.5 % per month or part of a month, rounded to the rupee. Informational. */
export function lateDepositInterest(amount: number, deductionDate: Date | string, depositDate: Date | string): number {
  const months = lateDepositMonths(deductionDate, depositDate);
  if (!months || !(amount > 0)) return 0;
  return Math.round((amount * LATE_DEPOSIT_INTEREST_PCT * months) / 100);
}

/** 26Q due dates: 31 July, 31 October, 31 January, 31 May. */
export function returnDueDate(fy: string, quarter: number): Date {
  const y = fyStartYear(fy);
  return dayDate([`${y}-07-31`, `${y}-10-31`, `${y + 1}-01-31`, `${y + 1}-05-31`][quarter - 1] ?? `${y + 1}-05-31`);
}

/** Form 16A is issued within 15 days of the return due date: 15 August, 15 November, 15 February, 15 June. */
export function form16aDueDate(fy: string, quarter: number): Date {
  const y = fyStartYear(fy);
  return dayDate([`${y}-08-15`, `${y}-11-15`, `${y + 1}-02-15`, `${y + 1}-06-15`][quarter - 1] ?? `${y + 1}-06-15`);
}

/* ───────────────────────── Challan details ───────────────────────── */

export const BSR_REGEX = /^\d{7}$/;
export const CHALLAN_SERIAL_REGEX = /^\d{5}$/;

/**
 * ITNS 281 "tax applicable" (major head): 0020 for TDS on company deductees, 0021 for every other
 * deductee. One challan carries one major head, so company and non-company deductions are deposited
 * on separate challans.
 */
export type ChallanMajorHead = "0020" | "0021";

export const MAJOR_HEAD_LABELS: Record<ChallanMajorHead, string> = {
  "0020": "0020 company deductees",
  "0021": "0021 non-company deductees",
};

export function challanMajorHead(type: TdsDeducteeType): ChallanMajorHead {
  return type === "COMPANY" ? "0020" : "0021";
}

/** Challan identification number: BSR code (7) + deposit date DDMMYYYY (8) + challan serial (5). */
export function buildCin(bsrCode: string, depositDate: Date | string, serial: string): string {
  const [y, m, d] = ymd(depositDate);
  return `${bsrCode}${pad(d)}${pad(m)}${y}${serial}`;
}

/** 26Q remark for a deductee row: A lower deduction (s.197 certificate), C higher rate for no PAN. */
export function returnRemark(row: { lowerDeductionCertNo?: string | null; panNo?: string | null; rateBasis?: RateBasis | null }): string {
  if (row.lowerDeductionCertNo) return "A";
  if (!row.panNo || row.rateBasis === "NO_PAN") return "C";
  return "";
}

/* ───────────────────────── Party master section ───────────────────────── */

/**
 * Sections that match the party-master section ("194J" matches 194J(a) and 194J(b), not 194JA).
 * An exact code wins; otherwise its clauses, code + "(...)". Case and spaces are ignored.
 */
export function matchSections<T extends { code: string }>(partySection: string | null | undefined, sections: T[]): T[] {
  const want = String(partySection ?? "").replace(/\s+/g, "").toUpperCase();
  if (!want) return [];
  const norm = (c: string) => c.replace(/\s+/g, "").toUpperCase();
  const exact = sections.filter((s) => norm(s.code) === want);
  if (exact.length) return exact;
  return sections.filter((s) => norm(s.code).startsWith(`${want}(`)).sort((a, b) => a.code.localeCompare(b.code));
}

/** Normalised section code for comparisons (upper case, no spaces). */
export function sectionKey(code: string | null | undefined): string {
  return String(code ?? "").replace(/\s+/g, "").toUpperCase();
}
