import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { hasGrant } from "@/lib/grants";
import { pendingIndentWhere } from "@/server/api/requisitions";
import { approvalQueue } from "@/server/api/approvalQueue";
import { jobcardWhereForUser } from "@/lib/scoping";
import { stockByItem } from "@/lib/stock";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { cashAndBank, ledgerBalances, netSales, num, openInvoices, openVendorBills, r2, stockAlerts, stockLevel, sumBalances } from "./common";
import { dayOffset, lastMonths, monthBounds, previousMonthBounds, sumByMonth, windowQueryStart } from "./period";

const OPEN_JOBCARD = ["DRAFT", "IN_PROGRESS", "ON_HOLD"] as const;
/** Real purchasing (round 3 · B1: a short-closed PO still ordered what it received). */
const LIVE_PO = ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED", "RECEIVED", "SHORT_CLOSED"] as const;

const none = <T>(v: T) => Promise.resolve(v);

/** Office (Admin / Manager / Staff) ERP overview. Every block is gated by the caller's read access. */
export async function loadOfficeHome(user: SessionUser, now: Date = new Date()) {
  const role = user.role;
  const r = (module: string) => can(role, module, "read");
  const see = {
    invoices: r("invoices"), bills: r("vendor-bills"), accounts: r("accounts") || r("reports"),
    po: r("purchase-orders"), so: r("sales-orders"), jobcards: r("jobcards"), items: r("items"),
    grn: r("grn"), hsn: r("hsn-approvals"), backOrders: r("back-orders"), dc: r("delivery-challans"),
    // Requisitions awaiting review: only for indent approvers (APPROVE_INDENT, DB-fresh).
    req: r("requisitions") && (await hasGrant(user, "APPROVE_INDENT")), approvals: r("approvals"), quality: r("quality"),
  };
  const reqAwaiting = pendingIndentWhere(user);
  const month = monthBounds(now);
  const prevMonth = previousMonthBounds(now);
  const today = dayOffset(0, now);
  const months = lastMonths(12, now);
  const since = windowQueryStart(months);
  const jcScope: Prisma.JobcardWhereInput = await jobcardWhereForUser(user);

  const [
    company, invoices, bills, ledger, salesNow, salesPrev, poMonth, openSo, openPo,
    jcInProgress, jcOnHold, jcOverdue, items, stock,
    poPending, reqPending, grnPending, hsnByStatus, backOrders, dcOverdue,
    trendInvoices, trendReturns, trendReceipts, recentSo, inbox, approvalReqs, audit,
  ] = await Promise.all([
    prisma.company.findFirst({ select: { name: true } }),
    see.invoices ? openInvoices(prisma, now) : none([]),
    see.bills ? openVendorBills(prisma, now) : none([]),
    see.accounts ? ledgerBalances() : none(new Map()),
    see.invoices ? netSales(month) : none({ value: 0, count: 0 }),
    see.invoices ? netSales(prevMonth) : none({ value: 0, count: 0 }),
    see.po ? prisma.purchaseOrder.aggregate({
      where: { status: { in: [...LIVE_PO] }, date: { gte: month.start, lt: month.end } }, _sum: { total: true }, _count: true,
    }) : none(null),
    see.so ? prisma.salesOrder.aggregate({ where: { status: { in: ["CONFIRMED", "PROCESSING"] } }, _sum: { total: true }, _count: true }) : none(null),
    see.po ? prisma.purchaseOrder.aggregate({ where: { status: { in: ["APPROVED", "PARTIALLY_RECEIVED"] } }, _sum: { total: true }, _count: true }) : none(null),
    see.jobcards ? prisma.jobcard.count({ where: { AND: [jcScope, { status: "IN_PROGRESS" }] } }) : none(0),
    see.jobcards ? prisma.jobcard.count({ where: { AND: [jcScope, { status: "ON_HOLD" }] } }) : none(0),
    see.jobcards ? prisma.jobcard.count({ where: { AND: [jcScope, { status: { in: [...OPEN_JOBCARD] }, endDate: { lt: today } }] } }) : none(0),
    see.items ? prisma.item.findMany({ where: { isActive: true, minStock: { gt: 0 } }, select: { id: true, code: true, type: true, isActive: true, minStock: true } }) : none([]),
    see.items ? stockByItem() : none({} as Record<number, number>),
    see.po ? prisma.purchaseOrder.count({ where: { status: "PENDING_APPROVAL" } }) : none(0),
    see.req ? prisma.purchaseRequisition.count({ where: reqAwaiting }) : none(0),
    see.grn ? prisma.gRN.count({ where: { status: "PENDING" } }) : none(0),
    see.hsn ? prisma.hsnTask.groupBy({ by: ["status"], where: { status: { in: ["PENDING", "SUBMITTED"] } }, _count: { _all: true } }) : none([]),
    see.backOrders ? prisma.backOrder.count({ where: { status: "OPEN" } }) : none(0),
    see.dc ? prisma.deliveryChallan.count({
      where: { challanType: "RETURNABLE", status: { in: ["ISSUED", "PARTIALLY_RETURNED"] }, expectedReturnDate: { lt: today } },
    }) : none(0),
    see.invoices ? prisma.salesInvoice.findMany({
      where: { status: { in: POSTED_INVOICE_STATUSES }, date: { gte: since } }, select: { date: true, total: true },
    }) : none([]),
    see.invoices ? prisma.salesReturn.findMany({
      where: { status: "PROCESSED", date: { gte: since } }, select: { date: true, total: true },
    }) : none([]),
    see.invoices && r("payments") ? prisma.payment.findMany({
      // Money actually collected: no TDS settlements, no on-account advance receipts or refunds.
      where: { direction: "RECEIPT", date: { gte: since }, mode: { not: "TDS" }, partyAdvance: { is: null }, advanceRefund: { is: null } },
      select: { date: true, amount: true },
    }) : none([]),
    see.so ? prisma.salesOrder.findMany({
      orderBy: [{ date: "desc" }, { id: "desc" }], take: 6,
      select: { id: true, number: true, date: true, status: true, total: true, party: { select: { name: true } } },
    }) : none([]),
    // Approvals panel: the POs and quality checks this user can decide now, by the approvals inbox rules
    // (grant and limit, maker-checker, row scope), not every pending one: Staff with no grant read the
    // approvals module too since round 3.
    see.approvals ? approvalQueue(user, prisma, { kinds: ["PURCHASE_ORDER", "QUALITY_CHECK"], take: 5, now }) : none(null),
    see.approvals && see.req ? prisma.purchaseRequisition.findMany({
      where: reqAwaiting, orderBy: [{ date: "desc" }, { id: "desc" }], take: 5,
      select: {
        id: true, number: true, date: true, priority: true, purpose: true,
        department: { select: { name: true } }, requestedBy: { select: { name: true } }, _count: { select: { lines: true } },
      },
    }) : none([]),
    prisma.auditLog.findMany({
      where: role === "ADMIN" || role === "MANAGER" ? undefined : { userEmail: user.email },
      orderBy: { createdAt: "desc" }, take: 8,
    }),
  ]);

  const { cash, bank } = cashAndBank(ledger);
  // The Inventory dashboard's rule (stockAlerts): services carry no stock, so a minimum on one is no alert.
  const lowStock = stockAlerts(items.map((i) => stockLevel(i, stock))).low.length;
  const hsn = Object.fromEntries(hsnByStatus.map((g) => [g.status, g._count._all])) as Record<string, number>;
  const overdueInv = invoices.filter((i) => i.overdue);

  const sales = sumByMonth(months, trendInvoices, (x) => x.date, (x) => num(x.total));
  const returns = sumByMonth(months, trendReturns, (x) => x.date, (x) => num(x.total));
  const receipts = sumByMonth(months, trendReceipts, (x) => x.date, (x) => num(x.amount));
  const poSection = inbox?.sections.find((s) => s.kind === "PURCHASE_ORDER");
  const qcSection = inbox?.sections.find((s) => s.kind === "QUALITY_CHECK");

  return {
    companyName: company?.name ?? "Lastrivon ERP",
    see,
    money: {
      toReceive: r2(invoices.reduce((s, i) => s + i.outstanding, 0)),
      // Documents only: party opening balances (kind OPENING) count in the totals, not as invoices / bills.
      receiveCount: invoices.filter((i) => i.kind !== "OPENING").length,
      overdueValue: r2(overdueInv.reduce((s, i) => s + i.outstanding, 0)),
      toPay: r2(bills.reduce((s, b) => s + b.outstanding, 0)),
      payCount: bills.filter((b) => b.kind !== "OPENING").length,
      billsOverdue: bills.filter((b) => b.overdue).length,
      cash: sumBalances(cash), cashAccounts: cash,
      bank: sumBalances(bank), bankAccounts: bank,
    },
    kpi: {
      salesMonth: salesNow.value, salesMonthCount: salesNow.count, salesPrev: salesPrev.value,
      poMonth: r2(num(poMonth?._sum.total)), poMonthCount: poMonth?._count ?? 0,
      openSo: openSo?._count ?? 0, openSoValue: r2(num(openSo?._sum.total)),
      openPo: openPo?._count ?? 0, openPoValue: r2(num(openPo?._sum.total)),
      jcInProgress, jcOnHold, lowStock,
    },
    attention: {
      overdueInvoices: overdueInv.length, overdueValue: r2(overdueInv.reduce((s, i) => s + i.outstanding, 0)),
      poPending, reqPending, grnPending,
      hsnPending: hsn.PENDING ?? 0, hsnSubmitted: hsn.SUBMITTED ?? 0,
      jcOverdue, backOrders, dcOverdue,
      billsOverdue: bills.filter((b) => b.overdue).length,
      billsOverdueValue: r2(bills.filter((b) => b.overdue).reduce((s, b) => s + b.outstanding, 0)),
    },
    trend: months.map((m, i) => ({ label: m.label, values: [r2(sales[i] - returns[i]), receipts[i]] })),
    recentSo,
    approvals: {
      pos: poSection?.items ?? [], reqs: approvalReqs, qcPending: qcSection?.count ?? 0,
      /** The user holds the PO approval right (the inbox has a purchase-order tab for them). */
      canApprovePos: Boolean(poSection),
      /** POs this user can decide now (the inbox purchase-order tab's count); 0 without the right. */
      poCount: poSection?.count ?? 0,
    },
    audit,
  };
}

