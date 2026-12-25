import type { DbClient } from "@/lib/db";
import { effectiveInvoiceStatus, invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";

/**
 * Round 3 · B9b (L-113): `/payments/new?invoiceId=` — a receipt against one invoice, the amount
 * defaulting to what is outstanding. Server-side only (the page calls it; unit tested).
 */
export type InvoiceReceiptPrefill =
  | {
      ok: true;
      invoice: {
        id: number;
        number: string;
        date: string;
        dueDate: string | null;
        status: string;
        partyId: number;
        partyName: string;
        total: number;
        paid: number;
        returned: number;
        credited: number;
        outstanding: number;
      };
    }
  | { ok: false; reason: string; invoiceId: number | null; partyId: number | null };

export async function invoiceReceiptPrefill(db: DbClient, invoiceId: number): Promise<InvoiceReceiptPrefill> {
  const inv = await db.salesInvoice.findUnique({
    where: { id: invoiceId },
    select: {
      id: true, number: true, date: true, dueDate: true, status: true, partyId: true, total: true,
      amountPaid: true, amountReturned: true, amountCredited: true, party: { select: { name: true } },
    },
  });
  if (!inv) return { ok: false, reason: "Invoice not found — pick the customer and allocate the receipt below.", invoiceId: null, partyId: null };
  if (inv.status === "DRAFT") {
    return { ok: false, reason: `${inv.number} is still a draft — issue it before receiving payment against it.`, invoiceId: inv.id, partyId: inv.partyId };
  }
  const outstanding = invoiceOutstanding(inv);
  if (!OPEN_INVOICE_STATUSES.includes(inv.status) || outstanding <= 0.01) {
    const label = effectiveInvoiceStatus(inv).toLowerCase().replace(/_/g, " ");
    return { ok: false, reason: `${inv.number} has nothing outstanding (${label}).`, invoiceId: inv.id, partyId: inv.partyId };
  }
  return {
    ok: true,
    invoice: {
      id: inv.id,
      number: inv.number,
      date: inv.date.toISOString().slice(0, 10),
      dueDate: inv.dueDate ? inv.dueDate.toISOString().slice(0, 10) : null,
      status: effectiveInvoiceStatus(inv),
      partyId: inv.partyId,
      partyName: inv.party.name,
      total: Number(inv.total),
      paid: Number(inv.amountPaid),
      returned: Number(inv.amountReturned),
      credited: Number(inv.amountCredited ?? 0),
      outstanding,
    },
  };
}
