import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, ok } from "@/lib/api";
import { assertBooksOpen, fyLabel, fyRange, getControls, istDayOf } from "@/lib/controls";
import { ACC, autoJournalStockValue, postJournal, type JLine } from "@/lib/journal";
import { fmtMoney, todayISO } from "@/lib/format";
import { can, type RoleName } from "@/lib/permissions";
import {
  UNIT_VALUE_SOURCE_LABELS, dayDate, isIsoDay, istDayEndExclusive, stockValuation, type StockValuation,
} from "@/lib/valuation";

/*
 * Round 3 · A9 booksValuation: the books lock, financial-year close, manual-journal reversal and
 * the stock revaluation journal.
 *
 *   GET  /books/status                     lock state, current FY, closable FYs (+ history for Admin/Manager)
 *   POST /books/lock        {upTo, reason}  Admin/Manager: lock postings dated on or before upTo (< today IST);
 *                                           the lock only moves later
 *   POST /books/reopen      {upTo|null, reason ≥ 10}  Admin: move the lock earlier (or remove it)
 *   POST /books/close-fy    {fy, note?}     Admin/Manager: lock up to the FY's last day (31 March for an
 *                                           April FY); 409 with the list of unposted documents in the
 *                                           newly locked span
 *   POST /journals/:id/reverse {reason, date?}  journals write: mirror JE (reversalOfId) of a POSTED manual JE
 *   GET  /stock-valuation/preview?asOf      Admin/Manager: (stock on hand + material with job workers /
 *                                           on challans) × unit value vs GL Stock 1300
 *   POST /stock-valuation/revalue {asOf?, reason, expectedDifference?}  Admin: one Stock 1300 /
 *                                           Inventory Adjustment 5060 journal for the difference (none < 0.01);
 *                                           409 when a later-dated revaluation exists (date order)
 *
 * Lock dates are IST business days stored like date-only documents (UTC midnight of the day);
 * assertBooksOpen (lib/controls) is the one check every posting path runs.
 */

type Tx = Prisma.TransactionClient;

const ADMIN_MANAGER: RoleName[] = ["ADMIN", "MANAGER"];
const ADMIN_ONLY: RoleName[] = ["ADMIN"];

/** Audit actions of this module (the books page history lists them). */
export const BOOKS_AUDIT_ACTIONS = ["BOOKS_LOCK", "BOOKS_REOPEN", "FY_CLOSE", "STOCK_REVALUE"] as const;

const MIN_YEAR = 2000;
const MAX_YEAR = 2099;

/** "2026-03-31" → "31-03-2026" (the assertBooksOpen message format). */
export function ddmmyyyy(isoDay: string): string {
  const [y, m, d] = isoDay.split("-");
  return `${d}-${m}-${y}`;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function assertRole(user: SessionUser, roles: RoleName[], what: string): void {
  if (!roles.includes(user.role)) throw new HttpError(`Your role (${user.role}) cannot ${what}`, 403);
}

/* ───────── input parsing ───────── */

const isoDay = (label: string) => z
  .string({ error: `Enter the ${label} (YYYY-MM-DD)` })
  .trim()
  .refine((s) => isIsoDay(s), `Enter the ${label} as a valid date (YYYY-MM-DD)`)
  .refine((s) => {
    const y = Number(s.slice(0, 4));
    return y >= MIN_YEAR && y <= MAX_YEAR;
  }, `The ${label} must be between ${MIN_YEAR} and ${MAX_YEAR}`);

const optionalDay = (label: string) => z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) => (typeof v === "string" && v.trim() ? v.trim() : null))
  .pipe(z.union([isoDay(label), z.null()]));

const reasonText = (min: number, what = "reason") => z
  .string({ error: `Enter the ${what}` })
  .trim()
  .min(min, `The ${what} must be at least ${min} characters`)
  .max(500, `The ${what} must be at most 500 characters`);

