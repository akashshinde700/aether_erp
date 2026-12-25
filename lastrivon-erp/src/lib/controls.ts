/**
 * Round-3 workflow controls: the Company flags and values every gate reads, the books lock and
 * financial-year helpers.
 *
 * - Every flag defaults to false (also when there is no Company row, as in the test databases built
 *   from migrations), so round-1/2 flows behave exactly as before until an Admin turns a flag on.
 * - Read the controls fresh inside the handler/transaction that enforces them (`getControls(tx)`);
 *   never cache them across requests.
 * - Settings are edited through PUT /controls (module A1); the books-lock fields only through
 *   /books/lock|reopen|close-fy.
 */
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { CONTROL_DEFAULTS, CONTROL_FLAGS, istDayOf, type ControlFlag, type Controls } from "./controlsMeta";

// Flag names, the Controls shape, the defaults and the pure IST-day helpers live in the client-safe
// ./controlsMeta ("use client" components import them from there: this module pulls in the database
// client). Re-exported so server code has one import.
export { CONTROL_FLAGS, CONTROL_DEFAULTS, istDayOf, isBooksLocked } from "./controlsMeta";
export type { ControlFlag, ControlValues, BooksLock, BankDetails, Controls } from "./controlsMeta";

const toNum = (v: unknown, fallback: number): number => {
  if (v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const toNumOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const validMonth = (m: unknown): number => {
  const n = Number(m);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : 4;
};

/** The current controls, read fresh from the first Company row (defaults when there is none). */
export async function getControls(db: DbClient = prisma): Promise<Controls> {
  const c = await db.company.findFirst({ orderBy: { id: "asc" } });
  if (!c) return { ...CONTROL_DEFAULTS };
  const flags = Object.fromEntries(CONTROL_FLAGS.map((f) => [f, c[f] === true])) as Record<ControlFlag, boolean>;
  return {
    ...flags,
    poApprovalLimit: toNumOrNull(c.poApprovalLimit),
    matchRateTolerancePct: toNum(c.matchRateTolerancePct, CONTROL_DEFAULTS.matchRateTolerancePct),
    productionTolerancePct: toNum(c.productionTolerancePct, CONTROL_DEFAULTS.productionTolerancePct),
    overheadPct: toNum(c.overheadPct, CONTROL_DEFAULTS.overheadPct),
    fyStartMonth: validMonth(c.fyStartMonth),
    booksLockedUntil: c.booksLockedUntil ?? null,
    booksLockedById: c.booksLockedById ?? null,
    booksLockedAt: c.booksLockedAt ?? null,
    booksLockReason: c.booksLockReason ?? null,
    bankName: c.bankName ?? null,
    bankAccountNo: c.bankAccountNo ?? null,
    bankIfsc: c.bankIfsc ?? null,
    bankBranch: c.bankBranch ?? null,
    upiId: c.upiId ?? null,
    companyId: c.id,
  };
}

/** One flag, read fresh. */
export async function controlOn(flag: ControlFlag, db: DbClient = prisma): Promise<boolean> {
  return (await getControls(db))[flag];
}

/** "2026-03-31" → "31-03-2026". */
function ddmmyyyy(isoDay: string): string {
  const [y, m, d] = isoDay.split("-");
  return `${d}-${m}-${y}`;
}

/**
 * Refuse a posting dated inside locked books: 409 "Books are locked up to DD-MM-YYYY" when the IST
 * day of `date` is on or before Company.booksLockedUntil. A no-op when the books are not locked
 * (the default) or the date is unreadable. Call it inside the posting transaction, with every
 * document date that creates or reverses stock / ledger effects (posting, cancel, reversal).
 */
export async function assertBooksOpen(date: Date | string | null | undefined, db: DbClient = prisma): Promise<void> {
  const c = await db.company.findFirst({ orderBy: { id: "asc" }, select: { booksLockedUntil: true } });
  const until = c?.booksLockedUntil ? istDayOf(c.booksLockedUntil) : null;
  if (!until) return;
  const day = istDayOf(date ?? new Date());
  if (!day) return;
  if (day <= until) throw new HttpError(`Books are locked up to ${ddmmyyyy(until)}`, 409);
}

function assertStartMonth(startMonth: number): number {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) {
    throw new HttpError("The financial year start month must be 1-12", 422);
  }
  return startMonth;
}

/** Label of the FY that starts in `startYear`: "2026-27" (or "2026" when the FY starts in January). */
export function fyLabel(startYear: number, startMonth = 4): string {
  assertStartMonth(startMonth);
  return startMonth === 1 ? String(startYear) : `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

/**
 * Financial year of a date, by its IST calendar day: with the Indian April start, 2026-04-01 …
 * 2027-03-31 → "2026-27"; with a January start the label is the calendar year ("2026").
 */
export function fyOf(date: Date | string, startMonth = 4): string {
  assertStartMonth(startMonth);
  const day = istDayOf(date);
  if (!day) throw new HttpError("Invalid date", 422);
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  return fyLabel(m >= startMonth ? y : y - 1, startMonth);
}

export type FyRange = {
  label: string;
  /** First day of the FY (UTC midnight of the IST day, like every date-only document). */
  from: Date;
  /** Last day of the FY (UTC midnight). */
  to: Date;
  /** First day of the next FY: use `date < toExclusive` for range filters. */
  toExclusive: Date;
};

const utcDay = (y: number, monthIndex: number, d: number) => new Date(Date.UTC(y, monthIndex, d));

/**
 * Date range of an FY label. Accepts "2026-27" (the second part must be the next year) or "2026"
 * (the FY starting in 2026). 422 on anything else.
 */
export function fyRange(label: string, startMonth = 4): FyRange {
  assertStartMonth(startMonth);
  const s = String(label ?? "").trim();
  let startYear: number | null = null;
  const long = /^(\d{4})-(\d{2})$/.exec(s);
  const short = /^(\d{4})$/.exec(s);
  if (long && startMonth !== 1) {
    const y = Number(long[1]);
    if (Number(long[2]) === (y + 1) % 100) startYear = y;
  } else if (short) {
    startYear = Number(short[1]);
  }
  if (startYear === null || startYear < 1900 || startYear > 9998) {
    throw new HttpError(`"${s}" is not a financial year — use the form ${fyLabel(2026, startMonth)}`, 422);
  }
  const from = utcDay(startYear, startMonth - 1, 1);
  const toExclusive = utcDay(startYear + 1, startMonth - 1, 1);
  const to = new Date(toExclusive.getTime() - 86_400_000);
  return { label: fyLabel(startYear, startMonth), from, to, toExclusive };
}
