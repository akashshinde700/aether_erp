/**
 * Round 3 · B4 stockEntryControls: stock entries (opening balances and adjustments) with reason
 * codes, maker-checker approval and reversal-only cancels.
 *
 *   POST /stock-entries                 create a DRAFT (createDoc "stock-entries" delegates here)
 *   POST /stock-entries/:id/post        post a DRAFT to the ledger (runAction delegates here)
 *   POST /stock-entries/:id/submit      DRAFT ADJUSTMENT → PENDING_APPROVAL (requireStockEntryApproval)
 *   POST /stock-entries/:id/approve     PENDING_APPROVAL → POSTED (APPROVE_STOCK_ENTRY; not the creator unless ADMIN)
 *   POST /stock-entries/:id/reject      PENDING_APPROVAL → REJECTED {reason}
 *   POST /stock-entries/:id/cancel      {reason}: DRAFT / PENDING_APPROVAL → CANCELLED (no stock effect);
 *                                       POSTED → CANCELLED with STOCK_ENTRY_CANCEL mirror movements and a
 *                                       journal reversal at the posted rates (manager or APPROVE_STOCK_ENTRY)
 *   GET  /stock-entries/:id             one entry with its lines, ledger rows and the actions the user may take
 *
 * Rules
 * - ADJUSTMENT: a missing reasonCode defaults to PHYSICAL_COUNT (either direction), so round-1/2
 *   callers keep working. Direction rules apply only to an explicit code: FOUND adds; DAMAGE, EXPIRY,
 *   THEFT_LOSS and SCRAP remove; PHYSICAL_COUNT and OTHER go either way, OTHER with notes. In WIP,
 *   QC_HOLD and REJECTED warehouses (effectiveKind) only PHYSICAL_COUNT and SCRAP are allowed.
 * - Company.requireStockEntryApproval (default off) applies to ADJUSTMENT only: a direct post is 409
 *   "This adjustment needs approval — submit it"; OPENING entries always post directly. With the flag
 *   off, posting behaves exactly as before. Submit and approve both check today's stock first (a
 *   plain 409 naming the item), and approve posts through the same code as a direct post.
 * - Valuation (perpetual inventory, see lib/journal.ts): a line that removes stock is valued at
 *   itemValuationRate; a line that adds stock at its entered rate when > 0, else at itemValuationRate.
 *   The rate used is stored in StockEntryLine.postedRate, so a cancel reverses exactly that value.
 *   OPENING posts against Opening Balance Equity (3200), ADJUSTMENT against Inventory Adjustment (5060).
 * - Postings and reversals check the books lock (assertBooksOpen) for the date they post on.
 */
import type { Prisma, StockAdjustReason, StockEntryStatus, StockEntryType } from "@prisma/client";
import { z } from "zod";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, num, ok, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { currentBalance, postMovement } from "@/lib/stock";
import { ACC, autoJournalStockValue, itemValuationRate } from "@/lib/journal";
import { notifyUsers } from "@/lib/notify";
import { can } from "@/lib/permissions";
import { assertBooksOpen, getControls } from "@/lib/controls";
import { assertGrant, grantHolders, hasGrant } from "@/lib/grants";
import { WAREHOUSE_KIND_LABELS, effectiveKind } from "@/lib/warehouseKind";
import { businessDay, fmtMoney, fmtQty } from "@/lib/format";
import { linesOf, r2, r3 } from "./helpers";
import {
  ADJUST_REASONS,
  ADJUST_REASON_LABELS,
  DEFAULT_ADJUST_REASON,
  REASON_MIN,
  RESTRICTED_KIND_REASONS,
  STOCK_ENTRY_MAX_LINES,
  STOCK_ENTRY_STATUS_LABELS,
  directionError,
  isAdjustReason,
  isRestrictedKind,
  type AdjustReasonKey,
} from "@/app/(dashboard)/stock-entries/_meta";

type Tx = Prisma.TransactionClient;
type EntryWithLines = Prisma.StockEntryGetPayload<{ include: { lines: true } }>;

const MODULE = "stock-entries";
const GRANT = "APPROVE_STOCK_ENTRY" as const;
const EPS = 0.0005;

/* ───────── input schemas ───────── */

const text = (max: number) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v === null || v === undefined ? "" : String(v).trim()))
  .refine((v) => v.length <= max, `must be at most ${max} characters`);

const headerExtrasSchema = z.object({
  reasonCode: z.union([z.string(), z.null()]).optional(),
  notes: text(2000),
});
const lineNotesSchema = z.object({ notes: text(300) });
const reasonSchema = z.object({ reason: text(500) });

function parse<T>(schema: z.ZodType<T>, body: unknown, context = ""): T {
  const res = schema.safeParse(body);
  if (!res.success) {
    const first = res.error.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(`${context}${first ? `${where}${first.message}` : "Invalid request"}`, 422);
  }
  return res.data;
}

/** The explicit reason code of a request (null when none was given); 422 for an unknown code. */
function explicitReason(raw: unknown): AdjustReasonKey | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new HttpError("reasonCode must be one of " + ADJUST_REASONS.join(", "), 422);
  const code = raw.trim().toUpperCase();
  if (!code) return null;
  if (!isAdjustReason(code)) {
    throw new HttpError(`Unknown adjustment reason "${raw.trim()}" — use one of ${ADJUST_REASONS.join(", ")}`, 422);
  }
  return code;
}

