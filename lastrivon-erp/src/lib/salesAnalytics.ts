import { effectiveInvoiceStatus, invoiceOutstanding } from "./invoice";

type OverdueCandidate = Parameters<typeof invoiceOutstanding>[0] & Parameters<typeof effectiveInvoiceStatus>[0];

/**
 * Invoices for the "Overdue" tile: effective status OVERDUE (open and past a due
 * date — not merely old, not due today) with an unpaid balance.
 */
export function overdueInvoices<T extends OverdueCandidate>(invoices: T[], now: Date = new Date()): T[] {
  return invoices.filter((inv) => effectiveInvoiceStatus(inv, now) === "OVERDUE" && invoiceOutstanding(inv) > 0.01);
}

export type SalesRevenueInvoice = {
  date: Date | string;
  total: unknown;
  salesReturns: {
    date: Date | string;
    total: unknown;
    status: string;
  }[];
};

export type MonthlyNetRevenue = {
  year: number;
  month: number;
  label: string;
  invoiced: number;
  returned: number;
  value: number;
};

const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const inMonth = (value: Date | string, year: number, month: number) => {
  const date = new Date(value);
  return date.getFullYear() === year && date.getMonth() === month;
};

/** Invoice month and return month are independent; only processed returns net revenue. */
export function monthlyNetRevenue(
  invoices: SalesRevenueInvoice[],
  monthCount: number,
  asOf: Date = new Date(),
): MonthlyNetRevenue[] {
  if (!Number.isSafeInteger(monthCount) || monthCount < 1 || monthCount > 120) {
    throw new RangeError("monthCount must be an integer between 1 and 120");
  }
  const months: MonthlyNetRevenue[] = [];
  for (let offset = monthCount - 1; offset >= 0; offset--) {
    const start = new Date(asOf.getFullYear(), asOf.getMonth() - offset, 1);
    const year = start.getFullYear();
    const month = start.getMonth();
    const invoiced = invoices.filter((invoice) => inMonth(invoice.date, year, month))
      .reduce((sum, invoice) => sum + Number(invoice.total), 0);
    const returned = invoices.flatMap((invoice) => invoice.salesReturns)
      .filter((ret) => ret.status === "PROCESSED" && inMonth(ret.date, year, month))
      .reduce((sum, ret) => sum + Number(ret.total), 0);
    months.push({
      year,
      month,
      label: start.toLocaleString("en-IN", { month: "short" }),
      invoiced: money(invoiced),
      returned: money(returned),
      value: money(invoiced - returned),
    });
  }
  return months;
}
