import type { SeedCtx } from "./types";
import type { SessionUser } from "../../src/lib/auth";
import { todayISO } from "../../src/lib/format";
import { addDaysIso } from "../../src/lib/mrp";
import { cancelRun, convertMakeLines, convertPurchaseLines, createMrpRunTx, mrpRunSchema } from "../../src/server/api/mrp";

/**
 * Demo forecasts and MRP runs with demand and planned purchase / make lines.
 * Fictional data only. A run posts nothing (no stock, GST or journal); the demo conversion
 * creates one DRAFT requisition and one DRAFT jobcard through the normal service code, so
 * numbering continues from the seeded sequences.
 */
export async function seedMrp(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;
  if ((await prisma.mrpRun.count()) > 0) return;

  const adminEmail = Object.keys(ctx.users).find((e) => e.startsWith("admin@"));
  if (!adminEmail) return;
  const adminRow = await prisma.user.findUnique({ where: { id: ctx.users[adminEmail] }, select: { id: true, email: true, name: true, role: true, departmentId: true } });
  if (!adminRow) return;
  const admin: SessionUser = { id: adminRow.id, email: adminRow.email, name: adminRow.name, role: adminRow.role, departmentId: adminRow.departmentId };

  /* forecasts: expected dealer / OEM call-offs over the next weeks (fictional) */
  const today = todayISO();
  const forecasts: [string, number, number, string][] = [
    ["FG-FLANGE-DN50-SS304", 10, 40, "OEM monthly call-off (estimate)"],
    ["FG-FLANGE-DN50-SS304", 24, 60, "OEM monthly call-off (estimate)"],
    ["FG-PIPE-SPOOL-SS304", 18, 6, "Project spools — expected enquiry"],
    ["FG-STUD-BOLT-KIT", 14, 25, "Dealer scheme"],
    ["KIT-FL-DN50-HW", 12, 20, "Spares kits for distributors"],
  ];
  for (const [code, inDays, qty, notes] of forecasts) {
    const itemId = ctx.itemIds[code];
    if (!itemId) continue;
    await prisma.mrpForecast.create({
      data: { itemId, forecastDate: ctx.D(addDaysIso(today, inDays)), qty, notes, createdById: admin.id },
    });
  }

  /* an earlier run, superseded and cancelled */
  const first = await prisma.$transaction(
    (tx) => createMrpRunTx(tx, mrpRunSchema.parse({ horizonDays: 14, includeForecast: false, notes: "Quick check before the weekly plan" }), admin),
    { timeout: 60_000, maxWait: 15_000 },
  );
  await cancelRun(first.id, { reason: "Superseded by the weekly plan" }, admin);

  /* the weekly plan, with one purchase line and one make line converted (FIRMED) */
  // A fictional tender lot on a bought-out item, sized just above what stock and open orders
  // cover, so the demo plan always has a purchase line to convert.
  const tenderItem = await prisma.item.findFirst({
    where: { isActive: true, type: "RAW_MATERIAL", code: { in: ["PP-50-SS304", "RB-20-SS304"] }, bomFinished: { none: { isActive: true } } },
    orderBy: { code: "asc" },
    select: { id: true },
  });
  const manualLines: { itemId: number; qty: number; date: string; notes: string }[] = [];
  if (tenderItem) {
    const [stock, po, req] = await Promise.all([
      prisma.stockLedger.aggregate({ where: { itemId: tenderItem.id }, _sum: { qtyIn: true, qtyOut: true } }),
      prisma.purchaseOrderLine.findMany({
        where: { itemId: tenderItem.id, po: { status: { in: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED"] } } },
        select: { qty: true, qtyReceived: true },
      }),
      prisma.purchaseRequisitionLine.aggregate({ where: { itemId: tenderItem.id, requisition: { status: { in: ["PENDING_APPROVAL", "APPROVED"] } } }, _sum: { qty: true } }),
    ]);
    const covered = Math.max(0, Number(stock._sum.qtyIn ?? 0) - Number(stock._sum.qtyOut ?? 0))
      + po.reduce((s, l) => s + Math.max(0, Number(l.qty) - Number(l.qtyReceived)), 0)
      + Number(req._sum.qty ?? 0);
    manualLines.push({ itemId: tenderItem.id, qty: Math.ceil(covered) + 25, date: addDaysIso(today, 7), notes: "Tender lot — new project enquiry (estimate)" });
  }
  const weekly = await prisma.$transaction(
    (tx) => createMrpRunTx(tx, mrpRunSchema.parse({ horizonDays: 30, includeForecast: true, manualLines, notes: "Weekly material plan" }), admin),
    { timeout: 60_000, maxWait: 15_000 },
  );
  const lines = await prisma.mrpLine.findMany({
    where: { runId: weekly.id, status: "OPEN", plannedQty: { gt: 0 } },
    include: { item: { select: { isActive: true } }, bom: { select: { bomType: true } } },
    orderBy: [{ level: "asc" }, { id: "asc" }],
  });
  const buy = lines.find((l) => l.action === "PURCHASE" && l.item.isActive);
  const make = lines.find((l) => l.action === "MAKE" && l.item.isActive && l.bom?.bomType === "MANUFACTURE");
  if (buy) {
    const res = await convertPurchaseLines(weekly.id, { lineIds: [buy.id] }, admin);
    if (!res.ok) console.warn("[seed:mrp] purchase conversion skipped:", await res.text());
  }
  if (make) {
    const res = await convertMakeLines(weekly.id, { lineIds: [make.id] }, admin);
    if (!res.ok) console.warn("[seed:mrp] make conversion skipped:", await res.text());
  }
}