/* ───────── helpers ───────── */

const statusLabel = (s: StockEntryStatus) => STOCK_ENTRY_STATUS_LABELS[s]?.toLowerCase() ?? s.toLowerCase();

/** Narration of the journal a posted entry wrote (pinned by tests/inventory-valuation.test.ts). */
const postingNarration = (se: { number: string; type: StockEntryType }) => `Stock entry ${se.number} (${se.type.toLowerCase()})`;
const contraAccount = (type: StockEntryType) => (type === "OPENING" ? ACC.OpeningEquity : ACC.InventoryAdjustment);

async function loadEntry(tx: DbClient, id: number): Promise<EntryWithLines> {
  const se = await tx.stockEntry.findUnique({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });
  if (!se) throw new HttpError("Stock entry not found", 404);
  return se;
}

/** The maker of an entry may not decide it, unless they are an Admin (legacy rows without a creator are open). */
function isMaker(se: { createdById: number | null }, user: SessionUser): boolean {
  return se.createdById !== null && se.createdById === user.id && user.role !== "ADMIN";
}

/** The day a cancel posts on: today (IST business day), or the entry's own date if that is later. */
function reversalDay(entryDate: Date): Date {
  const today = businessDay();
  return entryDate.getTime() > today.getTime() ? entryDate : today;
}

/** The valuation rate a line posts at: entered rate for an increase (> 0), else the item's valuation rate. */
async function lineRate(qty: number, entered: Prisma.Decimal | null, itemId: number, db: DbClient): Promise<number> {
  const rate = entered === null ? 0 : Number(entered);
  if (qty > 0 && Number.isFinite(rate) && rate > 0) return rate;
  return itemValuationRate(itemId, db);
}

/** Estimated value of an unposted entry (what posting it now would write to Stock 1300). */
async function estimateValue(db: DbClient, se: EntryWithLines): Promise<number> {
  let value = 0;
  for (const l of se.lines) {
    const qty = Number(l.qty);
    if (qty === 0) continue;
    value = r2(value + qty * (await lineRate(qty, l.rate, l.itemId, db)));
  }
  return value;
}

/** 409 when a decrease asks for more than the warehouse holds today (posting re-checks at the entry date). */
async function assertStockCovers(db: DbClient, se: EntryWithLines, hint = ""): Promise<void> {
  const out = new Map<number, number>();
  for (const l of se.lines) {
    const qty = Number(l.qty);
    if (qty < 0) out.set(l.itemId, r3((out.get(l.itemId) ?? 0) - qty));
  }
  for (const [itemId, qty] of out) {
    const have = await currentBalance(itemId, se.warehouseId, db);
    if (have + EPS < qty) {
      const [item, wh] = await Promise.all([
        db.item.findUnique({ where: { id: itemId }, select: { code: true } }),
        db.warehouse.findUnique({ where: { id: se.warehouseId }, select: { code: true } }),
      ]);
      throw new HttpError(
        `Only ${fmtQty(have)} of ${item?.code ?? `item #${itemId}`} is in ${wh?.code ?? "the warehouse"}; this adjustment removes ${fmtQty(qty)}${hint}`,
        409,
      );
    }
  }
}

/* ───────── create (createDoc "stock-entries") ───────── */

/**
 * Create a DRAFT stock entry. Same request shape and legacy messages as the round-1 createDoc case:
 * { warehouseId, type: "OPENING" | other → ADJUSTMENT, date?, notes?, lines: [{itemId, qty, rate?, notes?}],
 *   reasonCode? (ADJUSTMENT only) }.
 */
