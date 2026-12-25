/**
 * Document trail of one purchase order for its detail page (module C5):
 * requisition(s) → RFQ → purchase order → GRN(s) → vendor bill(s).
 *
 * - Requisitions: header-linked (PurchaseRequisition.purchaseOrderId) and line-linked
 *   (PurchaseOrderLine.requisitionLineId), merged.
 * - RFQ: the RFQ whose awarded supplier row points at this PO (RfqSupplier.purchaseOrderId); loaded only
 *   when the caller may read RFQs.
 * - Vendor bills: header-matched (VendorBill.grnId on one of the PO's GRNs) or line-matched
 *   (VendorBillLine.grnLineId on one of their lines). Cancelled documents stay in the trail (the page
 *   shows their status) so the history reads end to end.
 */
import type { DbClient } from "@/lib/db";

export type TrailDoc = { id: number; number: string; status: string };

export type PurchaseOrderTrail = {
  requisitions: TrailDoc[];
  rfq: { id: number; number: string } | null;
  grns: (TrailDoc & { date: Date })[];
  bills: TrailDoc[];
};

const byNumber = (a: TrailDoc, b: TrailDoc) => a.number.localeCompare(b.number) || a.id - b.id;

export async function purchaseOrderTrail(
  db: DbClient,
  poId: number,
  opts: { withRfq?: boolean } = {},
): Promise<PurchaseOrderTrail> {
  const docSelect = { id: true, number: true, status: true } as const;
  const [headerReqs, lineReqs, rfqRow, grns, bills] = await Promise.all([
    db.purchaseRequisition.findMany({ where: { purchaseOrderId: poId }, select: docSelect }),
    db.purchaseRequisition.findMany({
      where: { lines: { some: { purchaseOrderLines: { some: { poId } } } } },
      select: docSelect,
    }),
    opts.withRfq
      ? db.rfqSupplier.findFirst({
        where: { purchaseOrderId: poId },
        orderBy: { id: "asc" },
        include: { rfq: { select: { id: true, number: true } } },
      })
      : Promise.resolve(null),
    db.gRN.findMany({
      where: { poId },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      select: { ...docSelect, date: true },
    }),
    db.vendorBill.findMany({
      where: {
        OR: [
          { grn: { poId } },
          { lines: { some: { grnLine: { grn: { poId } } } } },
        ],
      },
      orderBy: { id: "asc" },
      select: docSelect,
    }),
  ]);
  const reqs = new Map<number, TrailDoc>();
  for (const r of [...headerReqs, ...lineReqs]) reqs.set(r.id, { id: r.id, number: r.number, status: String(r.status) });
  return {
    requisitions: [...reqs.values()].sort(byNumber),
    rfq: rfqRow?.rfq ? { id: rfqRow.rfq.id, number: rfqRow.rfq.number } : null,
    grns: grns.map((g) => ({ id: g.id, number: g.number, status: String(g.status), date: g.date })),
    bills: bills.map((b) => ({ id: b.id, number: b.number, status: String(b.status) })),
  };
}

/** Per-line receipt view: pending-receipt numbers for open orders, plain arithmetic otherwise. */
export type PoLineReceipt = {
  ordered: number;
  received: number;
  onPendingGrn: number;
  shortClosed: number;
  /** ordered − received − short-closed (never negative). */
  open: number;
  /** open − on pending GRN: still with the supplier. */
  toArrive: number;
  overdue: boolean;
  daysLate: number | null;
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function poLineReceipt(
  line: { qty: unknown; qtyReceived: unknown; qtyShortClosed: unknown },
  pending?: { onPendingGrn: number; open: number; toArrive: number; overdue: boolean; daysLate: number | null } | null,
  open = true,
): PoLineReceipt {
  const ordered = r3(Number(line.qty));
  const received = r3(Number(line.qtyReceived));
  const shortClosed = r3(Number(line.qtyShortClosed));
  const plainOpen = open ? Math.max(0, r3(ordered - received - shortClosed)) : 0;
  if (pending) {
    return {
      ordered, received, shortClosed,
      onPendingGrn: r3(pending.onPendingGrn),
      open: r3(pending.open),
      toArrive: r3(pending.toArrive),
      overdue: pending.overdue,
      daysLate: pending.daysLate,
    };
  }
  return { ordered, received, shortClosed, onPendingGrn: 0, open: plainOpen, toArrive: plainOpen, overdue: false, daysLate: null };
}
