/**
 * Round 3 · C4 salesDocsUi: the invoice detail page's linked documents (dispatch challans,
 * proformas, service call / contract, advances, TDS) and its action rules. The server stays the
 * authority for every action; these rules only decide what the page offers.
 */
import type { SessionUser } from "@/lib/auth";
import { prisma, type DbClient } from "@/lib/db";
import { can } from "@/lib/permissions";
import { dispatchableInvoiceQty } from "@/lib/fulfilment";
import { DISPATCHABLE_INVOICE_STATUSES, OPEN_INVOICE_STATUSES, effectiveInvoiceStatus, invoiceOutstanding } from "@/lib/invoice";
import { ACTIONABLE_ADVANCE_STATUSES } from "@/lib/advances";
import type { InvoiceStatus } from "@prisma/client";

/** Statuses where the customer may still deduct TDS on the bill (the TDS receivable screen). */
export const TDS_RECORDABLE_STATUSES: readonly string[] = ["ISSUED", "PARTIALLY_PAID", "OVERDUE"];

export type InvoiceActionInput = {
  status: string;
  /** Effective status (OVERDUE when past due). */
  effectiveStatus: string;
  outstanding: number;
  /** Invoice billed from a dispatch challan (its goods already shipped there). */
  billedFromDispatch: boolean;
  /** Goods quantity a new dispatch challan could still ship against the invoice. */
  dispatchableQty: number;
  hasOpenAdvance: boolean;
  canDispatch: boolean;
  canAdvance: boolean;
  canTds: boolean;
};

export type InvoiceActionFlags = { createDispatch: boolean; applyAdvance: boolean; recordTds: boolean };

export function invoiceActionFlags(i: InvoiceActionInput): InvoiceActionFlags {
  const open = (OPEN_INVOICE_STATUSES as string[]).includes(i.effectiveStatus) && i.outstanding > 0.01;
  return {
    createDispatch: i.canDispatch && (DISPATCHABLE_INVOICE_STATUSES as string[]).includes(i.status)
      && !i.billedFromDispatch && i.dispatchableQty > 0.001,
    applyAdvance: i.canAdvance && open && i.hasOpenAdvance,
    recordTds: i.canTds && TDS_RECORDABLE_STATUSES.includes(i.effectiveStatus),
  };
}

/** Everything the invoice page shows beyond the invoice row itself. */
export async function loadInvoiceLinks(
  inv: {
    id: number; partyId: number; status: InvoiceStatus; dueDate: Date | null;
    total: unknown; amountPaid: unknown; amountReturned: unknown; amountCredited?: unknown;
    dispatchId: number | null; lines: { dispatchLineId: number | null }[];
  },
  user: SessionUser,
  db: DbClient = prisma,
) {
  const role = user.role;
  const billedFrom = inv.dispatchId
    ? await db.dispatchChallan.findUnique({ where: { id: inv.dispatchId }, select: { id: true, number: true, status: true } })
    : null;
  const dispatches = await db.dispatchChallan.findMany({
    where: { invoiceId: inv.id }, orderBy: { id: "asc" }, select: { id: true, number: true, status: true },
  });
  const lineIds = [...new Set(inv.lines.map((l) => l.dispatchLineId).filter((x): x is number => typeof x === "number"))];
  const challanLines = lineIds.length
    ? await db.dispatchLine.findMany({ where: { id: { in: lineIds } }, select: { id: true, challan: { select: { id: true, number: true } } } })
    : [];
  const challanByLine = new Map(challanLines.map((l) => [l.id, l.challan]));

  const canSeeProformas = can(role, "proforma-invoices", "read");
  const proformas = canSeeProformas
    ? await db.proformaInvoice.findMany({ where: { invoiceId: inv.id }, orderBy: { id: "asc" }, select: { id: true, number: true } })
    : [];

  const canSeeService = can(role, "service-calls", "read");
  const serviceCall = canSeeService
    ? await db.serviceCall.findFirst({ where: { invoiceId: inv.id }, orderBy: { id: "asc" }, select: { id: true, number: true } })
    : null;
  const serviceContract = canSeeService
    ? await db.serviceContract.findFirst({ where: { invoiceId: inv.id }, orderBy: { id: "asc" }, select: { id: true, number: true } })
    : null;

  const canSeeAdvances = can(role, "advances", "read");
  const adjustments = canSeeAdvances
    ? (await db.advanceAdjustment.findMany({
        where: { invoiceId: inv.id, reversedAt: null },
        orderBy: [{ date: "asc" }, { id: "asc" }],
        include: { advance: { select: { id: true, number: true } } },
      })).map((a) => ({ id: a.id, date: a.date, amount: Number(a.amount), advanceId: a.advanceId, advanceNumber: a.advance.number }))
    : [];
  const hasOpenAdvance = can(role, "advances", "write")
    ? (await db.partyAdvance.count({ where: { partyId: inv.partyId, direction: "RECEIVED", status: { in: [...ACTIONABLE_ADVANCE_STATUSES] } } })) > 0
    : false;

  const canDispatch = can(role, "dispatch", "write");
  let dispatchableQty = 0;
  if (canDispatch && (DISPATCHABLE_INVOICE_STATUSES as string[]).includes(inv.status) && !inv.dispatchId) {
    const left = (await dispatchableInvoiceQty([inv.id], db)).get(inv.id);
    if (left) for (const q of left.values()) dispatchableQty += q;
  }

  const effectiveStatus = effectiveInvoiceStatus(inv);
  const outstanding = invoiceOutstanding(inv as Parameters<typeof invoiceOutstanding>[0]);
  const flags = invoiceActionFlags({
    status: inv.status,
    effectiveStatus,
    outstanding,
    billedFromDispatch: Boolean(inv.dispatchId) || lineIds.length > 0,
    dispatchableQty: Math.round(dispatchableQty * 1000) / 1000,
    hasOpenAdvance,
    canDispatch,
    canAdvance: can(role, "advances", "write"),
    canTds: can(role, "tds", "write"),
  });

  return {
    billedFrom,
    dispatches,
    challanByLine,
    canSeeProformas,
    proformas,
    serviceCall,
    serviceContract,
    canSeeAdvances,
    adjustments,
    adjustedTotal: Math.round(adjustments.reduce((s, a) => s + a.amount, 0) * 100) / 100,
    dispatchableQty: Math.round(dispatchableQty * 1000) / 1000,
    flags,
  };
}

export type InvoiceLinks = Awaited<ReturnType<typeof loadInvoiceLinks>>;