export async function createStockEntry(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const date = dateOf(body.date);
  const warehouseId = posInt(body.warehouseId);
  if (!warehouseId) return bad("Select a warehouse");
  const type: StockEntryType = body.type === "OPENING" ? "OPENING" : "ADJUSTMENT";
  const raw = linesOf(body);
  if (raw.length > STOCK_ENTRY_MAX_LINES) return bad(`A stock entry can have at most ${STOCK_ENTRY_MAX_LINES} lines`, 422);
  const ls = raw
    .map((l, i) => ({
      itemId: posInt(l.itemId),
      qty: r3(num(l.qty)),
      rate: l.rate !== undefined && l.rate !== "" && l.rate !== null ? r2(num(l.rate)) : null,
      notes: parse(lineNotesSchema, { notes: l.notes }, `Line ${i + 1}: `).notes || null,
      row: i + 1,
    }))
    .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty !== 0);
  if (!ls.length) return bad("Add at least one line with non-zero quantity");
  if (type === "OPENING" && ls.some((l) => l.qty < 0)) {
    return bad("Opening stock entry quantities must be positive", 422);
  }
  const extras = parse(headerExtrasSchema, { reasonCode: body.reasonCode ?? null, notes: body.notes });
  const notes = extras.notes || null;
  // Opening balances carry no adjustment reason (a code sent with one is ignored).
  const given = type === "ADJUSTMENT" ? explicitReason(extras.reasonCode) : null;
  const reasonCode: StockAdjustReason | null = type === "ADJUSTMENT" ? (given ?? DEFAULT_ADJUST_REASON) : null;
  if (given) {
    const err = directionError(given, ls.map((l) => l.qty));
    if (err) return bad(err, 422);
    if (given === "OTHER" && !notes) return bad('Explain an "Other" adjustment in the notes', 422);
  }

  const entry = await prisma.$transaction(async (tx) => {
    const wh = await tx.warehouse.findUnique({
      where: { id: warehouseId },
      select: { id: true, code: true, name: true, kind: true, isActive: true },
    });
    if (!wh) throw new HttpError("Warehouse not found", 404);
    if (!wh.isActive) throw new HttpError(`Warehouse ${wh.code} is inactive — reactivate it or pick another warehouse`, 422);
    const kind = effectiveKind(wh);
    if (reasonCode && isRestrictedKind(kind) && !RESTRICTED_KIND_REASONS.includes(reasonCode)) {
      throw new HttpError(
        `${WAREHOUSE_KIND_LABELS[kind]} stock (${wh.code}) can only be adjusted for a physical count or scrap`,
        422,
      );
    }
    const items = await tx.item.findMany({
      where: { id: { in: [...new Set(ls.map((l) => l.itemId))] } },
      select: { id: true, code: true, type: true, isActive: true },
    });
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const l of ls) {
      const it = byId.get(l.itemId);
      if (!it) throw new HttpError(`Line ${l.row}: item #${l.itemId} not found`, 422);
      if (it.type === "SERVICE") throw new HttpError(`${it.code} is a service item and holds no stock`, 422);
      if (l.qty > 0 && !it.isActive) throw new HttpError(`${it.code} is inactive — reactivate it before adding stock`, 422);
      if (l.rate !== null && (!Number.isFinite(l.rate) || l.rate < 0)) throw new HttpError(`${it.code}: the rate cannot be negative`, 422);
    }
    await assertBooksOpen(date, tx);
    const number = await nextNumber("SE", tx);
    const created = await tx.stockEntry.create({
      data: {
        number,
        date,
        warehouseId,
        type,
        status: "DRAFT",
        notes,
        reasonCode,
        createdById: user.id,
        // A decrease is always valued at the item's valuation rate, so a rate entered on it is dropped.
        lines: { create: ls.map((l) => ({ itemId: l.itemId, qty: l.qty, rate: l.qty > 0 ? l.rate : null, notes: l.notes })) },
      },
    });
    await audit(user.email, "CREATE", "StockEntry", created.id, tx, {
      userId: user.id,
      details: {
        number,
        type,
        reasonCode,
        reasonDefaulted: type === "ADJUSTMENT" && !given,
        warehouse: wh.code,
        lines: ls.length,
      },
    });
    return created;
  });
  return ok({ id: entry.id, number: entry.number });
}

/* ───────── post (runAction "stock-entries/post") and the shared posting code ───────── */

function notDraftMessage(se: { number: string; status: StockEntryStatus }): string {
  switch (se.status) {
    case "POSTED":
      return `Stock entry ${se.number} is already posted`;
    case "PENDING_APPROVAL":
      return `Stock entry ${se.number} is waiting for approval — it posts when an approver approves it`;
    case "REJECTED":
      return `Stock entry ${se.number} was rejected — create a new entry`;
    default:
      return `A ${statusLabel(se.status)} stock entry cannot be posted`;
  }
}

export type PostedStockEntry = { value: number; journal: string | null; movements: number };

/**
 * Post an entry claimed from `from`: ledger movements (refType = entry type), the stock-value journal
 * and postedRate per line. Used by a direct post (DRAFT) and by approve (PENDING_APPROVAL).
 */
async function postEntryTx(
  tx: Tx,
  se: EntryWithLines,
  from: "DRAFT" | "PENDING_APPROVAL",
  user: SessionUser,
  approval: { approvedById: number; approvedAt: Date } | null,
): Promise<PostedStockEntry> {
  await assertBooksOpen(se.date, tx);
  const claim = await tx.stockEntry.updateMany({
    where: { id: se.id, status: from },
    data: { status: "POSTED", ...(approval ?? {}) },
  });
  if (claim.count !== 1) throw new HttpError(`Stock entry ${se.number} changed while posting — refresh and try again`, 409);

  const note = se.reasonCode ? ADJUST_REASON_LABELS[se.reasonCode] : null;
  let stockValue = 0;
  let movements = 0;
  const posted: { itemId: number; qty: number; rate: number }[] = [];
  for (const l of se.lines) {
    const qty = Number(l.qty);
    if (qty === 0) continue;
    await postMovement(
      {
        itemId: l.itemId,
        warehouseId: se.warehouseId,
        date: se.date,
        refType: se.type,
        refId: se.id,
        refNo: se.number,
        qtyIn: qty > 0 ? qty : 0,
        qtyOut: qty < 0 ? -qty : 0,
        notes: note,
      },
      tx,
    );
    movements += 1;
    const rate = await lineRate(qty, l.rate, l.itemId, tx);
    await tx.stockEntryLine.update({ where: { id: l.id }, data: { postedRate: rate } });
    stockValue = r2(stockValue + qty * rate);
    posted.push({ itemId: l.itemId, qty, rate });
  }
  // Perpetual inventory: opening stock is equity; adjustments are gains/losses.
  const journal = await autoJournalStockValue(se.date, postingNarration(se), stockValue, contraAccount(se.type), tx);
  await audit(user.email, "POST", "StockEntry", se.id, tx, {
    userId: user.id,
    details: {
      number: se.number,
      type: se.type,
      reasonCode: se.reasonCode,
      value: stockValue,
      journal: journal?.number ?? null,
      approvedBy: approval ? user.email : undefined,
      lines: posted.slice(0, 50),
    },
  });
  return { value: stockValue, journal: journal?.number ?? null, movements };
}

