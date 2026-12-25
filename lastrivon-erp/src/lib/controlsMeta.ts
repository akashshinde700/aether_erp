/**
 * Round-3 workflow controls: the Company flag names, the Controls shape and defaults, and the pure
 * IST-day / books-lock helpers. Pure and client-safe (no Prisma, no server imports), so "use client"
 * components (settings/workflow, posting forms that hint at locked books) import from here. The
 * DB-backed `getControls`, `controlOn`, `assertBooksOpen` and the FY helpers (which throw HttpError)
 * live in ./controls, which re-exports everything below.
 */
import { todayISO } from "./format";

/** Company boolean gates, in settings-screen order. All default to false. */
export const CONTROL_FLAGS = [
  "requireQuotationApproval",
  "requireIndentForPo",
  "poMakerChecker",
  "requireBomApproval",
  "requireWorkOrderRelease",
  "releaseRequiresMaterial",
  "releaseRequiresSchedule",
  "autoIndentOnShortage",
  "enforceOperationSequence",
  "enforceQcGate",
  "requireDispatchInspection",
  "requireStockEntryApproval",
  "enforceThreeWayMatch",
  "requireProjectApproval",
  "autoCreateProjectOnSo",
  "postProductionVariance",
] as const;

export type ControlFlag = (typeof CONTROL_FLAGS)[number];

export type ControlValues = {
  /** APPROVE_PO company cap (₹); null = no company cap. */
  poApprovalLimit: number | null;
  /** Three-way match: allowed bill-rate excess over the PO rate, percent. */
  matchRateTolerancePct: number;
  /** Production: allowed over-production / material over-issue, percent. */
  productionTolerancePct: number;
  /** Project costing: overhead loaded on direct cost, percent. */
  overheadPct: number;
  /** First month of the financial year, 1-12 (4 = April, Indian FY). */
  fyStartMonth: number;
};

export type BooksLock = {
  /** Postings dated (IST day) on or before this day are refused; null = books open. */
  booksLockedUntil: Date | null;
  booksLockedById: number | null;
  booksLockedAt: Date | null;
  booksLockReason: string | null;
};

export type BankDetails = {
  bankName: string | null;
  bankAccountNo: string | null;
  bankIfsc: string | null;
  bankBranch: string | null;
  upiId: string | null;
};

export type Controls = Record<ControlFlag, boolean> &
  ControlValues &
  BooksLock &
  BankDetails & {
    /** Id of the Company row the controls were read from; null when none exists (defaults). */
    companyId: number | null;
  };

export const CONTROL_DEFAULTS: Readonly<Controls> = Object.freeze({
  ...(Object.fromEntries(CONTROL_FLAGS.map((f) => [f, false])) as Record<ControlFlag, boolean>),
  poApprovalLimit: null,
  matchRateTolerancePct: 2,
  productionTolerancePct: 10,
  overheadPct: 0,
  fyStartMonth: 4,
  booksLockedUntil: null,
  booksLockedById: null,
  booksLockedAt: null,
  booksLockReason: null,
  bankName: null,
  bankAccountNo: null,
  bankIfsc: null,
  bankBranch: null,
  upiId: null,
  companyId: null,
});

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The business (IST) calendar day of a date as YYYY-MM-DD; a bare "YYYY-MM-DD" string is taken as is. */
export function istDayOf(date: Date | string): string | null {
  if (typeof date === "string" && ISO_DAY.test(date.trim())) return date.trim();
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  return todayISO(d);
}

/**
 * True when a posting on `date` would be refused by assertBooksOpen (for UI hints). Accepts the
 * JSON (ISO string) form of booksLockedUntil as well as a Date.
 */
export function isBooksLocked(date: Date | string, booksLockedUntil: Date | string | null | undefined): boolean {
  const until = booksLockedUntil ? istDayOf(booksLockedUntil) : null;
  const day = istDayOf(date);
  return !!until && !!day && day <= until;
}
