export type PartyLedgerRow = {
  date: Date;
  ref: string;
  kind: "receipt";
  debit: 0;
  credit: number;
  invoiceId?: number;
};

type LegacyInvoicePayment = {
  id: number;
  invoiceId: number;
  date: Date;
  amount: unknown;
  mode: string;
  reference?: string | null;
};

type LedgerInvoice = {
  id: number;
  number: string;
  payments: LegacyInvoicePayment[];
};

type LedgerReceipt = {
  id: number;
  number: string;
  date: Date;
  amount: unknown;
  mode: string;
  reference?: string | null;
  invoiceId?: number | null;
  invoice?: { id: number; number: string } | null;
  allocations?: {
    invoiceId: number;
    amount: unknown;
    invoice: { id: number; number: string };
  }[];
};

const money = (value: unknown) => Math.round(Number(value) * 100) / 100;
const referenceKey = (value?: string | null) => (value ?? "").trim();
const paymentKey = (
  invoiceId: number,
  date: Date,
  amount: unknown,
  mode: string,
  reference?: string | null,
) => `${invoiceId}|${date.toISOString()}|${money(amount).toFixed(2)}|${mode}|${referenceKey(reference)}`;

/**
 * Build receipts from Payment + PaymentAllocation exactly once. InvoicePayment is
 * a legacy projection written alongside Payment; only unmatched historical rows
 * are used as a fallback so old records remain visible without double counting.
 */
export function buildPartyLedgerReceiptRows(
  invoices: LedgerInvoice[],
  receipts: LedgerReceipt[],
): { rows: PartyLedgerRow[]; unappliedCredits: number; canonicalPaymentKeys: Set<string> } {
  const rows: PartyLedgerRow[] = [];
  const canonicalPaymentKeys = new Set<string>();
  let unappliedCredits = 0;

  for (const payment of receipts) {
    const allocations = payment.allocations ?? [];
    if (allocations.length) {
      for (const allocation of allocations) {
        const key = paymentKey(allocation.invoiceId, payment.date, allocation.amount, payment.mode, payment.reference);
        canonicalPaymentKeys.add(key);
        rows.push({
          date: payment.date,
          ref: `Receipt ${allocation.invoice.number} · ${payment.number} (${payment.mode})`,
          kind: "receipt",
          debit: 0,
          credit: money(allocation.amount),
          invoiceId: allocation.invoiceId,
        });
      }
    } else if (payment.invoiceId && payment.invoice) {
      const key = paymentKey(payment.invoiceId, payment.date, payment.amount, payment.mode, payment.reference);
      canonicalPaymentKeys.add(key);
      rows.push({
        date: payment.date,
        ref: `Receipt ${payment.invoice.number} · ${payment.number} (${payment.mode})`,
        kind: "receipt",
        debit: 0,
        credit: money(payment.amount),
        invoiceId: payment.invoiceId,
      });
    } else {
      unappliedCredits = money(unappliedCredits + money(payment.amount));
      rows.push({
        date: payment.date,
        ref: `On-account receipt ${payment.number} (${payment.mode})${payment.reference ? ` · ${payment.reference}` : ""}`,
        kind: "receipt",
        debit: 0,
        credit: money(payment.amount),
      });
    }
  }

  for (const invoice of invoices) {
    for (const payment of invoice.payments) {
      const key = paymentKey(invoice.id, payment.date, payment.amount, payment.mode, payment.reference);
      if (canonicalPaymentKeys.has(key)) continue;
      rows.push({
        date: payment.date,
        ref: `Legacy receipt ${invoice.number} (${payment.mode})${payment.reference ? ` · ${payment.reference}` : ""}`,
        kind: "receipt",
        debit: 0,
        credit: money(payment.amount),
        invoiceId: invoice.id,
      });
    }
  }

  return { rows, unappliedCredits, canonicalPaymentKeys };
}
