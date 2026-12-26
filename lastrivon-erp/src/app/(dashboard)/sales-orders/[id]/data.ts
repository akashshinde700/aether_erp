/**
 * Round 3 · C4 salesDocsUi: the sales-order detail page data (order, fulfilment, credit, advances,
 * projects) and its action rules. The rules mirror the server (salesFlow.ts close / confirm,
 * fulfilment.ts dispatch caps); the server stays the authority.
 */
import type { SessionUser } from "@/lib/auth";
import { prisma, type DbClient } from "@/lib/db";
import { can } from "@/lib/permissions";
import { hasGrant } from "@/lib/grants";
import { checkCredit, type CreditCheck } from "@/lib/creditExposure";
import { salesOrderFulfilment } from "@/lib/fulfilment";
import { POSTED_INVOICE_STATUSES } from "@/lib/invoice";
import { advanceBalance } from "@/lib/advances";
import { remainingInvoiceLines } from "@/lib/invoicePrefill";
import { todayISO } from "@/lib/format";
import { isDeliveryOverdue } from "@/server/api/salesFlow";

const OPEN_STATUSES = ["CONFIRMED", "PROCESSING", "DISPATCHED"];
const r3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

export type SalesOrderActionInput = {
  status: string;
  closed: boolean;
  canWrite: boolean;
  canInvoice: boolean;
  canDispatch: boolean;
  canDeliveryChallan: boolean;
  canProforma: boolean;
  canAdvance: boolean;
  canProject: boolean;
  /** Goods (non-service) quantity still to ship. */
  pendingGoodsQty: number;
  /**
   * Quantity still billable on the order, by the invoices/new prefill and invoice-API rule: ordered −
   * what non-cancelled invoices (drafts included) bill; a short-closed order only what was dispatched.
   */
  uninvoicedQty: number;
  hasProject: boolean;
  draftDispatchNumber: string | null;
};

export type SalesOrderActionFlags = {
  confirm: boolean;
  process: boolean;
  close: boolean;
  closeBlocked: string | null;
  createInvoice: boolean;
  createDispatch: boolean;
  deliveryChallan: boolean;
  proforma: boolean;
  advance: boolean;
  project: boolean;
};

/** Which sales-order actions the page offers. */
export function salesOrderActionFlags(i: SalesOrderActionInput): SalesOrderActionFlags {
  const live = (i.status === "CONFIRMED" || i.status === "PROCESSING") && !i.closed;
  const closable = i.canWrite && OPEN_STATUSES.includes(i.status) && !i.closed;
  return {
    confirm: i.canWrite && i.status === "DRAFT",
    process: i.canWrite && i.status === "CONFIRMED",
    close: closable && !i.draftDispatchNumber,
    closeBlocked: closable && i.draftDispatchNumber
      ? `Dispatch challan ${i.draftDispatchNumber} is still a draft — dispatch or cancel it before closing the order`
      : null,
    // Unchanged round-1 rule (CONFIRMED / PROCESSING), plus a dispatched or completed order with
    // something still to bill — a short-closed order (COMPLETED + closedAt) stays billable for what
    // was dispatched, as the close dialog promises and the invoice API allows.
    createInvoice: i.canWrite && i.canInvoice
      && (live || ((i.status === "DISPATCHED" || i.status === "COMPLETED") && i.uninvoicedQty > 0.001)),
    createDispatch: i.canDispatch && live && i.pendingGoodsQty > 0.001,
    deliveryChallan: i.canDeliveryChallan && live,
    proforma: i.canProforma && i.status !== "CANCELLED" && i.status !== "COMPLETED",
    advance: i.canAdvance && i.status !== "CANCELLED",
    project: i.canProject && !i.hasProject && i.status !== "CANCELLED" && i.status !== "COMPLETED",
  };
}

