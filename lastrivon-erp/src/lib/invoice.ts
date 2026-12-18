import type { InvoiceStatus } from "@prisma/client";

/** Posted invoices remain visible in history, including financially closed returns. */
export const POSTED_INVOICE_STATUSES: InvoiceStatus[] = [
  "ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE", "PARTIALLY_RETURNED", "RETURNED",
];
export const OPEN_INVOICE_STATUSES: InvoiceStatus[] = [
  "ISSUED", "PARTIALLY_PAID", "OVERDUE", "PARTIALLY_RETURNED",
];
export const DISPATCHABLE_INVOICE_STATUSES: InvoiceStatus[] = [
  "ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE", "PARTIALLY_RETURNED",
];
export const RETURNABLE_INVOICE_STATUSES: InvoiceStatus[] = [
  "ISSUED", "PARTIALLY_PAID", "PAID", "OVERDUE", "PARTIALLY_RETURNED",
];

export function invoiceAgeDays(
  invoice: { date: Date | string; dueDate?: Date | string | null },
  asOf: Date = new Date(),
): number {
  const basis = invoice.dueDate ? new Date(invoice.dueDate) : new Date(invoice.date);
  return Math.floor((asOf.getTime() - basis.getTime()) / 86400000);
}

type InvoiceBalance = {
  total: number | string | { toString(): string };
  amountPaid: number | string | { toString(): string };
  amountReturned: number | string | { toString(): string };
};

export function invoiceOutstanding(invoice: InvoiceBalance): number {
  const value = Math.round((Number(invoice.total) - Number(invoice.amountPaid) - Number(invoice.amountReturned)) * 100) / 100;
  return Math.max(0, value);
}

/** Excess receipts/returns are customer credit, never a negative receivable. */
export function invoiceCreditBalance(invoice: InvoiceBalance): number {
  const value = Math.round((Number(invoice.amountPaid) + Number(invoice.amountReturned) - Number(invoice.total)) * 100) / 100;
  return Math.max(0, value);
}
