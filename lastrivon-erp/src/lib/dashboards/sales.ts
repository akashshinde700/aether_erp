import { prisma } from "@/lib/db";
import { effectiveInvoiceStatus, POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { buildReceivablesAging, RECEIVABLES_AGING_BUCKETS } from "@/lib/receivablesAging";
import { netSales, num, openInvoices, r2, topBy } from "./common";
import { dayOffset, lastMonths, monthBounds, previousMonthBounds, sumByMonth, windowQueryStart } from "./period";

export const QUOTATION_STATUS_ORDER = [
  { key: "DRAFT", label: "Draft", color: "bg-slate-400" },
  { key: "SENT", label: "Sent", color: "bg-sky-500" },
  { key: "APPROVED", label: "Approved by customer", color: "bg-emerald-600" },
  { key: "CONVERTED", label: "Converted to order", color: "bg-violet-500" },
  { key: "REJECTED", label: "Rejected", color: "bg-rose-500" },
];

export const AGING_COLORS: Record<(typeof RECEIVABLES_AGING_BUCKETS)[number], string> = {
  "0-30": "#10b981", "31-60": "#f59e0b", "61-90": "#f97316", "90+": "#f43f5e",
};

export async function loadSalesDashboard(now: Date = new Date()) {
  const month = monthBounds(now);
  const prevMonth = previousMonthBounds(now);
  const today = dayOffset(0, now);
  const week = dayOffset(7, now);
  const months = lastMonths(12, now);
  const since = windowQueryStart(months);

  const [
    salesNow, salesPrev, quotationGroups, quotesExpiring, quotesExpired, openSos, draftSos, open,
    backOrders, draftDispatches, dcOut, dcReturnableOut, windowInvoices, windowReturns, windowReceipts,
    windowLines, recentInvoices,
  ] = await Promise.all([
    netSales(month),
    netSales(prevMonth),
    prisma.quotation.groupBy({ by: ["status"], where: { date: { gte: since } }, _count: { _all: true }, _sum: { total: true } }),
    prisma.quotation.count({ where: { status: { in: ["SENT", "APPROVED"] }, validTill: { gte: today, lte: week } } }),
    prisma.quotation.count({ where: { status: { in: ["SENT", "APPROVED"] }, validTill: { lt: today } } }),
    prisma.salesOrder.findMany({
      where: { status: { in: ["CONFIRMED", "PROCESSING"] } },
      select: {
        id: true, number: true, date: true, status: true, total: true, party: { select: { name: true } },
        lines: { select: { qty: true, qtyDispatched: true, rate: true, gstRate: true } },
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    }),
    prisma.salesOrder.count({ where: { status: "DRAFT" } }),
    openInvoices(prisma, now),
    prisma.backOrder.count({ where: { status: "OPEN" } }),
    prisma.dispatchChallan.count({ where: { status: "DRAFT" } }),
    prisma.deliveryChallan.count({ where: { status: { in: ["ISSUED", "PARTIALLY_RETURNED"] } } }),
    prisma.deliveryChallan.count({ where: { status: { in: ["ISSUED", "PARTIALLY_RETURNED"] }, challanType: "RETURNABLE" } }),
    prisma.salesInvoice.findMany({
      where: { status: { in: POSTED_INVOICE_STATUSES }, date: { gte: since } },
      select: { date: true, total: true, partyId: true, party: { select: { name: true } } },
    }),
    prisma.salesReturn.findMany({ where: { status: "PROCESSED", date: { gte: since } }, select: { date: true, total: true } }),
    // Invoice collections: money received from customers. TDS settlement documents (tax withheld,
    // no money in), advances received and advance refunds received from suppliers are left out.
    prisma.payment.findMany({
      where: { direction: "RECEIPT", date: { gte: since }, mode: { not: "TDS" }, partyAdvance: { is: null }, advanceRefund: { is: null } },
      select: { date: true, amount: true },
    }),
    prisma.salesInvoiceLine.findMany({
      where: { invoice: { status: { in: POSTED_INVOICE_STATUSES }, date: { gte: since } } },
      select: { itemId: true, amount: true, item: { select: { code: true, name: true } } },
    }),
    prisma.salesInvoice.findMany({
      where: { status: { not: "CANCELLED" } },
      orderBy: [{ date: "desc" }, { id: "desc" }], take: 6,
      select: {
        id: true, number: true, date: true, dueDate: true, status: true, total: true,
        amountPaid: true, amountReturned: true, amountCredited: true, party: { select: { name: true } },
      },
    }),
  ]);

  const q = new Map<string, { count: number; value: number }>(
    quotationGroups.map((g) => [g.status, { count: g._count._all, value: num(g._sum.total) }]),
  );
  const decided = ["SENT", "APPROVED", "REJECTED", "CONVERTED"].reduce((s, k) => s + (q.get(k)?.count ?? 0), 0);
  const converted = q.get("CONVERTED")?.count ?? 0;
  const openQuotes = (q.get("SENT")?.count ?? 0) + (q.get("APPROVED")?.count ?? 0);
  const openQuotesValue = r2((q.get("SENT")?.value ?? 0) + (q.get("APPROVED")?.value ?? 0));

  // Backlog = confirmed order quantity not yet dispatched, valued incl. GST at the line rate.
  const backlog = openSos.map((so) => {
    const pending = so.lines.reduce((s, l) => s + Math.max(num(l.qty) - num(l.qtyDispatched), 0) * num(l.rate) * (1 + num(l.gstRate) / 100), 0);
    return { ...so, pending: r2(pending) };
  });
  const toDispatch = backlog.filter((so) => so.pending > 0.005);

  const aging = buildReceivablesAging(open, now);
  const overdue = open.filter((i) => i.overdue);
  const dueSoon = open.filter((i) => !i.overdue && i.dueDate && new Date(i.dueDate).getTime() >= today.getTime() && new Date(i.dueDate).getTime() <= week.getTime());

  const invoiced = sumByMonth(months, windowInvoices, (x) => x.date, (x) => num(x.total));
  const returned = sumByMonth(months, windowReturns, (x) => x.date, (x) => num(x.total));
  const collected = sumByMonth(months, windowReceipts, (x) => x.date, (x) => num(x.amount));

  return {
    kpi: {
      salesMonth: salesNow.value, salesMonthCount: salesNow.count, salesPrev: salesPrev.value,
      openQuotes, openQuotesValue, conversionPct: decided ? Math.round((converted / decided) * 100) : null, decided, converted,
      backlogValue: r2(backlog.reduce((s, so) => s + so.pending, 0)), backlogOrders: toDispatch.length, openSoCount: openSos.length,
      receivables: aging.grand, receivableCount: open.filter((i) => i.kind !== "OPENING").length,
      overdueValue: r2(overdue.reduce((s, i) => s + i.outstanding, 0)),
    },
    attention: {
      overdue: overdue.length, overdueValue: r2(overdue.reduce((s, i) => s + i.outstanding, 0)),
      dueSoon: dueSoon.length, dueSoonValue: r2(dueSoon.reduce((s, i) => s + i.outstanding, 0)),
      quotesExpiring, quotesExpired, draftSos, backOrders, toDispatch: toDispatch.length, draftDispatches,
      dcOut, dcReturnableOut,
    },
    aging: RECEIVABLES_AGING_BUCKETS.map((b) => ({ label: `${b} days`, value: aging.totals[b], color: AGING_COLORS[b] })),
    agingParties: aging.byParty.slice(0, 6),
    quotations: QUOTATION_STATUS_ORDER.map((s) => ({ ...s, count: q.get(s.key)?.count ?? 0, value: r2(q.get(s.key)?.value ?? 0) })),
    trend: months.map((m, i) => ({ label: m.label, values: [r2(invoiced[i] - returned[i]), collected[i]] })),
    topCustomers: topBy(windowInvoices, (x) => x.partyId, (x) => x.party.name, (x) => num(x.total), 8),
    topItems: topBy(windowLines, (l) => l.itemId, (l) => `${l.item.code} · ${l.item.name}`, (l) => num(l.amount), 8),
    toDispatch: toDispatch.slice(0, 6),
    recentInvoices: recentInvoices.map((inv) => ({ ...inv, effective: effectiveInvoiceStatus(inv, now) })),
  };
}