/** POST /stock-entries/:id/post — a DRAFT straight to the ledger (refused for adjustments under approval). */
export async function postStockEntry(id: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    const se = await loadEntry(tx, id);
    if (se.status !== "DRAFT") throw new HttpError(notDraftMessage(se), 409);
    if (se.type === "ADJUSTMENT" && (await getControls(tx)).requireStockEntryApproval) {
      throw new HttpError("This adjustment needs approval — submit it", 409);
    }
    return postEntryTx(tx, se, "DRAFT", user, null);
  });
  return ok({ id, status: "POSTED", ...result });
}

/**
 * Round 6 · masters: create an OPENING stock entry and post it in the caller's transaction (opening
 * stock entered on the item form). The same rules as POST /stock-entries followed by
 * POST /stock-entries/:id/post: an active warehouse, stockable active items, non-negative rates,
 * positive quantities, the books lock, then postEntryTx (ledger rows, postedRate, Dr Stock 1300 /
 * Cr Opening Balance Equity 3200 at the entered rate, else the item's valuation rate). Opening entries
 * never need approval. Throws HttpError (the caller's transaction rolls back).
 */
export async function createPostedOpeningTx(
  tx: Tx,
  input: { warehouseId: number; date: Date; notes?: string | null; lines: { itemId: number; qty: number; rate: number | null }[] },
  user: SessionUser,
): Promise<{ id: number; number: string } & PostedStockEntry> {
  const ls = input.lines.map((l) => ({ itemId: l.itemId, qty: r3(l.qty), rate: l.rate === null ? null : r2(l.rate) })).filter((l) => l.qty !== 0);
  if (!ls.length) throw new HttpError("Add at least one line with non-zero quantity", 422);
  if (ls.length > STOCK_ENTRY_MAX_LINES) throw new HttpError(`A stock entry can have at most ${STOCK_ENTRY_MAX_LINES} lines`, 422);
  if (ls.some((l) => l.qty < 0)) throw new HttpError("Opening stock entry quantities must be positive", 422);
  const wh = await tx.warehouse.findUnique({ where: { id: input.warehouseId }, select: { id: true, code: true, isActive: true } });
  if (!wh) throw new HttpError("Warehouse not found", 404);
  if (!wh.isActive) throw new HttpError(`Warehouse ${wh.code} is inactive — reactivate it or pick another warehouse`, 422);
  const items = await tx.item.findMany({ where: { id: { in: [...new Set(ls.map((l) => l.itemId))] } }, select: { id: true, code: true, type: true, isActive: true } });
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const l of ls) {
    const it = byId.get(l.itemId);
    if (!it) throw new HttpError(`Item #${l.itemId} not found`, 422);
    if (it.type === "SERVICE") throw new HttpError(`${it.code} is a service item and holds no stock`, 422);
    if (!it.isActive) throw new HttpError(`${it.code} is inactive — reactivate it before adding stock`, 422);
    if (l.rate !== null && (!Number.isFinite(l.rate) || l.rate < 0)) throw new HttpError(`${it.code}: the rate cannot be negative`, 422);
  }
  await assertBooksOpen(input.date, tx);
  const number = await nextNumber("SE", tx);
  const notes = input.notes?.trim() ? input.notes.trim().slice(0, 2000) : null;
  const created = await tx.stockEntry.create({
    data: {
      number, date: input.date, warehouseId: wh.id, type: "OPENING", status: "DRAFT", notes, reasonCode: null, createdById: user.id,
      lines: { create: ls.map((l) => ({ itemId: l.itemId, qty: l.qty, rate: l.rate })) },
    },
  });
  await audit(user.email, "CREATE", "StockEntry", created.id, tx, {
    userId: user.id,
    details: { number, type: "OPENING", reasonCode: null, reasonDefaulted: false, warehouse: wh.code, lines: ls.length },
  });
  const posted = await postEntryTx(tx, await loadEntry(tx, created.id), "DRAFT", user, null);
  return { id: created.id, number, ...posted };
}

/* ───────── submit / approve / reject ───────── */

