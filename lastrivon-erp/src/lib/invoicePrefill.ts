/**
 * "Create invoice from sales order" prefill helpers (pure, client + server safe).
 *
 * The invoice create API (server/api/documents.ts) rejects invoices for DRAFT/CANCELLED sales orders
 * and caps each item at ordered − already invoiced (summed over non-cancelled invoices for that SO).
 * The prefill mirrors both rules so the form never starts in a state the server will refuse.
 */

/** Sales-order statuses the invoice API accepts as a source (everything except DRAFT / CANCELLED). */
export const INVOICEABLE_SO_STATUSES = ["CONFIRMED", "PROCESSING", "DISPATCHED", "COMPLETED"] as const;

export function isInvoiceableSalesOrder(status: string): boolean {
  return (INVOICEABLE_SO_STATUSES as readonly string[]).includes(status);
}

export type SoLineForPrefill = {
  itemId: number | null;
  description?: string | null;
  qty: number | string;
  rate?: number | string | null;
  /** Round 6: the order line's discount %, carried onto the invoice line when given. */
  discountPct?: number | string | null;
};

export type InvoiceLineForPrefill = { itemId: number | null; qty: number | string };

export type PrefilledInvoiceLine = { itemId: number | ""; description: string; qty: number; rate: number; discountPct?: number };

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Remaining (un-invoiced) quantity per sales-order line. Already-invoiced quantity is per item, so it
 * is consumed against that item's SO lines in order; fully billed lines are dropped.
 * `priorInvoiceLines` must already exclude cancelled invoices.
 */
export function remainingInvoiceLines(
  soLines: SoLineForPrefill[],
  priorInvoiceLines: InvoiceLineForPrefill[],
): PrefilledInvoiceLine[] {
  const invoiced = new Map<number, number>();
  for (const line of priorInvoiceLines) {
    if (line.itemId == null) continue;
    invoiced.set(line.itemId, (invoiced.get(line.itemId) ?? 0) + (Number(line.qty) || 0));
  }
  const out: PrefilledInvoiceLine[] = [];
  for (const line of soLines) {
    const ordered = Number(line.qty) || 0;
    let remaining = ordered;
    if (line.itemId != null) {
      const already = invoiced.get(line.itemId) ?? 0;
      const consumed = Math.min(already, ordered);
      invoiced.set(line.itemId, already - consumed);
      remaining = r3(ordered - consumed);
    }
    if (remaining <= 0.0005) continue;
    out.push({
      itemId: line.itemId ?? "",
      description: line.description ?? "",
      qty: remaining,
      rate: Number(line.rate ?? 0) || 0,
      ...(line.discountPct != null ? { discountPct: Number(line.discountPct) || 0 } : {}),
    });
  }
  return out;
}
