import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { checkGrant, hasGrant } from "@/lib/grants";
import { getControls } from "@/lib/controls";
import { pendingIndentWhere, requisitionScope } from "@/server/api/requisitions";
import { pendingReceipts } from "@/server/api/purchaseFlow";
import { num, openVendorBills, r2, topBy } from "./common";
import { dayOffset, lastMonths, monthBounds, sumByMonth, windowQueryStart } from "./period";

/**
 * Purchase orders that count as real purchasing (not drafts, rejected or cancelled). A short-closed
 * PO (round 3 · B1) still ordered what was received against it.
 */
export const LIVE_PO_STATUSES = ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED", "RECEIVED", "SHORT_CLOSED"] as const;
export const PO_STATUS_ORDER = [
  { key: "DRAFT", label: "Draft", color: "bg-slate-400" },
  { key: "PENDING_APPROVAL", label: "Pending approval", color: "bg-amber-400" },
  { key: "APPROVED", label: "Approved", color: "bg-sky-500" },
  { key: "PARTIALLY_RECEIVED", label: "Partially received", color: "bg-violet-500" },
  { key: "RECEIVED", label: "Received", color: "bg-emerald-600" },
  { key: "SHORT_CLOSED", label: "Short-closed", color: "bg-teal-500" },
  { key: "REJECTED", label: "Rejected", color: "bg-rose-500" },
  { key: "CANCELLED", label: "Cancelled", color: "bg-slate-300" },
];

/**
 * Round 3 · B1: what this user must act on. Requisitions awaiting review only for APPROVE_INDENT
 * holders (the /requisitions?tab=pending filter), POs awaiting approval within their APPROVE_PO limit
 * (and not their own under maker-checker), the latest MRP plan for mrp readers.
 */