async function submitEntry(id: number, user: SessionUser): Promise<Response> {
  await prisma.$transaction(async (tx) => {
    const se = await loadEntry(tx, id);
    if (se.type !== "ADJUSTMENT") throw new HttpError("Opening entries post directly — they need no approval", 409);
    if (se.status !== "DRAFT") throw new HttpError(`A ${statusLabel(se.status)} stock entry cannot be submitted`, 409);
    if (!(await getControls(tx)).requireStockEntryApproval) {
      throw new HttpError("Stock adjustments do not need approval — post it directly", 409);
    }
    await assertBooksOpen(se.date, tx);
    await assertStockCovers(tx, se);
    const claim = await tx.stockEntry.updateMany({
      where: { id, status: "DRAFT" },
      data: { status: "PENDING_APPROVAL", submittedAt: new Date(), rejectReason: null, approvedById: null, approvedAt: null },
    });
    if (claim.count !== 1) throw new HttpError(`Stock entry ${se.number} changed — refresh and try again`, 409);
    const estimate = await estimateValue(tx, se);
    const reason = se.reasonCode ? ADJUST_REASON_LABELS[se.reasonCode] : "Adjustment";
    const approvers = (await grantHolders(GRANT, tx)).filter((uid) => uid !== user.id && uid !== se.createdById);
    await notifyUsers(approvers, {
      type: "APPROVAL",
      title: `Stock adjustment ${se.number} awaits approval`,
      body: `${user.name} · ${reason} · ${se.lines.length} line(s) · ${estimate < 0 ? "write-off" : "gain"} ${fmtMoney(Math.abs(estimate))}`,
      link: `/stock-entries/${id}`,
    }, tx);
    await audit(user.email, "SUBMIT", "StockEntry", id, tx, {
      userId: user.id,
      details: { number: se.number, reasonCode: se.reasonCode, estimatedValue: estimate, notified: approvers.length },
    });
  });
  return ok({ id, status: "PENDING_APPROVAL" });
}

async function approveEntry(id: number, user: SessionUser): Promise<Response> {
  const result = await prisma.$transaction(async (tx) => {
    await assertGrant(user, GRANT, tx);
    const se = await loadEntry(tx, id);
    if (se.status !== "PENDING_APPROVAL") {
      throw new HttpError(`Only an adjustment waiting for approval can be approved (${se.number} is ${statusLabel(se.status)})`, 409);
    }
    if (isMaker(se, user)) throw new HttpError("You created this adjustment — another approver must approve it", 403);
    // Stock may have moved since it was submitted: say so plainly (posting re-checks at the entry date).
    await assertStockCovers(tx, se, " — reject it or ask for a recount");
    const posted = await postEntryTx(tx, se, "PENDING_APPROVAL", user, { approvedById: user.id, approvedAt: new Date() });
    if (se.createdById && se.createdById !== user.id) {
      await notifyUsers([se.createdById], {
        type: "STOCK",
        title: `Stock adjustment ${se.number} approved`,
        body: `Approved and posted by ${user.name}`,
        link: `/stock-entries/${id}`,
      }, tx);
    }
    await audit(user.email, "APPROVE", "StockEntry", id, tx, {
      userId: user.id,
      details: { number: se.number, value: posted.value, journal: posted.journal },
    });
    return posted;
  });
  return ok({ id, status: "POSTED", ...result });
}

async function rejectEntry(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parse(reasonSchema, body);
  await prisma.$transaction(async (tx) => {
    await assertGrant(user, GRANT, tx);
    if (reason.length < REASON_MIN) throw new HttpError("Give the reason for rejecting this adjustment", 422);
    const se = await loadEntry(tx, id);
    if (se.status !== "PENDING_APPROVAL") {
      throw new HttpError(`Only an adjustment waiting for approval can be rejected (${se.number} is ${statusLabel(se.status)})`, 409);
    }
    if (isMaker(se, user)) {
      throw new HttpError("You created this adjustment — another approver must review it (cancel it to withdraw it)", 403);
    }
    const claim = await tx.stockEntry.updateMany({
      where: { id, status: "PENDING_APPROVAL" },
      data: { status: "REJECTED", rejectReason: reason },
    });
    if (claim.count !== 1) throw new HttpError(`Stock entry ${se.number} changed — refresh and try again`, 409);
    if (se.createdById && se.createdById !== user.id) {
      await notifyUsers([se.createdById], {
        type: "STOCK",
        title: `Stock adjustment ${se.number} rejected`,
        body: `${user.name}: ${reason}`,
        link: `/stock-entries/${id}`,
      }, tx);
    }
    await audit(user.email, "REJECT", "StockEntry", id, tx, { userId: user.id, details: { number: se.number, reason } });
  });
  return ok({ id, status: "REJECTED" });
}

/* ───────── cancel (reversal only) ───────── */

export type CancelledStockEntry = { reversed: boolean; mirrorDate: string | null; movements: number; journal: string | null; value: number };