const lockSchema = z.object({ upTo: isoDay("lock date"), reason: reasonText(3) });
const reopenSchema = z.object({ upTo: optionalDay("new lock date"), reason: reasonText(10) });
const closeFySchema = z.object({
  fy: z.string({ error: "Choose the financial year" }).trim().min(4, "Choose the financial year").max(9, "Choose the financial year"),
  note: z.union([z.string(), z.null()]).optional()
    .transform((v) => (typeof v === "string" ? v.trim() : ""))
    .refine((v) => v.length <= 300, "The note must be at most 300 characters"),
});
const reverseSchema = z.object({ reason: reasonText(3), date: optionalDay("reversal date") });
const revalueSchema = z.object({
  asOf: optionalDay("valuation date"),
  reason: reasonText(3),
  expectedDifference: z.union([z.number(), z.string(), z.null()]).optional()
    .transform((v) => (v === null || v === undefined || v === "" ? null : Number(v)))
    .refine((v) => v === null || Number.isFinite(v), "expectedDifference must be a number"),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body ?? {});
  if (!res.success) {
    const first = res.error.issues[0];
    throw new HttpError(first?.message ?? "Invalid request", 422);
  }
  return res.data;
}

/* ───────── company / lock state ───────── */

type LockRow = { id: number; booksLockedUntil: Date | null };

async function loadCompany(db: DbClient): Promise<LockRow> {
  const c = await db.company.findFirst({ orderBy: { id: "asc" }, select: { id: true, booksLockedUntil: true } });
  if (!c) throw new HttpError("Set up the company profile (Settings) before locking the books", 409);
  return c;
}

/** The locked IST day of a company row, or null when the books are open. */
function lockDay(c: { booksLockedUntil: Date | null }): string | null {
  return c.booksLockedUntil ? istDayOf(c.booksLockedUntil) : null;
}

/** Claim the lock fields only if nobody changed them since we read the row (no lost updates). */
async function claimLock(tx: Tx, company: LockRow, data: Prisma.CompanyUpdateManyMutationInput): Promise<void> {
  const claim = await tx.company.updateMany({ where: { id: company.id, booksLockedUntil: company.booksLockedUntil }, data });
  if (claim.count !== 1) throw new HttpError("The books lock changed meanwhile — reload the page and try again", 409);
}

/* ───────── unposted documents in a span ───────── */

export type BooksBlocker = {
  kind: "JOURNAL" | "INVOICE" | "VENDOR_BILL" | "NOTE" | "STOCK_ENTRY" | "GRN" | "DISPATCH" | "DELIVERY_CHALLAN" | "SALES_RETURN" | "PURCHASE_RETURN";
  label: string;
  id: number;
  number: string;
  /** IST day of the document (YYYY-MM-DD). */
  date: string;
  status: string;
  href: string;
};

const BLOCKER_TAKE = 50;

/**
 * Documents still waiting to be posted / accepted / dispatched / issued / processed whose date falls
 * in the span (after `afterDay`, up to and including `upToDay`; IST days). Each of them posts its
 * stock or ledger effect on its own date, so locking the span would leave them unpostable. At most
 * BLOCKER_TAKE per kind are listed; `counts` has the full numbers.
 */
