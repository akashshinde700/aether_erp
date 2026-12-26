/**
 * Round 3 · C4 salesDocsUi: the dispatch challan page data (order lines, pre-dispatch inspection,
 * billing position) and its action rules. The rules mirror fulfilment.ts (dispatch gate, cancel
 * guard) and dispatchBilling.ts (create invoice); the server stays the authority.
 */
import type { SessionUser } from "@/lib/auth";
import { prisma, type DbClient } from "@/lib/db";
import { can } from "@/lib/permissions";
import { hasGrant } from "@/lib/grants";
import { getControls } from "@/lib/controls";
import { dispatchInvoiceDraft, type DispatchInvoiceDraft } from "@/server/api/dispatchBilling";

/** The B9a cancel guard message (POST /dispatch/:id/cancel refuses with it). */
export const DISPATCH_INVOICED_MESSAGE = "Dispatch is invoiced — cancel or credit the invoice first";

export type DispatchActionInput = {
  status: string;
  canWrite: boolean;
  canInvoice: boolean;
  /** dispatch write + QC_SIGNOFF grant. */
  canSignOff: boolean;
  /** Company.requireDispatchInspection. */
  inspectionRequired: boolean;
  /** A pre-dispatch inspection applies to this challan (required, raised, or already recorded). */
  inspectionApplies: boolean;
  /** Latest PRE_DISPATCH QC still PENDING (its number), else null. */
  pendingQcNumber: string | null;
  /** The inspection is recorded (lines split or the QC disposition posted). */
  inspectionRecorded: boolean;
  /** Billed from this challan: an issued claim on a line or a non-cancelled invoice raised from it. */
  invoiced: boolean;
  /** Lines an invoice from the challan would bill now. */
  billableLines: number;
  billingBlocked: string | null;
};

export type DispatchActionFlags = {
  dispatch: boolean;
  dispatchBlocked: string | null;
  inspect: boolean;
  deliver: boolean;
  cancel: boolean;
  cancelBlocked: string | null;
  createInvoice: boolean;
};

export function dispatchActionFlags(i: DispatchActionInput): DispatchActionFlags {
  const draft = i.status === "DRAFT";
  const cancellable = i.canWrite && (draft || i.status === "DISPATCHED");
  return {
    dispatch: i.canWrite && draft,
    dispatchBlocked: i.canWrite && draft && i.inspectionRequired && i.pendingQcNumber
      ? `Pre-dispatch inspection ${i.pendingQcNumber} is not recorded yet — inspect the goods before dispatching`
      : null,
    inspect: i.canWrite && i.canSignOff && draft && i.inspectionApplies && !i.inspectionRecorded,
    deliver: i.canWrite && i.status === "DISPATCHED",
    cancel: cancellable && !i.invoiced,
    cancelBlocked: cancellable && i.invoiced ? DISPATCH_INVOICED_MESSAGE : null,
    createInvoice: i.canInvoice && (i.status === "DISPATCHED" || i.status === "DELIVERED") && !i.billingBlocked && i.billableLines > 0,
  };
}

