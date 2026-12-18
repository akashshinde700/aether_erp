import type { VendorBillStatus } from "@prisma/client";

export const POSTED_VENDOR_BILL_STATUSES: VendorBillStatus[] = [
  "POSTED", "PARTIALLY_PAID", "PAID", "PARTIALLY_RETURNED", "RETURNED",
];
export const OPEN_VENDOR_BILL_STATUSES: VendorBillStatus[] = [
  "POSTED", "PARTIALLY_PAID", "PARTIALLY_RETURNED",
];

export function vendorBillOutstanding(bill: {
  total: number | string | { toString(): string };
  amountPaid: number | string | { toString(): string };
  amountReturned: number | string | { toString(): string };
}): number {
  return Math.max(0, Math.round((Number(bill.total) - Number(bill.amountPaid) - Number(bill.amountReturned)) * 100) / 100);
}