export async function loadPurchaseActions(user: SessionUser, now: Date = new Date()) {
  const [indentApprover, poCheck, controls] = await Promise.all([
    can(user.role, "requisitions", "read") ? hasGrant(user, "APPROVE_INDENT") : Promise.resolve(false),
    checkGrant(user, "APPROVE_PO"),
    getControls(),
  ]);
  const poApprover = poCheck.ok;
  const [reqAwaiting, reqPendingVisible, reqApproved, pendingPos, receipts, mrpRun] = await Promise.all([
    indentApprover ? prisma.purchaseRequisition.count({ where: pendingIndentWhere(user) }) : Promise.resolve(null),
    // Non-approvers: the pending indents they can see (their own / their department's), never the company-wide count.
    !indentApprover && can(user.role, "requisitions", "read")
      ? prisma.purchaseRequisition.count({ where: { AND: [requisitionScope(user), { status: "PENDING_APPROVAL" }] } })
      : Promise.resolve(null),
    can(user.role, "requisitions", "read")
      ? prisma.purchaseRequisition.count({ where: { AND: [requisitionScope(user), { status: "APPROVED" }] } })
      : Promise.resolve(null),
    poApprover
      ? prisma.purchaseOrder.findMany({
        where: { status: "PENDING_APPROVAL" },
        orderBy: [{ date: "asc" }, { id: "asc" }],
        take: 200,
        select: {
          id: true, number: true, date: true, total: true, createdById: true,
          party: { select: { name: true } },
        },
      })
      : Promise.resolve([]),
    pendingReceipts(prisma, {}, dayOffset(0, now).toISOString().slice(0, 10)),
    can(user.role, "mrp", "read")
      ? prisma.mrpRun.findFirst({
        where: { status: { in: ["COMPLETED", "FIRMED"] } },
        orderBy: { runDate: "desc" },
        select: { id: true, number: true, runDate: true, purchaseCount: true, makeCount: true, lateCount: true, purchaseValue: true },
      })
      : Promise.resolve(null),
  ]);
  const limit = poCheck.ok ? poCheck.limit : null;
  const makerIds = [...new Set(pendingPos.map((p) => p.createdById).filter((x): x is number => Boolean(x)))];
  const makers = makerIds.length
    ? new Map((await prisma.user.findMany({ where: { id: { in: makerIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]))
    : new Map<number, string>();
  const mine = pendingPos
    .filter((p) => !(controls.poMakerChecker && p.createdById === user.id && user.role !== "ADMIN"))
    .map((p) => ({
      ...p,
      total: r2(num(p.total)),
      createdByName: p.createdById ? makers.get(p.createdById) ?? null : null,
      overLimit: limit !== null && num(p.total) > limit + 0.005,
    }));
  const approvable = mine.filter((p) => !p.overLimit);
  return {
    indentApprover,
    poApprover,
    poLimit: limit,
    reqAwaiting,
    reqPendingVisible,
    reqApproved,
    posAwaitingMe: approvable.slice(0, 8),
    posAwaitingMeCount: approvable.length,
    posAwaitingMeValue: r2(approvable.reduce((s, p) => s + p.total, 0)),
    posOverMyLimit: mine.length - approvable.length,
    receipts: receipts.totals,
    mrpRun: mrpRun ? { ...mrpRun, purchaseValue: r2(num(mrpRun.purchaseValue)) } : null,
  };
}

export async function loadPurchaseDashboard(now: Date = new Date()) {
  const month = monthBounds(now);
  const today = dayOffset(0, now);
  const months = lastMonths(12, now);
  const since = windowQueryStart(months);

  const [
    poMonth, openPos, grnMonth, bills, poPending, reqByStatus, reqApprovedNotOrdered, grnPending,
    windowPos, windowGrnLines, statusGroups, recentPos, timedPos,
  ] = await Promise.all([
    prisma.purchaseOrder.aggregate({
      where: { status: { in: [...LIVE_PO_STATUSES] }, date: { gte: month.start, lt: month.end } }, _sum: { total: true }, _count: true,
    }),
    prisma.purchaseOrder.findMany({
      where: { status: { in: ["APPROVED", "PARTIALLY_RECEIVED"] } },
      select: {
        id: true, number: true, date: true, expectedDate: true, status: true, total: true,
        party: { select: { name: true } }, lines: { select: { qty: true, qtyReceived: true, rate: true, gstRate: true } },
      },
      orderBy: [{ expectedDate: "asc" }, { id: "asc" }],
    }),
    prisma.gRN.findMany({
      where: { status: { not: "CANCELLED" }, date: { gte: month.start, lt: month.end } },
      select: { id: true, status: true, lines: { select: { qtyAccepted: true, rate: true, gstRate: true } } },
    }),
    openVendorBills(prisma, now),
    prisma.purchaseOrder.count({ where: { status: "PENDING_APPROVAL" } }),
    prisma.purchaseRequisition.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.purchaseRequisition.count({ where: { status: "APPROVED", purchaseOrderId: null } }),
    prisma.gRN.count({ where: { status: "PENDING" } }),
    prisma.purchaseOrder.findMany({
      where: { status: { in: [...LIVE_PO_STATUSES] }, date: { gte: since } },
      select: {
        date: true, total: true, partyId: true, party: { select: { name: true } },
        lines: { select: { itemId: true, amount: true, item: { select: { name: true, code: true, category: { select: { id: true, name: true } } } } } },
      },
    }),
    prisma.grnLine.findMany({
      where: { qtyAccepted: { gt: 0 }, grn: { status: { not: "CANCELLED" }, date: { gte: since } } },
      select: { qtyAccepted: true, rate: true, gstRate: true, grn: { select: { date: true } } },
    }),
    prisma.purchaseOrder.groupBy({ by: ["status"], _count: { _all: true }, _sum: { total: true } }),
    prisma.purchaseOrder.findMany({
      orderBy: [{ date: "desc" }, { id: "desc" }], take: 6,
      select: { id: true, number: true, date: true, status: true, total: true, expectedDate: true, party: { select: { name: true } } },
    }),
    // Delivery performance: POs with a promised date that have been received (at least partly).
    prisma.purchaseOrder.findMany({
      where: { expectedDate: { not: null }, status: { in: ["PARTIALLY_RECEIVED", "RECEIVED"] }, date: { gte: since } },
      select: {
        id: true, expectedDate: true, partyId: true, party: { select: { name: true } },
        grns: { where: { status: { notIn: ["CANCELLED", "REJECTED"] } }, select: { date: true }, orderBy: { date: "asc" }, take: 1 },
      },
    }),
  ]);

  // Open POs: value still to be received (incl. GST at each line's rate) and late deliveries.
  const open = openPos.map((po) => {
    const pending = po.lines.reduce((s, l) => s + Math.max(num(l.qty) - num(l.qtyReceived), 0) * num(l.rate) * (1 + num(l.gstRate) / 100), 0);
    const late = po.expectedDate ? new Date(po.expectedDate).getTime() < today.getTime() : false;
    return { ...po, pending: r2(pending), late };
  });
  const latePos = open.filter((p) => p.late);

  const grnValue = (l: { qtyAccepted: unknown; rate: unknown; gstRate: unknown }) => num(l.qtyAccepted) * num(l.rate) * (1 + num(l.gstRate) / 100);
  const grnMonthValue = r2(grnMonth.reduce((s, g) => s + g.lines.reduce((t, l) => t + grnValue(l), 0), 0));

  const reqCounts = Object.fromEntries(reqByStatus.map((g) => [g.status, g._count._all])) as Record<string, number>;

  // Breakdowns over the last 12 months.
  const vendors = topBy(windowPos, (p) => p.partyId, (p) => p.party.name, (p) => num(p.total), 8);
  const poLines = windowPos.flatMap((p) => p.lines);
  const categories = topBy(poLines, (l) => l.item.category?.id ?? "none", (l) => l.item.category?.name ?? "Uncategorised", (l) => num(l.amount), 8);
  const topItems = topBy(poLines, (l) => l.itemId, (l) => `${l.item.code} · ${l.item.name}`, (l) => num(l.amount), 8);

  const poTrend = sumByMonth(months, windowPos, (p) => p.date, (p) => num(p.total));
  const grnTrend = sumByMonth(months, windowGrnLines, (l) => l.grn.date, grnValue);

  // On-time = first receipt dated on or before the promised date.
  const perVendor = new Map<number, { name: string; total: number; onTime: number }>();
  for (const po of timedPos) {
    const first = po.grns[0]?.date;
    if (!first || !po.expectedDate) continue;
    const cur = perVendor.get(po.partyId) ?? { name: po.party.name, total: 0, onTime: 0 };
    cur.total += 1;
    if (new Date(first).getTime() <= new Date(po.expectedDate).getTime()) cur.onTime += 1;
    perVendor.set(po.partyId, cur);
  }
  const onTime = [...perVendor.entries()]
    .map(([id, v]) => ({ id, name: v.name, total: v.total, onTime: v.onTime, pct: Math.round((v.onTime / v.total) * 100) }))
    .sort((a, b) => b.total - a.total || b.pct - a.pct)
    .slice(0, 8);
  const onTimeAll = [...perVendor.values()].reduce((acc, v) => ({ total: acc.total + v.total, onTime: acc.onTime + v.onTime }), { total: 0, onTime: 0 });

  const statusMap = new Map<string, { count: number; value: number }>(
    statusGroups.map((g) => [g.status, { count: g._count._all, value: num(g._sum.total) }]),
  );

  return {
    kpi: {
      poMonthCount: poMonth._count, poMonthValue: r2(num(poMonth._sum.total)),
      openPoCount: open.length, openPoPending: r2(open.reduce((s, p) => s + p.pending, 0)),
      grnMonthCount: grnMonth.length, grnMonthValue,
      billsDue: r2(bills.reduce((s, b) => s + b.outstanding, 0)), billsCount: bills.filter((b) => b.kind !== "OPENING").length,
      billsOverdueValue: r2(bills.filter((b) => b.overdue).reduce((s, b) => s + b.outstanding, 0)),
      onTimePct: onTimeAll.total ? Math.round((onTimeAll.onTime / onTimeAll.total) * 100) : null,
      onTimeBase: onTimeAll.total,
    },
    attention: {
      poPending,
      poLate: latePos.length,
      reqPending: reqCounts.PENDING_APPROVAL ?? 0,
      reqApprovedNotOrdered,
      grnPending,
      billsDueSoon: bills.filter((b) => b.dueSoon).length,
      billsDueSoonValue: r2(bills.filter((b) => b.dueSoon).reduce((s, b) => s + b.outstanding, 0)),
      billsOverdue: bills.filter((b) => b.overdue).length,
    },
    vendors, categories, topItems, onTime,
    statuses: PO_STATUS_ORDER.map((s) => ({ ...s, count: statusMap.get(s.key)?.count ?? 0, value: r2(statusMap.get(s.key)?.value ?? 0) })),
    trend: months.map((m, i) => ({ label: m.label, values: [poTrend[i], grnTrend[i]] })),
    recentPos,
    latePos: latePos.slice(0, 6),
    dueBills: bills.filter((b) => b.overdue || b.dueSoon).sort((a, b) => +new Date(a.dueDate ?? 0) - +new Date(b.dueDate ?? 0)).slice(0, 6),
  };
}
