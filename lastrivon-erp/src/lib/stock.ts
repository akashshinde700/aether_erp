import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { assertBooksOpen } from "./controls";

/**
 * Single door to the StockLedger.
 * - Accepts an optional transaction client `db` so multi-line mutations are atomic.
 * - Rejects negative, NaN, or zero-delta quantities.
 * - Refuses a movement dated (IST day) inside locked books: 409 "Books are locked up to
 *   DD-MM-YYYY" (round 3, Company.booksLockedUntil; a no-op while the books are open).
 * - Recomputes and validates running balances chronologically if a backdated
 *   entry is inserted so balances never drift or drop below zero.
 */
export type Movement = {
  itemId: number;
  warehouseId: number;
  date: Date;
  refType: string;
  refId?: number | null;
  refNo?: string | null;
  qtyIn?: number;
  qtyOut?: number;
  notes?: string | null;
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Round 3 · B10: the books lock of postMovement. Every Prisma client and transaction client has the
 * Company model; a hand-made ledger stub without it (unit tests) has no books lock to check.
 */
async function assertMovementDayOpen(date: Date, db: DbClient): Promise<void> {
  if ((db as { company?: unknown }).company === undefined) return;
  await assertBooksOpen(date, db);
}

export async function currentBalance(
  itemId: number,
  warehouseId: number,
  db: DbClient = prisma,
): Promise<number> {
  const last = await db.stockLedger.findFirst({
    where: { itemId, warehouseId },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { balance: true },
  });
  return last ? Number(last.balance) : 0;
}

async function insufficientError(
  itemId: number,
  available: number,
  requestedOut: number,
  db: DbClient,
): Promise<HttpError> {
  const item = await db.item.findUnique({ where: { id: itemId }, select: { code: true } });
  return new HttpError(
    `Insufficient stock for ${item?.code ?? `item #${itemId}`}: available ${available}, requested out ${requestedOut}`,
    409,
  );
}

export async function postMovement(m: Movement, db: DbClient = prisma) {
  const qtyIn = Number(m.qtyIn ?? 0);
  const qtyOut = Number(m.qtyOut ?? 0);
  if (!Number.isFinite(qtyIn) || !Number.isFinite(qtyOut) || qtyIn < 0 || qtyOut < 0) {
    throw new HttpError("Stock movement quantities must be finite non-negative numbers", 400);
  }
  if (qtyIn === 0 && qtyOut === 0) {
    throw new HttpError("Stock movement must have a non-zero quantity", 400);
  }
  if (qtyIn > 0 && qtyOut > 0) {
    throw new HttpError("A stock movement cannot post qtyIn and qtyOut together; use separate rows", 400);
  }
  // Round 3 · B10: no stock row may land on a day inside locked books.
  await assertMovementDayOpen(m.date, db);
  const delta = r3(qtyIn - qtyOut);

  const latest = await db.stockLedger.findFirst({
    where: { itemId: m.itemId, warehouseId: m.warehouseId },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { id: true, date: true, balance: true },
  });

  // Fast append-only path (new entry is chronologically at or after latest)
  if (!latest || m.date.getTime() >= new Date(latest.date).getTime()) {
    const prev = latest ? Number(latest.balance) : 0;
    const balance = r3(prev + delta);
    if (balance < -0.0005) {
      throw await insufficientError(m.itemId, prev, qtyOut, db);
    }
    return db.stockLedger.create({
      data: {
        itemId: m.itemId,
        warehouseId: m.warehouseId,
        date: m.date,
        refType: m.refType,
        refId: m.refId ?? null,
        refNo: m.refNo ?? null,
        qtyIn: r3(qtyIn),
        qtyOut: r3(qtyOut),
        balance: Math.max(0, balance),
        notes: m.notes ?? null,
      },
    });
  }

  // Backdated entry: verify balance at insertion point and at every subsequent row
  const prior = await db.stockLedger.findFirst({
    where: { itemId: m.itemId, warehouseId: m.warehouseId, date: { lte: m.date } },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { balance: true },
  });
  const priorBal = prior ? Number(prior.balance) : 0;
  const insertedBal = r3(priorBal + delta);
  if (insertedBal < -0.0005) {
    throw await insufficientError(m.itemId, priorBal, qtyOut, db);
  }

  const laterRows = await db.stockLedger.findMany({
    where: { itemId: m.itemId, warehouseId: m.warehouseId, date: { gt: m.date } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
    select: { id: true, qtyIn: true, qtyOut: true },
  });

  let running = Math.max(0, insertedBal);
  const updates: { id: number; balance: number }[] = [];
  for (const row of laterRows) {
    const beforeRow = running;
    running = r3(running + Number(row.qtyIn) - Number(row.qtyOut));
    if (running < -0.0005) {
      // Report the actual ledger row that went negative: its prior balance is
      // the stock available to cover that row's outgoing quantity.
      throw await insufficientError(m.itemId, r3(beforeRow), r3(Number(row.qtyOut)), db);
    }
    updates.push({ id: row.id, balance: Math.max(0, running) });
  }

  const created = await db.stockLedger.create({
    data: {
      itemId: m.itemId,
      warehouseId: m.warehouseId,
      date: m.date,
      refType: m.refType,
      refId: m.refId ?? null,
      refNo: m.refNo ?? null,
      qtyIn: r3(qtyIn),
      qtyOut: r3(qtyOut),
      balance: Math.max(0, insertedBal),
      notes: m.notes ?? null,
    },
  });

  for (const u of updates) {
    await db.stockLedger.update({ where: { id: u.id }, data: { balance: u.balance } });
  }
  return created;
}

export async function postMany(movements: Movement[], db: DbClient = prisma): Promise<void> {
  for (const m of movements) {
    await postMovement(m, db);
  }
}

/** Current stock per item across all warehouses (aggregated in SQL). */
export async function stockByItem(db: DbClient = prisma): Promise<Record<number, number>> {
  const rows = await db.stockLedger.groupBy({
    by: ["itemId"],
    _sum: { qtyIn: true, qtyOut: true },
  });
  const map: Record<number, number> = {};
  for (const r of rows) {
    map[r.itemId] = r3(Number(r._sum.qtyIn ?? 0) - Number(r._sum.qtyOut ?? 0));
  }
  return map;
}

/** Current stock for a single item summed across all warehouses. */
export async function itemStock(itemId: number, db: DbClient = prisma): Promise<number> {
  const agg = await db.stockLedger.aggregate({
    where: { itemId },
    _sum: { qtyIn: true, qtyOut: true },
  });
  return r3(Number(agg._sum.qtyIn ?? 0) - Number(agg._sum.qtyOut ?? 0));
}
