import { prisma } from "./db";

/**
 * Every stock mutation in the app goes through postMovement() — the single
 * door to the StockLedger (UTech ERP discipline). Balances are computed per
 * (item, warehouse) at posting time, and a movement can never take stock
 * negative.
 */
export type Movement = {
  itemId: number;
  warehouseId: number;
  date: Date;
  refType: string; // OPENING | GRN | GRN_RETURN | DISPATCH | SALES_RETURN | PRODUCTION_IN | PRODUCTION_CONSUME | JOBWORK_OUT | JOBWORK_IN | ADJUSTMENT
  refId?: number | null;
  refNo?: string | null;
  qtyIn?: number;
  qtyOut?: number;
  notes?: string | null;
};

export async function currentBalance(itemId: number, warehouseId: number): Promise<number> {
  const last = await prisma.stockLedger.findFirst({
    where: { itemId, warehouseId },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { balance: true },
  });
  return last ? Number(last.balance) : 0;
}

export async function postMovement(m: Movement) {
  const qtyIn = Number(m.qtyIn ?? 0);
  const qtyOut = Number(m.qtyOut ?? 0);
  const prev = await currentBalance(m.itemId, m.warehouseId);
  const balance = Math.round((prev + qtyIn - qtyOut) * 1000) / 1000;
  if (balance < 0) {
    const item = await prisma.item.findUnique({ where: { id: m.itemId }, select: { code: true } });
    throw new Error(
      `Insufficient stock for ${item?.code ?? "item"}: available ${prev}, requested out ${qtyOut}`
    );
  }
  return prisma.stockLedger.create({
    data: {
      itemId: m.itemId,
      warehouseId: m.warehouseId,
      date: m.date,
      refType: m.refType,
      refId: m.refId ?? null,
      refNo: m.refNo ?? null,
      qtyIn,
      qtyOut,
      balance,
      notes: m.notes ?? null,
    },
  });
}

export async function postMany(movements: Movement[]) {
  for (const m of movements) await postMovement(m);
}

/** Current stock per item across all warehouses. */
export async function stockByItem(): Promise<Record<number, number>> {
  const rows = await prisma.stockLedger.findMany({
    orderBy: [{ itemId: "asc" }, { date: "asc" }, { id: "asc" }],
    select: { itemId: true, qtyIn: true, qtyOut: true },
  });
  const map: Record<number, number> = {};
  for (const r of rows) map[r.itemId] = (map[r.itemId] ?? 0) + Number(r.qtyIn) - Number(r.qtyOut);
  return map;
}