/** Shop-floor (Project Engineer / Department Head / Operator) workspace: own-scoped only. */
export async function loadFloorHome(user: SessionUser, now: Date = new Date()) {
  const today = dayOffset(0, now);
  const soon = dayOffset(7, now);
  const jcScope = await jobcardWhereForUser(user);
  const openAssign = { assignedToId: user.id, status: { notIn: ["COMPLETED", "CANCELLED"] as ("COMPLETED" | "CANCELLED")[] } };
  const [company, openCards, inProgress, overdue, drawings, myAssignments, assignmentsDue, myTasks, toReview, jobcards, audit] = await Promise.all([
    prisma.company.findFirst({ select: { name: true } }),
    prisma.jobcard.count({ where: { AND: [jcScope, { status: { in: [...OPEN_JOBCARD] } }] } }),
    prisma.jobcard.count({ where: { AND: [jcScope, { status: "IN_PROGRESS" }] } }),
    prisma.jobcard.count({ where: { AND: [jcScope, { status: { in: [...OPEN_JOBCARD] }, endDate: { lt: today } }] } }),
    prisma.assignment.count({ where: openAssign }),
    prisma.assignment.findMany({
      where: openAssign,
      orderBy: [{ dueDate: "asc" }, { id: "desc" }], take: 6,
      select: {
        id: true, status: true, priority: true, dueDate: true, pageNumbers: true,
        attachment: { select: { refId: true, filename: true } },
        assignedBy: { select: { name: true } },
      },
    }),
    prisma.assignment.count({ where: { ...openAssign, dueDate: { lt: soon } } }),
    prisma.jobcardOperationAssignee.count({ where: { userId: user.id, status: { in: ["NOT_STARTED", "IN_PROGRESS", "REOPENED"] } } }),
    // Work submitted back to me (delegations I made, operation tasks in my department) waiting for review.
    prisma.assignment.count({ where: { assignedById: user.id, status: "SUBMITTED" } }),
    prisma.jobcard.findMany({
      where: { AND: [jcScope, { status: { in: ["IN_PROGRESS", "ON_HOLD"] } }] },
      orderBy: [{ endDate: "asc" }, { id: "desc" }], take: 6,
      select: { id: true, number: true, itemDescription: true, qtyOrdered: true, status: true, workStatus: true, endDate: true, priority: true },
    }),
    prisma.auditLog.findMany({ where: { userEmail: user.email }, orderBy: { createdAt: "desc" }, take: 6 }),
  ]);
  const jobcardIds = [...new Set(myAssignments.map((a) => a.attachment.refId))];
  const cardNumbers = jobcardIds.length
    ? Object.fromEntries((await prisma.jobcard.findMany({ where: { id: { in: jobcardIds } }, select: { id: true, number: true } })).map((j) => [j.id, j.number]))
    : {};
  return {
    companyName: company?.name ?? "Lastrivon ERP",
    kpi: { openCards, inProgress, overdue, drawings, assignmentsDue, myTasks, toReview },
    myAssignments: myAssignments.map((a) => ({ ...a, jobcardNumber: cardNumbers[a.attachment.refId] ?? null })),
    jobcards,
    audit,
  };
}
