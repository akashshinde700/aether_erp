import type { InvoiceStatus } from "@prisma/client";
import { businessDay } from "./format";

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

/**
 * True when a (date-only) due date lies strictly before today's business day (IST).
 * An invoice due today is not yet overdue.
 */
export function isPastDue(dueDate: Date | string | null | undefined, asOf: Date = new Date()): boolean {
  if (!dueDate) return false;
  return new Date(dueDate).getTime() < businessDay(asOf).getTime();
}

/**
 * Display/effective status: an open invoice whose due date has passed is
 * OVERDUE even if no payment/return recalculated it yet (status is only
 * persisted on payment/return events plus the reminder sweep).
 */
export function effectiveInvoiceStatus<S extends string>(
  invoice: { status: S; dueDate?: Date | string | null },
  asOf: Date = new Date(),
): S | "OVERDUE" {
  if (invoice.status !== "ISSUED" && invoice.status !== "PARTIALLY_PAID") return invoice.status;
  return isPastDue(invoice.dueDate, asOf) ? "OVERDUE" : invoice.status;
}

type InvoiceBalance = {
  total: number | string | { toString(): string };
  amountPaid: number | string | { toString(): string };
  amountReturned: number | string | { toString(): string };
  /** Net POSTED invoice-linked credit notes minus debit notes (see recalcInvoiceStatus). */
  amountCredited?: number | string | { toString(): string } | null;
};

/** Total + debit notes − payments − returns − credit notes, floored at zero. */
export function invoiceOutstanding(invoice: InvoiceBalance): number {
  const value = Math.round(
    (Number(invoice.total) - Number(invoice.amountPaid) - Number(invoice.amountReturned) - Number(invoice.amountCredited ?? 0)) * 100,
  ) / 100;
  return Math.max(0, value);
}

/** Excess receipts/returns/credit notes are customer credit, never a negative receivable. */
export function invoiceCreditBalance(invoice: InvoiceBalance): number {
  const value = Math.round(
    (Number(invoice.amountPaid) + Number(invoice.amountReturned) + Number(invoice.amountCredited ?? 0) - Number(invoice.total)) * 100,
  ) / 100;
  return Math.max(0, value);
}