export async function unpostedInSpan(
  db: DbClient,
  afterDay: string | null,
  upToDay: string,
): Promise<{ blockers: BooksBlocker[]; counts: Record<BooksBlocker["kind"], number>; total: number }> {
  const date: { gte?: Date; lt: Date } = { lt: istDayEndExclusive(upToDay) };
  if (afterDay) date.gte = istDayEndExclusive(afterDay);
  const pick = { id: true, number: true, date: true, status: true } as const;
  const order = [{ date: "asc" as const }, { id: "asc" as const }];
  const counts = {
    JOURNAL: 0, INVOICE: 0, VENDOR_BILL: 0, NOTE: 0, STOCK_ENTRY: 0, GRN: 0, DISPATCH: 0, DELIVERY_CHALLAN: 0, SALES_RETURN: 0, PURCHASE_RETURN: 0,
  } satisfies Record<BooksBlocker["kind"], number>;
  const blockers: BooksBlocker[] = [];
  const add = (kind: BooksBlocker["kind"], label: string, href: (id: number, number: string) => string,
    rows: { id: number; number: string; date: Date; status: string }[], count: number) => {
    counts[kind] = count;
    for (const r of rows) {
      blockers.push({ kind, label, id: r.id, number: r.number, date: istDayOf(r.date) ?? "", status: r.status, href: href(r.id, r.number) });
    }
  };

  const jWhere: Prisma.JournalEntryWhereInput = { status: "DRAFT", date };
  add("JOURNAL", "Draft journal", (id) => `/journals/${id}`,
    await db.journalEntry.findMany({ where: jWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.journalEntry.count({ where: jWhere }));
  const iWhere: Prisma.SalesInvoiceWhereInput = { status: "DRAFT", date };
  add("INVOICE", "Draft invoice", (id) => `/invoices/${id}`,
    await db.salesInvoice.findMany({ where: iWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.salesInvoice.count({ where: iWhere }));
  const bWhere: Prisma.VendorBillWhereInput = { status: "DRAFT", date };
  add("VENDOR_BILL", "Draft vendor bill", (id) => `/vendor-bills/${id}`,
    await db.vendorBill.findMany({ where: bWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.vendorBill.count({ where: bWhere }));
  const nWhere: Prisma.CreditDebitNoteWhereInput = { status: "DRAFT", date };
  add("NOTE", "Draft credit / debit note", (_id, number) => `/credit-notes?q=${encodeURIComponent(number)}`,
    await db.creditDebitNote.findMany({ where: nWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.creditDebitNote.count({ where: nWhere }));
  const sWhere: Prisma.StockEntryWhereInput = { status: { in: ["DRAFT", "PENDING_APPROVAL"] }, date };
  add("STOCK_ENTRY", "Unposted stock entry", (id) => `/stock-entries/${id}`,
    await db.stockEntry.findMany({ where: sWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.stockEntry.count({ where: sWhere }));
  const gWhere: Prisma.GRNWhereInput = { status: "PENDING", date };
  add("GRN", "Pending GRN", (id) => `/grn/${id}`,
    await db.gRN.findMany({ where: gWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.gRN.count({ where: gWhere }));
  const dWhere: Prisma.DispatchChallanWhereInput = { status: "DRAFT", date };
  add("DISPATCH", "Draft dispatch", (id) => `/dispatch/${id}`,
    await db.dispatchChallan.findMany({ where: dWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.dispatchChallan.count({ where: dWhere }));
  // Issuing a delivery challan moves stock (and, for non-returnable goods, cost) on the challan date.
  const cWhere: Prisma.DeliveryChallanWhereInput = { status: "DRAFT", date };
  add("DELIVERY_CHALLAN", "Draft delivery challan", (id) => `/delivery-challans/${id}`,
    await db.deliveryChallan.findMany({ where: cWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.deliveryChallan.count({ where: cWhere }));
  // Processing a return posts its stock and journal on the return date.
  const srWhere: Prisma.SalesReturnWhereInput = { status: { in: ["DRAFT", "APPROVED"] }, date };
  add("SALES_RETURN", "Unprocessed sales return", (id) => `/sales-returns/${id}`,
    await db.salesReturn.findMany({ where: srWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.salesReturn.count({ where: srWhere }));
  const prWhere: Prisma.PurchaseReturnWhereInput = { status: { in: ["DRAFT", "APPROVED"] }, date };
  add("PURCHASE_RETURN", "Unprocessed purchase return", (id) => `/purchase-returns/${id}`,
    await db.purchaseReturn.findMany({ where: prWhere, select: pick, orderBy: order, take: BLOCKER_TAKE }), await db.purchaseReturn.count({ where: prWhere }));

  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  return { blockers, counts, total };
}

/** Thrown inside a transaction to roll it back and answer 409 with the list of blocking documents. */
class BlockedError extends HttpError {
  constructor(message: string, readonly payload: Record<string, unknown>) {
    super(message, 409);
  }
}

/* ───────── status ───────── */

export type BooksHistoryRow = {
  id: number;
  at: string;
  action: string;
  userEmail: string | null;
  entity: string;
  entityId: number | null;
  details: unknown;
};

export type BooksStatus = {
  hasCompany: boolean;
  locked: boolean;
  /** Last locked IST day (YYYY-MM-DD), or null when the books are open. */
  lockedUntil: string | null;
  lockedAt: string | null;
  lockedBy: { id: number; name: string } | null;
  reason: string | null;
  fyStartMonth: number;
  /** FY of today (IST), e.g. "2026-27". */
  currentFy: string;
  /** Ended FYs not yet fully locked, newest first (the close-fy choices). */
  closableFys: { label: string; from: string; to: string }[];
  today: string;
  /** Recent lock / reopen / close / revaluation events (Admin and Manager only). */
  history?: BooksHistoryRow[];
};

function parseDetails(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Books lock state for the status route and the settings page. History only for Admin/Manager. */
export async function booksStatus(user: Pick<SessionUser, "role">, db: DbClient = prisma, historyTake = 20): Promise<BooksStatus> {
  const controls = await getControls(db);
  const today = todayISO();
  const startMonth = controls.fyStartMonth;
  const lockedUntil = controls.booksLockedUntil ? istDayOf(controls.booksLockedUntil) : null;
  const currentStartYear = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) >= startMonth ? 0 : 1);
  const closableFys: BooksStatus["closableFys"] = [];
  for (let y = currentStartYear - 1; y >= currentStartYear - 5 && y >= MIN_YEAR; y--) {
    const range = fyRange(fyLabel(y, startMonth), startMonth);
    const to = range.to.toISOString().slice(0, 10);
    if (lockedUntil && lockedUntil >= to) break;
    closableFys.push({ label: range.label, from: range.from.toISOString().slice(0, 10), to });
  }
  // External (vendor-portal) users get the lock day for posting hints, not who locked it or why.
  const internal = user.role !== "VENDOR";
  let lockedBy: BooksStatus["lockedBy"] = null;
  if (internal && lockedUntil && controls.booksLockedById) {
    const u = await db.user.findUnique({ where: { id: controls.booksLockedById }, select: { id: true, name: true } });
    lockedBy = u ? { id: u.id, name: u.name } : null;
  }
  const status: BooksStatus = {
    hasCompany: controls.companyId !== null,
    locked: !!lockedUntil,
    lockedUntil,
    lockedAt: internal && lockedUntil && controls.booksLockedAt ? controls.booksLockedAt.toISOString() : null,
    lockedBy,
    reason: internal && lockedUntil ? controls.booksLockReason : null,
    fyStartMonth: startMonth,
    currentFy: fyLabel(currentStartYear, startMonth),
    closableFys,
    today,
  };
  if (ADMIN_MANAGER.includes(user.role as RoleName)) {
    const rows = await db.auditLog.findMany({
      where: { action: { in: [...BOOKS_AUDIT_ACTIONS] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: historyTake,
      select: { id: true, createdAt: true, action: true, userEmail: true, entity: true, entityId: true, details: true },
    });
    status.history = rows.map((r) => ({
      id: r.id, at: r.createdAt.toISOString(), action: r.action, userEmail: r.userEmail, entity: r.entity, entityId: r.entityId,
      details: parseDetails(r.details),
    }));
  }
  return status;
}

export async function getBooksStatus(user: SessionUser): Promise<Response> {
  return ok(await booksStatus(user));
}

/* ───────── lock / reopen / close FY ───────── */

/** POST /books/lock {upTo, reason}: Admin/Manager; upTo must be before today (IST) and after any current lock. */
export async function lockBooks(body: unknown, user: SessionUser): Promise<Response> {
  assertRole(user, ADMIN_MANAGER, "lock the books");
  const input = parse(lockSchema, body);
  const today = todayISO();
  if (input.upTo >= today) {
    throw new HttpError(`Lock the books up to a day before today (${ddmmyyyy(today)}); today's postings stay open`, 422);
  }
  const result = await prisma.$transaction(async (tx) => {
    const company = await loadCompany(tx);
    const current = lockDay(company);
    if (current && input.upTo === current) throw new HttpError(`The books are already locked up to ${ddmmyyyy(current)}`, 409);
    if (current && input.upTo < current) {
      throw new HttpError(`The books are locked up to ${ddmmyyyy(current)}; a lock cannot move earlier — an Admin can reopen the books`, 409);
    }
    const left = await unpostedInSpan(tx, current, input.upTo);
    await claimLock(tx, company, {
      booksLockedUntil: dayDate(input.upTo), booksLockedById: user.id, booksLockedAt: new Date(), booksLockReason: input.reason,
    });
    await audit(user.email, "BOOKS_LOCK", "Company", company.id, tx, {
      userId: user.id,
      details: { from: current, to: input.upTo, reason: input.reason, unpostedLeft: left.total },
    });
    return { lockedUntil: input.upTo, previous: current, unposted: left };
  });
  return ok(result);
}

/** POST /books/reopen {upTo|null, reason}: Admin; moves the lock earlier (upTo) or removes it (null). */
export async function reopenBooks(body: unknown, user: SessionUser): Promise<Response> {
  assertRole(user, ADMIN_ONLY, "reopen locked books");
  const input = parse(reopenSchema, body);
  const result = await prisma.$transaction(async (tx) => {
    const company = await loadCompany(tx);
    const current = lockDay(company);
    if (!current) throw new HttpError("The books are not locked", 409);
    if (input.upTo && input.upTo >= current) {
      throw new HttpError(`Reopening moves the lock earlier: choose a day before ${ddmmyyyy(current)}, or leave the date empty to open every period`, 422);
    }
    await claimLock(tx, company, input.upTo
      ? {
          booksLockedUntil: dayDate(input.upTo), booksLockedById: user.id, booksLockedAt: new Date(),
          booksLockReason: `Reopened after ${ddmmyyyy(input.upTo)}: ${input.reason}`,
        }
      : { booksLockedUntil: null, booksLockedById: null, booksLockedAt: null, booksLockReason: null });
    await audit(user.email, "BOOKS_REOPEN", "Company", company.id, tx, {
      userId: user.id,
      details: { from: current, to: input.upTo, reason: input.reason },
    });
    return { lockedUntil: input.upTo, previous: current };
  });
  return ok(result);
}

/**
 * POST /books/close-fy {fy, note?}: Admin/Manager; locks the books up to the last day of a finished FY.
 * 409 `{ error, blockers, counts, total }` when documents dated in the newly locked span are still
 * unposted (draft journals, invoices, vendor bills, notes, stock entries, pending GRNs, draft dispatches,
 * draft delivery challans, unprocessed sales / purchase returns).
 */
export async function closeFinancialYear(body: unknown, user: SessionUser): Promise<Response> {
  assertRole(user, ADMIN_MANAGER, "close a financial year");
  const input = parse(closeFySchema, body);
  try {
    const result = await prisma.$transaction(async (tx) => {
      const controls = await getControls(tx);
      const range = fyRange(input.fy, controls.fyStartMonth);
      const lastDay = range.to.toISOString().slice(0, 10);
      const today = todayISO();
      if (lastDay >= today) throw new HttpError(`FY ${range.label} has not ended yet — it ends on ${ddmmyyyy(lastDay)}`, 422);
      const company = await loadCompany(tx);
      const current = lockDay(company);
      if (current && current >= lastDay) {
        throw new HttpError(`FY ${range.label} is already closed: the books are locked up to ${ddmmyyyy(current)}`, 409);
      }
      const left = await unpostedInSpan(tx, current, lastDay);
      if (left.total > 0) {
        throw new BlockedError(
          `FY ${range.label} cannot be closed: ${left.total} document${left.total === 1 ? " is" : "s are"} dated on or before ${ddmmyyyy(lastDay)} and not posted yet — post, cancel or re-date ${left.total === 1 ? "it" : "them"} first`,
          { fy: range.label, blockers: left.blockers, counts: left.counts, total: left.total },
        );
      }
      const reason = input.note ? `FY ${range.label} closed: ${input.note}` : `FY ${range.label} closed`;
      await claimLock(tx, company, {
        booksLockedUntil: range.to, booksLockedById: user.id, booksLockedAt: new Date(), booksLockReason: reason,
      });
      await audit(user.email, "FY_CLOSE", "Company", company.id, tx, {
        userId: user.id,
        details: { fy: range.label, from: current, to: lastDay, note: input.note || null },
      });
      return { fy: range.label, lockedUntil: lastDay, previous: current };
    });
    return ok(result);
  } catch (err) {
    if (err instanceof BlockedError) return ok({ error: err.message, ...err.payload }, 409);
    throw err;
  }
}

/* ───────── manual-journal reversal ───────── */

const ROUND2_LINKS = [
  ["partyAdvances", "a party advance"],
  ["advanceAdjustments", "an advance adjustment"],
  ["advanceRefunds", "an advance refund"],
  ["tdsDeductions", "a TDS deduction"],
  ["tdsChallans", "a TDS challan"],
  ["tdsReceivables", "a TDS receivable"],
] as const;

export type JournalOrigin =
  | { kind: "MANUAL" }
  | { kind: "REVERSAL"; reversalOfId: number }
  | { kind: "LINKED"; what: string; href: string | null }
  | { kind: "SYSTEM" };

/**
 * Where a journal came from: a reversal (reversalOfId), a round-2 advance / TDS document, a manual
 * journal (an AuditLog POST row on JournalEntry exists — posted through journals/:id/post) or a
 * system journal posted directly by another document (postJournal).
 */
export async function journalOrigin(je: { id: number; reversalOfId: number | null }, db: DbClient = prisma): Promise<JournalOrigin> {
  if (je.reversalOfId) return { kind: "REVERSAL", reversalOfId: je.reversalOfId };
  const links = await db.journalEntry.findUnique({
    where: { id: je.id },
    select: {
      partyAdvances: { select: { id: true }, take: 1 },
      advanceAdjustments: { select: { advanceId: true }, take: 1 },
      advanceRefunds: { select: { advanceId: true }, take: 1 },
      tdsDeductions: { select: { id: true }, take: 1 },
      tdsChallans: { select: { id: true }, take: 1 },
      tdsReceivables: { select: { id: true }, take: 1 },
    },
  });
  if (links) {
    for (const [key, what] of ROUND2_LINKS) {
      const rows = links[key] as { id?: number; advanceId?: number }[];
      if (!rows.length) continue;
      const row = rows[0];
      const href = key === "partyAdvances" ? `/advances/${row.id}`
        : key === "advanceAdjustments" || key === "advanceRefunds" ? `/advances/${row.advanceId}`
          : key === "tdsChallans" ? "/tds/challans"
            : key === "tdsReceivables" ? "/tds/receivable"
              : "/tds";
      return { kind: "LINKED", what, href };
    }
  }
  const posted = await db.auditLog.findFirst({ where: { entity: "JournalEntry", entityId: je.id, action: "POST" }, select: { id: true } });
  return posted ? { kind: "MANUAL" } : { kind: "SYSTEM" };
}

/**
 * POST /journals/:id/reverse {reason, date?}: reverse a POSTED manual journal with a mirror entry
 * (every debit becomes a credit) dated `date` (default today IST), which must be open and not before
 * the original. Both entries stay POSTED; the reversal carries reversalOfId and reverseReason.
 */
export async function reverseJournal(id: number, body: unknown, user: SessionUser): Promise<Response> {
  if (!can(user.role, "journals", "write")) throw new HttpError(`Your role (${user.role}) cannot write journals`, 403);
  const input = parse(reverseSchema, body);
  const day = input.date ?? todayISO();
  const result = await prisma.$transaction(async (tx) => {
    const je = await tx.journalEntry.findUnique({
      where: { id },
      include: {
        lines: { include: { account: { select: { code: true } } }, orderBy: { id: "asc" } },
        reversedBy: { select: { id: true, number: true } },
      },
    });
    if (!je) throw new HttpError("Journal entry not found", 404);
    if (je.status !== "POSTED") throw new HttpError(`Only posted journals can be reversed; ${je.number} is ${je.status.toLowerCase()}`, 409);
    if (je.reversedBy) throw new HttpError(`${je.number} is already reversed by ${je.reversedBy.number}`, 409);
    const origin = await journalOrigin(je, tx);
    if (origin.kind === "REVERSAL") throw new HttpError(`${je.number} is itself a reversal; post a new journal instead`, 409);
    if (origin.kind === "LINKED") throw new HttpError(`${je.number} was posted by ${origin.what}; reverse or cancel it from that document`, 409);
    if (origin.kind === "SYSTEM") {
      throw new HttpError(`${je.number} is a system journal posted by a document; cancel or return that document instead`, 409);
    }
    const jeDay = istDayOf(je.date) ?? day;
    if (day < jeDay) throw new HttpError(`A reversal cannot be dated before the journal it reverses (${ddmmyyyy(jeDay)})`, 422);
    await assertBooksOpen(day, tx);

    const lines: JLine[] = je.lines.map((l) => ({
      accountCode: l.account.code,
      debit: Number(l.credit),
      credit: Number(l.debit),
      notes: l.notes ? `Reversal: ${l.notes}`.slice(0, 500) : `Reversal of ${je.number}`,
    }));
    const narration = `Reversal of ${je.number}: ${input.reason}`;
    const reversal = await postJournal(dayDate(day), narration, lines, tx);
    try {
      await tx.journalEntry.update({ where: { id: reversal.id }, data: { reversalOfId: je.id, reverseReason: input.reason } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new HttpError(`${je.number} was reversed meanwhile`, 409);
      }
      throw err;
    }
    const amount = r2(Number(reversal.totalDebit));
    await audit(user.email, "REVERSE", "JournalEntry", je.id, tx, {
      userId: user.id,
      details: { reversalId: reversal.id, reversalNumber: reversal.number, date: day, amount, reason: input.reason },
    });
    await audit(user.email, "REVERSAL_CREATE", "JournalEntry", reversal.id, tx, {
      userId: user.id,
      details: { reversalOfId: je.id, reversalOf: je.number, date: day, amount, reason: input.reason },
    });
    return { id: reversal.id, number: reversal.number, reversalOfId: je.id, reversalOf: je.number, date: day, amount };
  });
  return ok(result);
}

/* ───────── stock valuation and revaluation ───────── */

function asOfDay(raw: string | null | undefined, today: string): string {
  const s = (raw ?? "").trim();
  if (!s) return today;
  if (!isIsoDay(s)) throw new HttpError("Enter the valuation date as YYYY-MM-DD", 422);
  if (s > today) throw new HttpError("The valuation date cannot be in the future", 422);
  if (Number(s.slice(0, 4)) < MIN_YEAR) throw new HttpError(`The valuation date must be in ${MIN_YEAR} or later`, 422);
  return s;
}

/**
 * The newest POSTED revaluation journal dated after the IST day `asOf`, if any. A revaluation dated
 * before it would change the ledger that one already brought in line with the valuation, so the
 * later day's ledger would be off again: revaluations are posted in date order.
 */
async function laterRevaluation(asOf: string, db: DbClient): Promise<{ id: number; number: string; date: Date } | null> {
  const audits = await db.auditLog.findMany({
    where: { action: "STOCK_REVALUE", entity: "JournalEntry", entityId: { not: null } },
    select: { entityId: true },
  });
  const ids = [...new Set(audits.map((a) => a.entityId).filter((id): id is number => typeof id === "number"))];
  if (!ids.length) return null;
  return db.journalEntry.findFirst({
    where: { id: { in: ids }, status: "POSTED", date: { gte: istDayEndExclusive(asOf) } },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { id: true, number: true, date: true },
  });
}

function laterRevaluationMessage(later: { number: string; date: Date }, asOf: string): string {
  const laterDay = istDayOf(later.date) ?? asOf;
  return `Revaluation ${later.number} is dated ${ddmmyyyy(laterDay)}, after ${ddmmyyyy(asOf)}: revalue as of ${ddmmyyyy(laterDay)} or later`;
}

export type StockValuationPreview = StockValuation & {
  sourceLabels: typeof UNIT_VALUE_SOURCE_LABELS;
  booksLockedUntil: string | null;
  /** True when POST /stock-valuation/revalue would post a journal for this user and date. */
  canRevalue: boolean;
  /** Why a revaluation cannot be posted (when canRevalue is false). */
  revalueBlockedReason: string | null;
};

/** Preview data shared by the route and the valuation page. */
export async function stockValuationPreview(asOfRaw: string | null | undefined, user: Pick<SessionUser, "role">, db: DbClient = prisma): Promise<StockValuationPreview> {
  const today = todayISO();
  const asOf = asOfDay(asOfRaw, today);
  const valuation = await stockValuation(asOf, db);
  const controls = await getControls(db);
  const lockedUntil = controls.booksLockedUntil ? istDayOf(controls.booksLockedUntil) : null;
  let blocked: string | null = null;
  if (user.role !== "ADMIN") blocked = "Only an Admin can post a revaluation";
  else if (!valuation.stockAccount.exists) blocked = "The chart of accounts has no Stock account (1300)";
  else if (lockedUntil && asOf <= lockedUntil) blocked = `Books are locked up to ${ddmmyyyy(lockedUntil)}`;
  else if (Math.abs(valuation.totals.difference) < 0.01) blocked = "The ledger already matches the valuation";
  else {
    const later = await laterRevaluation(asOf, db);
    if (later) blocked = laterRevaluationMessage(later, asOf);
  }
  return { ...valuation, sourceLabels: UNIT_VALUE_SOURCE_LABELS, booksLockedUntil: lockedUntil, canRevalue: blocked === null, revalueBlockedReason: blocked };
}

/** GET /stock-valuation/preview?asOf=YYYY-MM-DD (Admin/Manager). */
export async function getStockValuationPreview(asOfRaw: string | null, user: SessionUser): Promise<Response> {
  assertRole(user, ADMIN_MANAGER, "view the stock valuation");
  return ok(await stockValuationPreview(asOfRaw, user));
}

/**
 * POST /stock-valuation/revalue {asOf?, reason, expectedDifference?} (Admin): one journal moving the
 * difference between the valued stock and GL Stock 1300 to Inventory Adjustment 5060
 * (Dr 1300 / Cr 5060 when the ledger is short, Dr 5060 / Cr 1300 when it is over). No journal when
 * the difference is below ₹0.01. `expectedDifference` (the previewed figure) refuses with 409 when
 * the valuation moved since the preview.
 */
export async function revalueStock(body: unknown, user: SessionUser): Promise<Response> {
  assertRole(user, ADMIN_ONLY, "post a stock revaluation");
  const input = parse(revalueSchema, body);
  const asOf = asOfDay(input.asOf, todayISO());
  const result = await prisma.$transaction(async (tx) => {
    await assertBooksOpen(asOf, tx);
    const v = await stockValuation(asOf, tx);
    if (!v.stockAccount.exists) throw new HttpError("The chart of accounts has no Stock account (1300); add it before revaluing", 422);
    const difference = v.totals.difference;
    if (input.expectedDifference !== null && Math.abs(r2(input.expectedDifference) - difference) >= 0.01) {
      throw new HttpError(`The valuation changed since the preview: the difference is now ${fmtMoney(difference)} — review it again`, 409);
    }
    const summary = {
      asOf, value: v.totals.value, outside: v.totals.outside, ledger: v.totals.ledger, difference, items: v.totals.items,
      zeroRateItems: v.totals.zeroRateItems,
    };
    if (Math.abs(difference) >= 0.01) {
      const later = await laterRevaluation(asOf, tx);
      if (later) throw new HttpError(laterRevaluationMessage(later, asOf), 409);
    }
    if (Math.abs(difference) < 0.01) return { skipped: true as const, journalId: null, journalNumber: null, ...summary };
    const narration = `Stock revaluation as of ${ddmmyyyy(asOf)}: ${input.reason}`;
    const je = await autoJournalStockValue(dayDate(asOf), narration, difference, ACC.InventoryAdjustment, tx);
    if (!je) return { skipped: true as const, journalId: null, journalNumber: null, ...summary };
    const bySource = Object.fromEntries(Object.entries(v.bySource).filter(([, s]) => s.items > 0));
    await audit(user.email, "STOCK_REVALUE", "JournalEntry", je.id, tx, {
      userId: user.id,
      details: { ...summary, reason: input.reason, journalNumber: je.number, bySource },
    });
    return { skipped: false as const, journalId: je.id, journalNumber: je.number, ...summary };
  });
  return ok(result);
}
