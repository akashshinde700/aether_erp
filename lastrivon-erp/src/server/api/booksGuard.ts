/**
 * Round 3 · B10 financeCore: the books-lock entry guards of createDoc and runAction.
 *
 * The books lock (Company.booksLockedUntil, set through POST /books/lock and /books/close-fy) is
 * enforced at three levels. Each one is a no-op while the books are open, which is the default.
 *  - lib/journal.ts postJournal and lib/stock.ts postMovement refuse every journal and stock row
 *    dated on or before the locked IST day (409 "Books are locked up to DD-MM-YYYY"). Every posting
 *    path goes through them, round-2 advances, TDS, lots and service calls included.
 *  - createDoc (documents.ts) refuses a new dated financial or stock document inside locked books
 *    (assertCreateBooksOpen): invoices, payments, journals, stock entries, GRNs, dispatch challans,
 *    vendor bills and production batches. Drafts are refused too, so nothing waits in a closed period.
 *  - runAction (actions.ts) refuses a posting or cancel action whose postings would land inside
 *    locked books, before any work is done (assertActionBooksOpen). It also covers journals/post,
 *    which marks a draft journal POSTED in place without calling postJournal.
 *
 * Cancels post their reversal on today's business day (reversal-only cancels), so a document dated
 * inside locked books can still be cancelled while today is open. Actions served by round-3
 * extensions (GRN, stock-entry, production and transfer cancels, PO cancel and short-close) never
 * reach runAction; their modules check the lock for the day they post on.
 */
import { prisma, type DbClient } from "@/lib/db";
import { dateOf } from "@/lib/api";
import { assertBooksOpen } from "@/lib/controls";
import { businessDay } from "@/lib/format";
import { POSTED_VENDOR_BILL_STATUSES } from "@/lib/vendorBill";

/** createDoc resources whose `date` is a posting date (or becomes one when the draft is posted). */
export const BOOKS_GUARDED_CREATE_RESOURCES = [
  "invoices",
  "payments",
  "journals",
  "stock-entries",
  "grn",
  "dispatch",
  "vendor-bills",
  "production",
] as const;

const GUARDED_CREATE: ReadonlySet<string> = new Set(BOOKS_GUARDED_CREATE_RESOURCES);

/**
 * createDoc entry guard: 409 "Books are locked up to DD-MM-YYYY" when `resource` is a dated
 * financial or stock document and `date` (createDoc's `dateOf(body.date)`, today when blank) falls
 * inside locked books. Other resources, and every resource while the books are open, pass.
 */
export async function assertCreateBooksOpen(resource: string, date: Date, db: DbClient = prisma): Promise<void> {
  if (!GUARDED_CREATE.has(resource)) return;
  await assertBooksOpen(date, db);
}

/** The day an action posts on; null when it posts nothing (or the document is missing: the handler answers 404). */
type PostingDay = (id: number, body: Record<string, unknown>, db: DbClient) => Promise<Date | null>;

/** The request's `date`, read the way the handlers read it (dateOf: blank means today). An unreadable date is left to the handler's own 400. */
function requestDay(body: Record<string, unknown>): Date | null {
  try {
    return dateOf(body.date);
  } catch {
    return null;
  }
}

const fromRequest: PostingDay = async (_id, body) => requestDay(body);
const today: PostingDay = async () => businessDay();

/**
 * Built-in runAction posting and cancel actions, and the day each one posts on (the same day the
 * handler passes to postJournal / postMovement):
 *  - document-dated postings: the document's own date;
 *  - request-dated postings: body.date, today when blank;
 *  - today's postings: stock that moves on the day of the action;
 *  - cancels: the reversal day (today), only when there is a posting to reverse.
 * quality/result is deliberately absent: a gate QC's disposition is pull-based and waits (PENDING)
 * while the books are locked, so the decision itself must still be recordable.
 */
export const BOOKS_GUARDED_ACTIONS: Readonly<Record<string, PostingDay>> = {
  "invoices/issue": async (id, _b, db) => (await db.salesInvoice.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,
  "dispatch/dispatch": async (id, _b, db) => (await db.dispatchChallan.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,
  "sales-returns/process": async (id, _b, db) => (await db.salesReturn.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,
  "purchase-returns/process": async (id, _b, db) => (await db.purchaseReturn.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,
  "grn/accept": async (id, _b, db) => (await db.gRN.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,
  "journals/post": async (id, _b, db) => (await db.journalEntry.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,
  "stock-entries/post": async (id, _b, db) => (await db.stockEntry.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,
  "vendor-bills/post": async (id, _b, db) => (await db.vendorBill.findUnique({ where: { id }, select: { date: true } }))?.date ?? null,

  "invoices/payments": fromRequest,
  "vendor-bills/pay": fromRequest,
  "production/complete": fromRequest,
  "vendor-work-orders/issue": fromRequest,

  "issue-slips/consume": today,
  "jobwork/receive": today,

  "dispatch/cancel": async (id, _b, db) => {
    const dc = await db.dispatchChallan.findUnique({ where: { id }, select: { status: true } });
    return dc?.status === "DISPATCHED" ? businessDay() : null;
  },
  "vendor-bills/cancel": async (id, _b, db) => {
    const vb = await db.vendorBill.findUnique({ where: { id }, select: { status: true } });
    return vb && POSTED_VENDOR_BILL_STATUSES.includes(vb.status) ? businessDay() : null;
  },
};

/** The posting day of a runAction action, or null when it is not a guarded action or posts nothing. */
export async function actionPostingDay(
  resource: string,
  id: number,
  action: string,
  body: Record<string, unknown>,
  db: DbClient = prisma,
): Promise<Date | null> {
  const resolve = BOOKS_GUARDED_ACTIONS[`${resource}/${action}`];
  return resolve ? resolve(id, body, db) : null;
}

/**
 * runAction entry guard: 409 "Books are locked up to DD-MM-YYYY" when a posting or cancel action
 * would post on a day inside locked books. A no-op for every other action and while the books are
 * open. The handlers (and postJournal / postMovement) still check inside their transactions.
 */
export async function assertActionBooksOpen(
  resource: string,
  id: number,
  action: string,
  body: Record<string, unknown>,
  db: DbClient = prisma,
): Promise<void> {
  if (!BOOKS_GUARDED_ACTIONS[`${resource}/${action}`]) return;
  // Open books (the default): no document lookup at all.
  const lock = await db.company.findFirst({ orderBy: { id: "asc" }, select: { booksLockedUntil: true } });
  if (!lock?.booksLockedUntil) return;
  const day = await actionPostingDay(resource, id, action, body, db);
  if (day) await assertBooksOpen(day, db);
}