async function cancelEntry(id: number, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const { reason } = parse(reasonSchema, body);
  const result = await prisma.$transaction(async (tx): Promise<CancelledStockEntry> => {
    const se = await loadEntry(tx, id);
    if (reason.length < REASON_MIN) throw new HttpError("Give the reason for cancelling this stock entry", 422);
    if (se.status === "CANCELLED") throw new HttpError(`Stock entry ${se.number} is already cancelled`, 409);
    if (se.status === "REJECTED") throw new HttpError(`Stock entry ${se.number} was rejected — there is nothing to cancel`, 409);

    if (se.status === "DRAFT" || se.status === "PENDING_APPROVAL") {
      const allowed = se.createdById === user.id || (await hasGrant(user, GRANT, tx));
      if (!allowed) {
        throw new HttpError("Only the person who created this entry, a manager or a stock-entry approver can cancel it", 403);
      }
      const claim = await tx.stockEntry.updateMany({
        where: { id, status: se.status },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
      });
      if (claim.count !== 1) throw new HttpError(`Stock entry ${se.number} changed — refresh and try again`, 409);
      if (se.createdById && se.createdById !== user.id) {
        await notifyUsers([se.createdById], {
          type: "STOCK", title: `Stock entry ${se.number} cancelled`, body: `${user.name}: ${reason}`, link: `/stock-entries/${id}`,
        }, tx);
      }
      await audit(user.email, "CANCEL", "StockEntry", id, tx, {
        userId: user.id, details: { number: se.number, from: se.status, reason, reversed: false },
      });
      return { reversed: false, mirrorDate: null, movements: 0, journal: null, value: 0 };
    }

    // POSTED: reversal only — mirror movements and a reversing journal, never a delete.
    if (!(await hasGrant(user, GRANT, tx))) {
      throw new HttpError("Cancelling a posted stock entry needs a manager or the Stock-entry approval right", 403);
    }
    const day = reversalDay(se.date);
    await assertBooksOpen(day, tx);
    const claim = await tx.stockEntry.updateMany({
      where: { id, status: "POSTED" },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason },
    });
    if (claim.count !== 1) throw new HttpError(`Stock entry ${se.number} changed — refresh and try again`, 409);

    // The entry's own ledger rows (refId, or refNo for seeded rows that carry only the number).
    const rows = await tx.stockLedger.findMany({
      where: { refType: se.type, OR: [{ refId: se.id }, { refId: null, refNo: se.number }] },
      orderBy: { id: "asc" },
      select: {
        itemId: true, warehouseId: true, qtyIn: true, qtyOut: true,
        item: { select: { code: true } }, warehouse: { select: { code: true } },
      },
    });
    const mirrorNote = `Stock entry ${se.number} cancelled: ${reason}`.slice(0, 300);
    const mirror = (r: (typeof rows)[number], qtyIn: number, qtyOut: number) => postMovement({
      itemId: r.itemId, warehouseId: r.warehouseId, date: day, refType: "STOCK_ENTRY_CANCEL", refId: se.id, refNo: se.number,
      qtyIn, qtyOut, notes: mirrorNote,
    }, tx);
    let movements = 0;
    // Give back what the entry removed first, then take out what it added.
    for (const r of rows.filter((x) => Number(x.qtyOut) > 0)) {
      await mirror(r, Number(r.qtyOut), 0);
      movements += 1;
    }
    for (const r of rows.filter((x) => Number(x.qtyIn) > 0)) {
      try {
        await mirror(r, 0, Number(r.qtyIn));
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) {
          const left = await currentBalance(r.itemId, r.warehouseId, tx);
          throw new HttpError(
            `Stock from this entry has already been used: ${r.item.code} has ${fmtQty(left)} left in ${r.warehouse.code}, the entry added ${fmtQty(Number(r.qtyIn))}`,
            409,
          );
        }
        throw e;
      }
      movements += 1;
    }

    // Journal reversal at the posted rates; legacy rows without postedRate reverse the original journal.
    const original = await tx.journalEntry.findFirst({
      where: { narration: postingNarration(se), status: "POSTED" },
      orderBy: { id: "asc" },
      select: {
        id: true, number: true,
        reversedBy: { select: { number: true } },
        lines: { select: { debit: true, credit: true, account: { select: { code: true } } } },
      },
    });
    let value = 0;
    if (se.lines.every((l) => Number(l.qty) === 0 || l.postedRate !== null)) {
      for (const l of se.lines) {
        const qty = Number(l.qty);
        if (qty === 0) continue;
        value = r2(value + qty * Number(l.postedRate ?? 0));
      }
    } else if (original) {
      value = r2(original.lines
        .filter((jl) => jl.account.code === ACC.Stock)
        .reduce((s, jl) => s + Number(jl.debit) - Number(jl.credit), 0));
    }
    let journal: string | null = null;
    if (original?.reversedBy) {
      journal = original.reversedBy.number; // reversed already (manual journal reversal): never twice
    } else if (Math.abs(value) >= 0.01) {
      const rev = await autoJournalStockValue(day, `Stock entry ${se.number} cancelled (reversal)`, -value, contraAccount(se.type), tx);
      if (rev) {
        journal = rev.number;
        if (original) {
          await tx.journalEntry.update({ where: { id: rev.id }, data: { reversalOfId: original.id, reverseReason: reason.slice(0, 500) } });
        }
      }
    }
    if (se.createdById && se.createdById !== user.id) {
      await notifyUsers([se.createdById], {
        type: "STOCK", title: `Stock entry ${se.number} cancelled`, body: `${user.name}: ${reason} (reversed)`, link: `/stock-entries/${id}`,
      }, tx);
    }
    const mirrorDate = day.toISOString().slice(0, 10);
    await audit(user.email, "CANCEL", "StockEntry", id, tx, {
      userId: user.id,
      details: { number: se.number, from: "POSTED", reason, reversed: true, mirrorDate, movements, value, journal, original: original?.number ?? null },
    });
    return { reversed: true, mirrorDate, movements, journal, value };
  });
  return ok({ id, status: "CANCELLED", ...result });
}

/* ───────── API entry points (ext/stockEntries.ts) ───────── */

export const STOCK_ENTRY_ACTIONS = ["submit", "approve", "reject", "cancel"] as const;
export type StockEntryAction = (typeof STOCK_ENTRY_ACTIONS)[number];

export function isStockEntryAction(v: unknown): v is StockEntryAction {
  return typeof v === "string" && (STOCK_ENTRY_ACTIONS as readonly string[]).includes(v);
}