export async function loadSalesOrderView(id: number, user: SessionUser, db: DbClient = prisma, today: string = todayISO()) {
  const o = await db.salesOrder.findUnique({
    where: { id },
    include: {
      party: true,
      lines: { include: { item: { select: { id: true, code: true, name: true, type: true } } }, orderBy: { id: "asc" } },
      quotation: { select: { id: true, number: true } },
      invoices: { select: { id: true, number: true, status: true, total: true }, orderBy: { id: "asc" } },
      dispatches: { select: { id: true, number: true, status: true }, orderBy: { id: "asc" } },
      deliveryChallans: { select: { id: true, number: true, status: true }, orderBy: { id: "asc" } },
      salesperson: { select: { id: true, name: true } },
      projects: { select: { id: true, code: true, name: true, status: true }, orderBy: { id: "asc" } },
      backOrders: { where: { status: "OPEN" }, select: { id: true } },
      // Round 6: the delivery address shown on the order.
      shipToAddress: { select: { id: true, label: true, addressLine: true, city: true, pincode: true, stateCode: true, gstin: true } },
    },
  });
  if (!o) return null;

  const fulfilment = await salesOrderFulfilment(o.id, db);
  const draftDispatch = await db.dispatchChallan.findFirst({ where: { salesOrderId: o.id, status: "DRAFT" }, select: { id: true, number: true } });

  // Credit position (the B5 GET /sales-orders/:id/credit rule): a draft counts its total (what a
  // confirm checks); an open order counts what is still to be invoiced; closed / cancelled nothing.
  let credit: CreditCheck | null = null;
  let creditBasis: "ORDER_TOTAL" | "OPEN_VALUE" | "NONE" = "NONE";
  let canOverride = false;
  if (can(user.role, "invoices", "read")) {
    creditBasis = o.status === "DRAFT" ? "ORDER_TOTAL" : OPEN_STATUSES.includes(o.status) && !o.closedAt ? "OPEN_VALUE" : "NONE";
    if (creditBasis !== "NONE") {
      const invoiced = o.invoices.filter((i) => POSTED_INVOICE_STATUSES.includes(i.status)).reduce((s, i) => s + Number(i.total), 0);
      const counted = creditBasis === "ORDER_TOTAL" ? Number(o.total) : Math.max(0, Math.round((Number(o.total) - invoiced) * 100) / 100);
      credit = await checkCredit(db, o.party, counted, { excludeSoId: o.id });
      if (o.status === "DRAFT" && credit.over) canOverride = await hasGrant(user, "CREDIT_OVERRIDE", db);
    }
  }
  const overrideBy = o.creditOverrideById
    ? (await db.user.findUnique({ where: { id: o.creditOverrideById }, select: { name: true } }))?.name ?? null
    : null;

  const canSeeAdvances = can(user.role, "advances", "read");
  const advances = canSeeAdvances
    ? (await db.partyAdvance.findMany({
        where: { salesOrderId: o.id, status: { not: "CANCELLED" } },
        orderBy: [{ date: "asc" }, { id: "asc" }],
        select: { id: true, number: true, date: true, amount: true, adjustedAmount: true, refundedAmount: true, status: true },
      })).map((a) => ({ ...a, amount: Number(a.amount), balance: advanceBalance(a) }))
    : [];

  const liveProjects = o.projects.filter((p) => p.status !== "CANCELLED");
  const pendingGoodsQty = r3(o.lines.filter((l) => l.item.type !== "SERVICE").reduce((s, l) => s + Math.max(0, Number(l.qty) - Number(l.qtyDispatched)), 0));
  // What invoices/new would prefill (and the invoice API would accept): drafts count as billed, and a
  // short-closed order is billed only for what was dispatched (salesFlow assertClosedOrderBillable).
  const closed = Boolean(o.closedAt);
  const priorInvoiceLines = await db.salesInvoiceLine.findMany({
    where: { invoice: { salesOrderId: o.id, status: { not: "CANCELLED" } } },
    select: { itemId: true, qty: true },
  });
  const uninvoicedQty = r3(remainingInvoiceLines(
    o.lines.map((l) => ({ itemId: l.itemId, qty: closed ? Number(l.qtyDispatched) : Number(l.qty) })),
    priorInvoiceLines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })),
  ).reduce((s, l) => s + l.qty, 0));

  const flags = salesOrderActionFlags({
    status: o.status,
    closed,
    canWrite: can(user.role, "sales-orders", "write"),
    canInvoice: can(user.role, "invoices", "write"),
    canDispatch: can(user.role, "dispatch", "write"),
    canDeliveryChallan: can(user.role, "delivery-challans", "write"),
    canProforma: can(user.role, "proforma-invoices", "write"),
    canAdvance: can(user.role, "advances", "write"),
    canProject: can(user.role, "pm", "write"),
    pendingGoodsQty,
    uninvoicedQty,
    hasProject: liveProjects.length > 0,
    draftDispatchNumber: draftDispatch?.number ?? null,
  });

  return {
    o,
    fulfilment,
    draftDispatch,
    credit,
    creditBasis,
    canOverride,
    override: o.creditOverrideAt ? { reason: o.creditOverrideReason, byName: overrideBy, at: o.creditOverrideAt } : null,
    advances,
    canSeeAdvances,
    canSeeProjects: can(user.role, "pm", "read"),
    canSeeDeliveryChallans: can(user.role, "delivery-challans", "read"),
    deliveryOverdue: isDeliveryOverdue(o, today),
    openBackOrders: o.backOrders.length,
    pendingGoodsQty,
    flags,
  };
}

export type SalesOrderView = NonNullable<Awaited<ReturnType<typeof loadSalesOrderView>>>;