export async function loadDispatchView(id: number, user: SessionUser, db: DbClient = prisma) {
  const d = await db.dispatchChallan.findUnique({
    where: { id },
    include: {
      party: true,
      shipToAddress: true,
      warehouse: { select: { code: true, name: true } },
      lines: { include: { item: { include: { uom: { select: { code: true } } } } }, orderBy: { id: "asc" } },
      salesOrder: { include: { lines: { orderBy: { id: "asc" }, include: { item: { select: { code: true } } } } } },
      jobcard: { select: { id: true, number: true, inwardMovementId: true } },
    },
  });
  if (!d) return null;
  const role = user.role;
  const canWrite = can(role, "dispatch", "write");

  // Per item shipped against the same invoice (UTech's assertInvoiceCoversDispatch visibility).
  const shipped = new Map<number, number>();
  if (d.invoiceId) {
    const prior = await db.dispatchChallan.findMany({
      where: { invoiceId: d.invoiceId, status: { not: "CANCELLED" } },
      include: { lines: true },
    });
    for (const ch of prior) for (const l of ch.lines) shipped.set(l.itemId, (shipped.get(l.itemId) ?? 0) + Number(l.qty));
  }
  const invoice = d.invoiceId ? await db.salesInvoice.findUnique({ where: { id: d.invoiceId }, select: { id: true, number: true, status: true } }) : null;

  // The order line each challan line fulfils (position on the order, ordered / dispatched).
  const orderLine = new Map<number, { no: number; qty: number; qtyDispatched: number; itemCode: string }>();
  d.salesOrder?.lines.forEach((l, i) => orderLine.set(l.id, { no: i + 1, qty: Number(l.qty), qtyDispatched: Number(l.qtyDispatched), itemCode: l.item.code }));

  // Pre-dispatch inspection.
  const controls = await getControls(db);
  const qualityChecks = await db.qualityCheck.findMany({
    where: { dispatchId: d.id },
    orderBy: { id: "desc" },
    select: { id: true, number: true, stage: true, result: true, acceptedQty: true, rejectedQty: true, decidedAt: true, dispositionPostedAt: true },
  });
  const latestPre = qualityChecks.find((q) => q.stage === "PRE_DISPATCH") ?? null;
  const inspectedBy = d.inspectedById ? (await db.user.findUnique({ where: { id: d.inspectedById }, select: { name: true } }))?.name ?? null : null;
  const inspectionRecorded = Boolean(d.inspectedAt) || Boolean(latestPre?.dispositionPostedAt);
  const inspectionApplies = controls.requireDispatchInspection || Boolean(latestPre) || Boolean(d.inspectedAt);
  const canSignOff = canWrite && d.status === "DRAFT" && inspectionApplies ? await hasGrant(user, "QC_SIGNOFF", db) : false;

  // Billing position (invoice from dispatch).
  const canSeeBilling = can(role, "invoices", "read") && (d.status === "DISPATCHED" || d.status === "DELIVERED");
  const billing: DispatchInvoiceDraft | null = canSeeBilling ? await dispatchInvoiceDraft(d.id, db) : null;
  const billedInvoices = await db.salesInvoice.findMany({
    where: { dispatchId: d.id, status: { not: "CANCELLED" } }, orderBy: { id: "asc" }, select: { id: true, number: true, status: true },
  });
  const invoiced = d.lines.some((l) => Number(l.invoicedQty) > 0.0005) || billedInvoices.length > 0;

  const flags = dispatchActionFlags({
    status: d.status,
    canWrite,
    canInvoice: can(role, "invoices", "write"),
    canSignOff,
    inspectionRequired: controls.requireDispatchInspection,
    inspectionApplies,
    pendingQcNumber: latestPre && latestPre.result === "PENDING" ? latestPre.number : null,
    inspectionRecorded,
    invoiced,
    billableLines: billing?.lines.length ?? 0,
    billingBlocked: billing?.preview.blocked ?? null,
  });

  return {
    d,
    invoice,
    shipped,
    orderLine,
    inspection: {
      required: controls.requireDispatchInspection,
      applies: inspectionApplies,
      recorded: inspectionRecorded,
      inspectedAt: d.inspectedAt,
      inspectedBy,
      canSignOff,
      qualityChecks: qualityChecks.map((q) => ({
        ...q,
        acceptedQty: q.acceptedQty === null ? null : Number(q.acceptedQty),
        rejectedQty: q.rejectedQty === null ? null : Number(q.rejectedQty),
      })),
      canSeeQuality: can(role, "quality", "read"),
    },
    billing,
    billedInvoices,
    invoiced,
    hasLineSplit: d.lines.some((l) => l.acceptedQty !== null || Number(l.rejectedQty) > 0),
    hasInvoicedQty: d.lines.some((l) => Number(l.invoicedQty) > 0.0005),
    flags,
  };
}

export type DispatchView = NonNullable<Awaited<ReturnType<typeof loadDispatchView>>>;
