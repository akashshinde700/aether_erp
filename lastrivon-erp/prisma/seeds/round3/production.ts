import type { SeedCtx } from "../types";

/**
 * Round 3 · B8b fgReceiptQc: finished-goods receipt into QC hold (fictional demo data).
 *
 * A new finished item FG-QC-DEMO (final QC required, not lot / serial tracked) with its BOM, and one
 * COMPLETED production batch of it whose good output waits in QC hold:
 * - the batch consumed its bar stock from WH-RM (PRODUCTION_CONSUME) and posted its 10 good pieces
 *   into WH-QC (PRODUCTION_IN), qtyQcPending 10, qtyAccepted 0 — what production/complete does
 *   under Company.enforceQcGate;
 * - a PENDING FINAL gate QC (autoCreated, productionBatchId, inspectedQty 10) is waiting for QC
 *   sign-off; deciding it releases / reworks / scraps the held pieces (src/lib/qcGate/production.ts).
 *
 * WH-QC is looked up by code (seedR3Controls creates it) and created as a QC hold store when an older
 * database has none. Ledger rows are appended after the latest row of each item / store so running
 * balances stay right. Works on ctx.prisma only (no app imports) and is idempotent.
 */
const ITEM_CODE = "FG-QC-DEMO";
const BOM_CODE = "BOM-FG-QC-DEMO";
const MATERIAL_CODES = ["RB-50-EN8", "RB-40-SS316", "RB-25-EN8"];
const PIECES = 10;
const BAR_PER_PIECE = 1.2;

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** IST business day `n` days back, as UTC midnight (the app's date-only convention). */
function istDay(n: number): Date {
  const ist = new Date(Date.now() + 330 * 60_000 - n * 86_400_000);
  return new Date(`${ist.toISOString().slice(0, 10)}T00:00:00.000Z`);
}

export async function seedR3Production(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  if (await prisma.item.findUnique({ where: { code: ITEM_CODE }, select: { id: true } })) return;

  const nextNo = async (prefix: string) => {
    const key = `${prefix}-${YY}`;
    const seq = await prisma.numberSequence.upsert({ where: { key }, update: { current: { increment: 1 } }, create: { key, current: 1 } });
    return `${prefix}-${YY}-${String(seq.current).padStart(5, "0")}`;
  };

  const rm = await prisma.warehouse.findUnique({ where: { code: "WH-RM" }, select: { id: true } });
  const fg = await prisma.warehouse.findUnique({ where: { code: "WH-FG" }, select: { id: true } });
  if (!rm || !fg) return;
  const hold = (await prisma.warehouse.findUnique({ where: { code: "WH-QC" }, select: { id: true } }))
    ?? (await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC Hold", kind: "QC_HOLD" }, select: { id: true } }));

  // Bar stock with enough on hand in WH-RM (first candidate that has it).
  const needed = r3(PIECES * BAR_PER_PIECE);
  let material: { id: number; code: string; balance: number; lastDate: Date | null } | null = null;
  for (const code of MATERIAL_CODES) {
    const it = await prisma.item.findUnique({ where: { code }, select: { id: true, code: true } });
    if (!it) continue;
    const last = await prisma.stockLedger.findFirst({
      where: { itemId: it.id, warehouseId: rm.id },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      select: { balance: true, date: true },
    });
    const balance = Number(last?.balance ?? 0);
    if (balance >= needed) {
      material = { id: it.id, code: it.code, balance, lastDate: last?.date ?? null };
      break;
    }
  }
  if (!material) return;

  const template = await prisma.item.findFirst({
    where: { type: "FINISHED", lotTracked: false, serialTracked: false },
    orderBy: { id: "asc" },
    select: { uomId: true, categoryId: true, hsnCode: true, gstRate: true },
  });
  const item = await prisma.item.create({
    data: {
      code: ITEM_CODE,
      name: "Hydraulic manifold block MB-40 (final QC demo)",
      description: "Machined EN8 manifold block; every batch passes a final inspection before it reaches the finished store",
      type: "FINISHED",
      uomId: template?.uomId ?? null,
      categoryId: template?.categoryId ?? null,
      hsnCode: template?.hsnCode ?? "8481",
      gstRate: template?.gstRate ?? 18,
      saleRate: 2450,
      standardCost: 1480,
      qcRequired: true,
      lotTracked: false,
      serialTracked: false,
      remarks: "Demo item for the finished-goods QC gate (round 3)",
    },
    select: { id: true },
  });
  const bom = await prisma.bom.create({
    data: {
      code: BOM_CODE,
      name: "Manifold block MB-40",
      finishedItemId: item.id,
      notes: "Cut, mill, drill and deburr from bar",
      items: { create: [{ itemId: material.id, qty: BAR_PER_PIECE, sequence: 1, remarks: "Bar per block, including facing allowance" }] },
    },
    include: { items: { select: { id: true } } },
  });

  // Append after the latest row of each item / store touched, so running balances stay right. Rows of
  // one date run in id order (postMovement, currentBalance), so the latest row's own date is enough;
  // a shifted timestamp would break the date-only convention (UTC midnight of the IST day) that
  // "as of" stock reports filter on.
  let day = istDay(1);
  const lastHold = await prisma.stockLedger.findFirst({
    where: { itemId: item.id, warehouseId: hold.id },
    orderBy: [{ date: "desc" }, { id: "desc" }],
    select: { date: true },
  });
  for (const d of [material.lastDate, lastHold?.date ?? null]) {
    if (d && d.getTime() > day.getTime()) day = d;
  }

  const number = await nextNo("PB");
  const batch = await prisma.productionBatch.create({
    data: {
      number,
      date: istDay(2),
      itemId: item.id,
      bomId: bom.id,
      status: "COMPLETED",
      qtyPlanned: PIECES,
      qtyProduced: PIECES,
      qtyRejected: 0,
      completedAt: day,
      machineName: "VMC-02",
      finishedWarehouseId: fg.id,
      qtyQcPending: PIECES,
      qtyAccepted: 0,
      notes: "Good output held in QC hold until the final inspection is decided",
      materials: {
        create: [{
          itemId: material.id,
          qtyPlanned: needed,
          qtyConsumed: needed,
          warehouseId: rm.id,
          bomItemId: bom.items[0]?.id ?? null,
          bomPath: `${ITEM_CODE} → ${material.code}`,
        }],
      },
    },
    select: { id: true },
  });

  await prisma.stockLedger.create({
    data: {
      itemId: material.id, warehouseId: rm.id, date: day, refType: "PRODUCTION_CONSUME", refId: batch.id, refNo: number,
      qtyIn: 0, qtyOut: needed, balance: r3(material.balance - needed), notes: `${ITEM_CODE} → ${material.code}`,
    },
  });
  await prisma.stockLedger.create({
    data: {
      itemId: item.id, warehouseId: hold.id, date: day, refType: "PRODUCTION_IN", refId: batch.id, refNo: number,
      qtyIn: PIECES, qtyOut: 0, balance: PIECES, notes: "Held in WH-QC for final inspection",
    },
  });

  await prisma.qualityCheck.create({
    data: {
      number: await nextNo("QC"),
      date: day,
      refType: "PRODUCTION",
      refNo: number,
      result: "PENDING",
      stage: "FINAL",
      autoCreated: true,
      productionBatchId: batch.id,
      inspectedQty: PIECES,
      remarks: "Final inspection: bore positions, surface finish and a 210 bar pressure test",
    },
  });
}
