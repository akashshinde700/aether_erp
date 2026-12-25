import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { customerMaterialWhereForUser, issueSlipWhereForUser } from "@/lib/scoping";
import { monthEndRates } from "@/lib/stockReports";
import { num, r2, stockAlerts, stockSnapshot, suggestedReorder, topBy } from "./common";
import { dayOffset, istMonthKey, lastMonths, sumByMonth, windowQueryStart } from "./period";

export const ITEM_TYPE_LABEL: Record<string, string> = {
  RAW_MATERIAL: "Raw material", SEMI_FINISHED: "Semi-finished", FINISHED: "Finished goods", CONSUMABLE: "Consumables", SERVICE: "Services",
};

/** Days without an issue / dispatch after which stock on hand counts as non-moving. */
export const NON_MOVING_DAYS = 90;

export async function loadInventoryDashboard(user: SessionUser, now: Date = new Date()) {
  const months = lastMonths(12, now);
  const since = windowQueryStart(months);
  const cutoff = dayOffset(-NON_MOVING_DAYS, now);
  const r = (m: string) => can(user.role, m, "read");
  const [slipScope, cmScope] = await Promise.all([issueSlipWhereForUser(user), customerMaterialWhereForUser(user)]);

  const [snap, lastOut, windowLedger, recent, grnPending, slipsOpen, cmMoves, dcOut, dcOverdue, noHsn] = await Promise.all([
    stockSnapshot(),
    prisma.stockLedger.groupBy({ by: ["itemId"], where: { qtyOut: { gt: 0 } }, _max: { date: true } }),
    prisma.stockLedger.findMany({ where: { date: { gte: since } }, select: { itemId: true, date: true, qtyIn: true, qtyOut: true } }),
    prisma.stockLedger.findMany({
      orderBy: [{ date: "desc" }, { id: "desc" }], take: 8,
      select: {
        id: true, date: true, refType: true, refNo: true, qtyIn: true, qtyOut: true,
        item: { select: { id: true, code: true, name: true } }, warehouse: { select: { code: true } },
      },
    }),
    r("grn") ? prisma.gRN.count({ where: { status: "PENDING" } }) : Promise.resolve(0),
    r("issue-slips") ? prisma.issueSlip.count({ where: { AND: [slipScope, { status: "ISSUED" }] } }) : Promise.resolve(0),
    r("customer-material") ? prisma.customerMaterialMovement.findMany({
      where: { AND: [cmScope, { transactionId: null }] },
      select: { partyId: true, itemDescription: true, uom: true, kind: true, qty: true },
    }) : Promise.resolve([]),
    r("delivery-challans") ? prisma.deliveryChallan.count({ where: { challanType: "RETURNABLE", status: { in: ["ISSUED", "PARTIALLY_RETURNED"] } } }) : Promise.resolve(0),
    r("delivery-challans") ? prisma.deliveryChallan.count({
      where: { challanType: "RETURNABLE", status: { in: ["ISSUED", "PARTIALLY_RETURNED"] }, expectedReturnDate: { lt: dayOffset(0, now) } },
    }) : Promise.resolve(0),
    prisma.item.count({ where: { isActive: true, type: { not: "SERVICE" }, OR: [{ hsnCode: null }, { hsnCode: "" }] } }),
  ]);

  const stocked = snap.items.filter((i) => i.type !== "SERVICE");
  const alerts = stockAlerts(snap.items);
  const low = alerts.low.map((i) => ({ ...i, suggested: suggestedReorder(i) }));
  const outOfStock = alerts.outOfStock;
  const negative = stocked.filter((i) => i.qty < -0.0005);

  const lastOutBy = new Map(lastOut.map((g) => [g.itemId, g._max.date]));
  const nonMoving = stocked
    .filter((i) => i.qty > 0.0005)
    .map((i) => ({ ...i, lastOut: lastOutBy.get(i.id) ?? null }))
    .filter((i) => !i.lastOut || new Date(i.lastOut).getTime() < cutoff.getTime())
    .sort((a, b) => b.value - a.value);

  // Stock in vs out per month (quantities alone mix units), each month valued at the rate in force at
  // its month end: the weighted-average accepted GRN rate up to then (lib/stockReports monthEndRates),
  // not today's rate, so a later price change does not rewrite past months.
  const monthIndex = new Map(months.map((m, i) => [m.key, i]));
  const rateAt = await monthEndRates([...new Set(windowLedger.map((l) => l.itemId))], months.map((m) => m.end));
  const valued = (l: { itemId: number; date: Date }, qty: unknown) =>
    num(qty) * rateAt(l.itemId, monthIndex.get(istMonthKey(l.date)) ?? months.length - 1);
  const inTrend = sumByMonth(months, windowLedger, (l) => l.date, (l) => valued(l, l.qtyIn));
  const outTrend = sumByMonth(months, windowLedger, (l) => l.date, (l) => valued(l, l.qtyOut));

  // Customer material on the legacy ledger (same balance rule as the Customer Material page).
  const cm = new Map<string, number>();
  for (const m of cmMoves) {
    const key = `${m.partyId}::${m.itemDescription.trim().toLowerCase()}::${m.uom.trim().toUpperCase()}`;
    cm.set(key, (cm.get(key) ?? 0) + (m.kind === "IN" ? num(m.qty) : -num(m.qty)));
  }
  const cmLines = [...cm.values()].filter((b) => b > 0.0005).length;

  const typeOrder = Object.keys(ITEM_TYPE_LABEL);
  const byType = topBy(stocked.filter((i) => i.value > 0), (i) => i.type, (i) => ITEM_TYPE_LABEL[i.type] ?? i.type, (i) => i.value, 10)
    .sort((a, b) => typeOrder.indexOf(a.key) - typeOrder.indexOf(b.key));

  return {
    kpi: {
      totalValue: snap.totalValue, stockedItems: stocked.filter((i) => i.qty > 0.0005).length,
      low: low.length, outOfStock: outOfStock.length,
      nonMovingCount: nonMoving.length, nonMovingValue: r2(nonMoving.reduce((s, i) => s + i.value, 0)),
    },
    attention: {
      low: low.length, negative: negative.length, grnPending, slipsOpen, dcOut, dcOverdue, cmLines, noHsn,
    },
    byWarehouse: snap.byWarehouse.filter((w) => w.items > 0 || w.value > 0),
    byCategory: topBy(stocked.filter((i) => i.value > 0), (i) => i.category, (i) => i.category, (i) => i.value, 8),
    byType,
    trend: months.map((m, i) => ({ label: m.label, values: [inTrend[i], outTrend[i]] })),
    low: low.slice(0, 8),
    nonMoving: nonMoving.slice(0, 8),
    recent,
  };
}