export async function stockEntryAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  switch (action) {
    case "submit":
      return submitEntry(id, user);
    case "approve":
      return approveEntry(id, user);
    case "reject":
      return rejectEntry(id, body, user);
    case "cancel":
      return cancelEntry(id, body, user);
    default:
      return bad(`Unknown stock entry action: ${action}`, 404);
  }
}

/* ───────── read side: allowed actions, detail, approval queue ───────── */

export type StockEntryActionFlags = {
  /** Company.requireStockEntryApproval applies to this entry (ADJUSTMENT under the flag). */
  needsApproval: boolean;
  post: boolean;
  submit: boolean;
  approve: boolean;
  reject: boolean;
  cancel: boolean;
  /** The user holds the approval right but created this entry (maker-checker). */
  ownEntry: boolean;
  /** The user holds APPROVE_STOCK_ENTRY (DB-fresh). */
  approver: boolean;
};

/** What `user` may do with an entry now (DB-fresh grant and flag; the handlers enforce the same rules). */
export async function stockEntryActions(
  se: { status: StockEntryStatus; type: StockEntryType; createdById: number | null },
  user: SessionUser,
  db: DbClient = prisma,
): Promise<StockEntryActionFlags> {
  const writer = can(user.role, MODULE, "write");
  const reader = can(user.role, MODULE, "read");
  const [controls, approver] = await Promise.all([getControls(db), reader ? hasGrant(user, GRANT, db) : Promise.resolve(false)]);
  const needsApproval = se.type === "ADJUSTMENT" && controls.requireStockEntryApproval;
  const maker = isMaker(se, user);
  const open = se.status === "DRAFT" || se.status === "PENDING_APPROVAL";
  return {
    needsApproval,
    post: writer && se.status === "DRAFT" && !needsApproval,
    submit: writer && se.status === "DRAFT" && needsApproval,
    approve: approver && se.status === "PENDING_APPROVAL" && !maker,
    reject: approver && se.status === "PENDING_APPROVAL" && !maker,
    cancel: writer && ((open && (se.createdById === user.id || approver)) || (se.status === "POSTED" && approver)),
    ownEntry: approver && maker && se.status === "PENDING_APPROVAL",
    approver,
  };
}

export type StockEntryJournalRef = { id: number; number: string; date: Date; status: string; narration: string | null; reversal: boolean };

/** The journals of an entry: its posting journal and any reversal of it (automatic or manual). */
async function entryJournals(se: { number: string; type: StockEntryType }, db: DbClient): Promise<StockEntryJournalRef[]> {
  const reversalNarration = `Stock entry ${se.number} cancelled (reversal)`;
  const pick = { id: true, number: true, date: true, status: true, narration: true, reversalOfId: true } as const;
  const rows = await db.journalEntry.findMany({
    where: { narration: { in: [postingNarration(se), reversalNarration] } },
    orderBy: { id: "asc" },
    select: { ...pick, reversedBy: { select: pick } },
  });
  const out = new Map<number, StockEntryJournalRef>();
  for (const r of rows) {
    for (const j of [r, r.reversedBy]) {
      if (j && !out.has(j.id)) {
        out.set(j.id, { id: j.id, number: j.number, date: j.date, status: j.status, narration: j.narration, reversal: j.reversalOfId !== null || j.narration === reversalNarration });
      }
    }
  }
  return [...out.values()].sort((a, b) => a.id - b.id);
}

export type StockEntryView = {
  id: number;
  number: string;
  date: Date;
  type: StockEntryType;
  status: StockEntryStatus;
  reasonCode: StockAdjustReason | null;
  notes: string | null;
  warehouse: { id: number; code: string; name: string; kind: string };
  createdById: number | null;
  submittedAt: Date | null;
  approvedById: number | null;
  approvedAt: Date | null;
  rejectReason: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  lines: {
    id: number; item: { id: number; code: string; name: string; uom: string | null }; qty: number; rate: number | null;
    postedRate: number | null; value: number;
    /** On hand in the entry's warehouse now; only for entries that may still post (DRAFT, PENDING_APPROVAL), else null. */
    onHand: number | null;
    notes: string | null;
  }[];
  /** The entry wrote stock movements: POSTED, or CANCELLED after it had posted (a withdrawn draft never did). */
  posted: boolean;
  /** "POSTED": every line is valued at its stored postedRate; "ESTIMATE": today's valuation rates (unposted or legacy rows). */
  valueBasis: "POSTED" | "ESTIMATE";
  /** Net stock value: posted at postedRate, else estimated at today's valuation rates. */
  value: number;
  ledger: { id: number; date: Date; refType: string; itemId: number; warehouseId: number; qtyIn: number; qtyOut: number; balance: number }[];
  journals: StockEntryJournalRef[];
  allowedActions: StockEntryActionFlags;
};

