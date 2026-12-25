import type { SeedCtx } from "../types";

/**
 * Round 3 · B9a dispatchFulfilment demo rows: one DRAFT dispatch challan inspected before dispatch
 * with a partial rejection (6 ordered on the challan → 5 accepted and cleared to ship, 1 rejected
 * with a reason), and its decided PRE_DISPATCH quality check. Not linked to a sales order, so it
 * never holds quantity on a seeded order. Fictional data only. Idempotent: keyed on the challan note.
 */
const MARKER = "Demo: inspected before dispatch (round 3)";

export async function seedR3Dispatch(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  if (await prisma.dispatchChallan.findFirst({ where: { notes: MARKER }, select: { id: true } })) return;
  const customer = await prisma.party.findFirst({ where: { type: { in: ["CUSTOMER", "BOTH"] } }, orderBy: { id: "asc" }, select: { id: true } });
  const warehouseId = ctx.whIds["WH-FG"] ?? ctx.whIds["WH-MAIN"];
  if (!customer || !warehouseId) return;
  // A finished item the store can actually ship 5 of (on hand less other documents' open holds),
  // so the draft dispatches cleanly (B9b bills it); else the first finished item.
  const finished = await prisma.item.findMany({ where: { type: "FINISHED", isActive: true }, orderBy: { id: "asc" }, select: { id: true, code: true } });
  let item: { id: number; code: string } | null = null;
  for (const it of finished) {
    const last = await prisma.stockLedger.findFirst({ where: { itemId: it.id, warehouseId }, orderBy: [{ date: "desc" }, { id: "desc" }], select: { balance: true } });
    const holds = await prisma.stockReservation.findMany({
      where: { itemId: it.id, status: "ACTIVE", OR: [{ warehouseId }, { warehouseId: null }] },
      select: { qty: true, consumedQty: true },
    });
    const free = Number(last?.balance ?? 0) - holds.reduce((s, r) => s + Number(r.qty) - Number(r.consumedQty), 0);
    if (free >= 5) {
      item = it;
      break;
    }
  }
  item ??= finished[0] ?? null;
  if (!item) return;
  const itemCode = item.code;
  const itemId = item.id;
  const manager = await prisma.user.findFirst({ where: { role: "MANAGER" }, orderBy: { id: "asc" }, select: { id: true } });
  const inspector = manager?.id ?? Object.values(ctx.users)[0] ?? null;

  const next = async (db: Pick<typeof prisma, "numberSequence">, prefix: string) => {
    const key = `${prefix}-${YY}`;
    const seq = await db.numberSequence.upsert({ where: { key }, update: { current: { increment: 1 } }, create: { key, current: 1 } });
    return `${prefix}-${YY}-${String(seq.current).padStart(5, "0")}`;
  };
  const day = ctx.daysAgo(1);
  const inspectedAt = new Date(day.getTime() + 11 * 3600 * 1000);

  await prisma.$transaction(async (tx) => {
    const number = await next(tx, "DC");
    const dc = await tx.dispatchChallan.create({
      data: {
        number, date: day, partyId: customer.id, warehouseId, status: "DRAFT",
        vehicleNo: "MH 04 KT 2718", driverName: "Sakharam Bhosale", ewayBillNo: null,
        notes: MARKER, inspectedById: inspector, inspectedAt,
        lines: {
          create: [{
            itemId, qty: 5, acceptedQty: 5, rejectedQty: 1,
            rejectionNotes: "One unit with a dented machined face — kept back for rework",
          }],
        },
      },
    });
    const qcNo = await next(tx, "QC");
    await tx.qualityCheck.create({
      data: {
        number: qcNo, date: day, refType: "DISPATCH", refNo: number, stage: "PRE_DISPATCH", autoCreated: true,
        result: "FAIL", dispatchId: dc.id, inspectedQty: 6, acceptedQty: 5, rejectedQty: 1,
        remarks: `Pre-dispatch inspection of ${itemCode}: 1 of 6 rejected (dented machined face)`,
        inspector: "Demo inspector", inspectorId: inspector, decidedById: inspector, decidedAt: inspectedAt,
        inspectionStartedAt: inspectedAt, dispositionPostedAt: inspectedAt,
      },
    });
  });
}
