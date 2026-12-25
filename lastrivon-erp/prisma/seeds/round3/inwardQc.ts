import type { SeedCtx } from "../types";

/**
 * Round 3 · B2 inwardQc: GRN inward QC demo rows (fictional data).
 *
 * 1. Backfill: every seeded PENDING GRN line of a qcRequired item without a covering QC gets the
 *    PENDING INCOMING gate QC that grn/accept would raise (the RB-40 receipt already carries the
 *    round-2 template check, so in practice this covers the vendor work-order RB-20 receipt).
 * 2. One new PENDING GRN for a qcRequired raw material with a supplier document number and an
 *    auto-created INCOMING QC already under inspection.
 *
 * Works on ctx.prisma only (no app imports) and is idempotent.
 */
export async function seedR3InwardQc(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  const adminKey = Object.keys(ctx.users).find((email) => email.startsWith("admin@"));
  const adminId = adminKey ? ctx.users[adminKey] : null;
  const admin = adminId ? await prisma.user.findUnique({ where: { id: adminId }, select: { id: true, name: true } }) : null;

  const nextNo = async (prefix: string) => {
    const key = `${prefix}-${YY}`;
    const seq = await prisma.numberSequence.upsert({ where: { key }, update: { current: { increment: 1 } }, create: { key, current: 1 } });
    return `${prefix}-${YY}-${String(seq.current).padStart(5, "0")}`;
  };

  // 1. Backfill gate QCs for pending qcRequired lines.
  const pending = await prisma.gRN.findMany({
    where: { status: "PENDING", lines: { some: { item: { qcRequired: true } } } },
    orderBy: { id: "asc" },
    select: {
      id: true, number: true, date: true,
      vendorWorkOrder: { select: { jobcardId: true } },
      lines: { orderBy: { id: "asc" }, select: { id: true, itemId: true, qty: true, item: { select: { qcRequired: true, categoryId: true } } } },
    },
  });
  for (const grn of pending) {
    const qcs = await prisma.qualityCheck.findMany({
      where: { OR: [{ grnId: grn.id }, { grnLineId: { in: grn.lines.map((l) => l.id) } }, { refType: "GRN", refNo: grn.number }] },
      select: { grnLineId: true, template: { select: { itemId: true, categoryId: true } } },
    });
    for (const line of grn.lines) {
      if (!line.item.qcRequired) continue;
      const covered = qcs.some((qc) => qc.grnLineId
        ? qc.grnLineId === line.id
        : qc.template?.itemId ? qc.template.itemId === line.itemId
          : qc.template?.categoryId ? qc.template.categoryId === line.item.categoryId : true);
      if (covered) continue;
      await prisma.qualityCheck.create({
        data: {
          number: await nextNo("QC"), date: grn.date, refType: "GRN", refNo: grn.number, result: "PENDING",
          stage: "INCOMING", autoCreated: true, grnId: grn.id, grnLineId: line.id, jobcardId: grn.vendorWorkOrder?.jobcardId ?? null,
          inspectedQty: Number(line.qty),
        },
      });
    }
  }

  // 2. A fresh receipt waiting for inward QC (plate PL-12-SS304 from S-0002), QC under inspection.
  const supplierId = ctx.partyIds["S-0002"];
  const itemId = ctx.itemIds["PL-12-SS304"];
  const storeId = ctx.whIds["WH-RM"] ?? null;
  if (!supplierId || !itemId) return;
  const docNo = "JSD/INV/26-1187";
  const exists = await prisma.gRN.findFirst({ where: { partyId: supplierId, supplierDocNo: docNo }, select: { id: true } });
  if (exists) return;
  const date = ctx.daysAgo(1);
  const number = await nextNo("GRN");
  const grn = await prisma.gRN.create({
    data: {
      number, date, partyId: supplierId, status: "PENDING", vehicleNo: "MH12-QX-4471",
      notes: "Plates for the flange order — mill test certificate attached",
      supplierDocNo: docNo, supplierDocDate: ctx.daysAgo(2), activeSupplierDocKey: `${supplierId}|${docNo.toUpperCase()}`,
      lines: { create: [{ itemId, qty: 15, rate: 295, warehouseId: storeId, batchNo: "HT-24117" }] },
    },
    include: { lines: true },
  });
  const line = grn.lines[0];
  await prisma.qualityCheck.create({
    data: {
      number: await nextNo("QC"), date, refType: "GRN", refNo: number, result: "PENDING",
      stage: "INCOMING", autoCreated: true, grnId: grn.id, grnLineId: line.id, inspectedQty: 15,
      inspectionStartedAt: new Date(), inspectorId: admin?.id ?? null, inspector: admin?.name ?? null,
      remarks: "Thickness and surface check in progress",
    },
  });
}