/** The detail of an entry as `user` sees it (null when it does not exist). Used by GET /:id and the detail page. */
export async function stockEntryView(id: number, user: SessionUser, db: DbClient = prisma): Promise<StockEntryView | null> {
  const se = await db.stockEntry.findUnique({
    where: { id },
    include: {
      warehouse: { select: { id: true, code: true, name: true, kind: true } },
      lines: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true, uom: { select: { code: true } } } } } },
    },
  });
  if (!se) return null;
  const ledger = await db.stockLedger.findMany({
    where: {
      OR: [
        { refType: se.type, refId: se.id },
        { refType: se.type, refId: null, refNo: se.number },
        { refType: "STOCK_ENTRY_CANCEL", refId: se.id },
      ],
    },
    orderBy: { id: "asc" },
    select: { id: true, date: true, refType: true, itemId: true, warehouseId: true, qtyIn: true, qtyOut: true, balance: true },
  });
  // On hand matters only while the entry can still post; a rejected or cancelled entry never will.
  const open = se.status === "DRAFT" || se.status === "PENDING_APPROVAL";
  const lines: StockEntryView["lines"] = [];
  for (const l of se.lines) {
    const qty = Number(l.qty);
    const postedRate = l.postedRate === null ? null : Number(l.postedRate);
    const rate = postedRate ?? (await lineRate(qty, l.rate, l.itemId, db));
    lines.push({
      id: l.id,
      item: { id: l.item.id, code: l.item.code, name: l.item.name, uom: l.item.uom?.code ?? null },
      qty,
      rate: l.rate === null ? null : Number(l.rate),
      postedRate,
      value: r2(qty * rate),
      onHand: open ? await currentBalance(l.itemId, se.warehouseId, db) : null,
      notes: l.notes,
    });
  }
  const posted = se.status === "POSTED" || (se.status === "CANCELLED" && ledger.some((r) => r.refType === se.type));
  const valueBasis: StockEntryView["valueBasis"] =
    posted && se.lines.every((l) => Number(l.qty) === 0 || l.postedRate !== null) ? "POSTED" : "ESTIMATE";
  return {
    id: se.id,
    number: se.number,
    date: se.date,
    type: se.type,
    status: se.status,
    reasonCode: se.reasonCode,
    notes: se.notes,
    warehouse: { ...se.warehouse, kind: effectiveKind(se.warehouse) },
    createdById: se.createdById,
    submittedAt: se.submittedAt,
    approvedById: se.approvedById,
    approvedAt: se.approvedAt,
    rejectReason: se.rejectReason,
    cancelledAt: se.cancelledAt,
    cancelReason: se.cancelReason,
    lines,
    posted,
    valueBasis,
    value: r2(lines.reduce((s, l) => s + l.value, 0)),
    ledger: ledger.map((r) => ({ ...r, qtyIn: Number(r.qtyIn), qtyOut: Number(r.qtyOut), balance: Number(r.balance) })),
    journals: await entryJournals(se, db),
    allowedActions: await stockEntryActions(se, user, db),
  };
}

/** GET /stock-entries/:id — the entry, its lines (with on-hand and valuation), ledger rows, journals and allowed actions. */
export async function getStockEntry(id: number, user: SessionUser): Promise<Response> {
  const view = await stockEntryView(id, user);
  if (!view) return bad("Stock entry not found", 404);
  return ok(view);
}

export type PendingStockEntry = {
  id: number;
  number: string;
  date: Date;
  warehouse: string;
  reasonCode: StockAdjustReason | null;
  /** Label of the reason code ("Damage", …), "-" when none was recorded. */
  reason: string;
  lines: number;
  createdById: number | null;
  /** Name of the maker (null for legacy rows without a creator). */
  createdBy: string | null;
  submittedAt: Date | null;
  /** Estimated stock value at today's valuation rates (negative = write-off). */
  value: number;
  link: string;
  approveEndpoint: string;
  /** POST { reason } (3–500 characters). */
  rejectEndpoint: string;
};

/**
 * PENDING_APPROVAL entries `user` may approve now: holders of APPROVE_STOCK_ENTRY (DB-fresh) with
 * stock-entries read, excluding their own entries unless they are an Admin. For the approvals inbox.
 */
export async function stockEntriesAwaitingApproval(user: SessionUser, db: DbClient = prisma): Promise<PendingStockEntry[]> {
  if (!can(user.role, MODULE, "read")) return [];
  if (!(await hasGrant(user, GRANT, db))) return [];
  const where: Prisma.StockEntryWhereInput = { status: "PENDING_APPROVAL" };
  if (user.role !== "ADMIN") where.OR = [{ createdById: null }, { createdById: { not: user.id } }];
  const rows = await db.stockEntry.findMany({
    where,
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    include: { warehouse: { select: { name: true } }, lines: { orderBy: { id: "asc" } } },
  });
  const makerIds = [...new Set(rows.map((r) => r.createdById).filter((x): x is number => x !== null))];
  const makers = new Map(
    (makerIds.length ? await db.user.findMany({ where: { id: { in: makerIds } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]),
  );
  const out: PendingStockEntry[] = [];
  for (const r of rows) {
    out.push({
      id: r.id,
      number: r.number,
      date: r.date,
      warehouse: r.warehouse.name,
      reasonCode: r.reasonCode,
      reason: r.reasonCode ? ADJUST_REASON_LABELS[r.reasonCode] : "-",
      lines: r.lines.length,
      createdById: r.createdById,
      createdBy: r.createdById === null ? null : makers.get(r.createdById) ?? null,
      submittedAt: r.submittedAt,
      value: await estimateValue(db, r),
      link: `/stock-entries/${r.id}`,
      approveEndpoint: `/api/stock-entries/${r.id}/approve`,
      rejectEndpoint: `/api/stock-entries/${r.id}/reject`,
    });
  }
  return out;
}
