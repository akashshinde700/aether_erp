import type { AdvanceDirection, AdvanceStatus, PurchaseStatus } from "@prisma/client";

/**
 * Party advances — shared constants and pure helpers (client + server safe, no database access).
 *
 * RECEIVED = money a customer paid before the invoice (liability "Advances from Customers" 2150).
 * PAID     = money paid to a supplier before the bill (asset "Advances to Suppliers" 1150).
 *
 * balance = amount − adjustedAmount − refundedAmount. The status follows the amounts:
 *   OPEN → PARTIALLY_ADJUSTED → ADJUSTED, or REFUNDED when a refund closes the balance;
 *   CANCELLED only while nothing was adjusted or refunded (the journal is reversed).
 */

export const ADVANCE_EPS = 0.005;

/** Round money to 2 decimals. */
export const money2 = (n: number): number => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

type Num = number | string | { toString(): string } | null | undefined;
const n = (v: Num) => Number(v ?? 0);

export type AdvanceMode = "BANK" | "UPI" | "CHEQUE" | "CASH";

export const ADVANCE_MODES: readonly { value: AdvanceMode; label: string }[] = [
  { value: "BANK", label: "Bank transfer (NEFT / RTGS / IMPS)" },
  { value: "UPI", label: "UPI" },
  { value: "CHEQUE", label: "Cheque" },
  { value: "CASH", label: "Cash" },
];

export function modeLabel(mode: string): string {
  return ADVANCE_MODES.find((m) => m.value === mode)?.label ?? mode;
}

/** Statuses that still carry a balance that can be adjusted or refunded. */
export const ACTIONABLE_ADVANCE_STATUSES: readonly AdvanceStatus[] = ["OPEN", "PARTIALLY_ADJUSTED"];

/** Purchase-order statuses a supplier advance may be paid against (approved, not cancelled / rejected). */
export const ADVANCE_PO_STATUSES: readonly PurchaseStatus[] = ["APPROVED", "PARTIALLY_RECEIVED", "RECEIVED"];

export const ADVANCE_STATUS_LABELS: Record<AdvanceStatus, string> = {
  OPEN: "Open",
  PARTIALLY_ADJUSTED: "Partially adjusted",
  ADJUSTED: "Adjusted",
  REFUNDED: "Refunded",
  CANCELLED: "Cancelled",
};

export const ADVANCE_STATUS_OPTIONS = (Object.keys(ADVANCE_STATUS_LABELS) as AdvanceStatus[])
  .map((value) => ({ value, label: ADVANCE_STATUS_LABELS[value] }));

export type DirectionMeta = {
  /** "Customer advance" / "Supplier advance". */
  title: string;
  /** Tab label on the list page. */
  tab: string;
  /** "Customer" / "Supplier". */
  partyLabel: string;
  /** "received from" / "paid to". */
  verb: string;
  /** What the advance is adjusted against. */
  docLabel: string;
  docPlural: string;
  /** Cash direction label for the action button / form. */
  action: string;
  /** Ledger the advance sits in. */
  ledger: string;
};

export const DIRECTION_META: Record<AdvanceDirection, DirectionMeta> = {
  RECEIVED: {
    title: "Customer advance",
    tab: "Customer advances",
    partyLabel: "Customer",
    verb: "received from",
    docLabel: "invoice",
    docPlural: "invoices",
    action: "Receive customer advance",
    ledger: "Advances from Customers (2150)",
  },
  PAID: {
    title: "Supplier advance",
    tab: "Supplier advances",
    partyLabel: "Supplier",
    verb: "paid to",
    docLabel: "vendor bill",
    docPlural: "vendor bills",
    action: "Pay supplier advance",
    ledger: "Advances to Suppliers (1150)",
  },
};

export function parseDirection(v: unknown): AdvanceDirection | null {
  const s = String(Array.isArray(v) ? v[0] : v ?? "").trim().toUpperCase();
  if (s === "RECEIVED" || s === "CUSTOMER" || s === "RECEIPT") return "RECEIVED";
  if (s === "PAID" || s === "SUPPLIER" || s === "PAYMENT") return "PAID";
  return null;
}

/** Unadjusted, unrefunded part of an advance (never negative). */
export function advanceBalance(a: { amount: Num; adjustedAmount: Num; refundedAmount: Num }): number {
  return Math.max(0, money2(n(a.amount) - n(a.adjustedAmount) - n(a.refundedAmount)));
}

/** Cash that actually moved: the gross amount less TDS recorded on the advance (TDS module). */
export function advanceCashAmount(a: { amount: Num; tdsAmount?: Num }): number {
  return money2(n(a.amount) - n(a.tdsAmount));
}

/** Status implied by the amounts (CANCELLED is set only by the cancel action). */
export function advanceStatusFor(amount: number, adjusted: number, refunded: number): Exclude<AdvanceStatus, "CANCELLED"> {
  const balance = money2(amount - adjusted - refunded);
  if (balance <= ADVANCE_EPS) return refunded > ADVANCE_EPS ? "REFUNDED" : "ADJUSTED";
  return adjusted > ADVANCE_EPS ? "PARTIALLY_ADJUSTED" : "OPEN";
}

/** Income-tax rule (s.269ST): no cash receipt of ₹2,00,000 or more from one person in a day. */
export const CASH_RECEIPT_LIMIT = 200000;
/** Income-tax rule (s.40A(3)): cash payments above ₹10,000 to one person in a day are not deductible. */
export const CASH_PAYMENT_DEDUCTIBLE_LIMIT = 10000;

/**
 * Lifecycle shown by the status stepper. An advance refunded without any adjustment never went
 * through "Partially adjusted", so that step is left out for it.
 */
export function advanceSteps(status: AdvanceStatus, adjusted = 0): { key: string; label: string }[] {
  if (status === "REFUNDED" && !(Number(adjusted) > ADVANCE_EPS)) {
    return [{ key: "OPEN", label: "Recorded" }, { key: "REFUNDED", label: "Refunded" }];
  }
  return [
    { key: "OPEN", label: "Recorded" },
    { key: "PARTIALLY_ADJUSTED", label: "Partially adjusted" },
    status === "REFUNDED" ? { key: "REFUNDED", label: "Refunded" } : { key: "ADJUSTED", label: "Fully adjusted" },
  ];
}

/** Journal narrations. Every one contains `Advance <number> ` so the advance's journals can be listed. */
export const ADVANCE_NARRATION = {
  received: (no: string, party: string, mode: string) => `Advance ${no} received from ${party} (${mode})`,
  paid: (no: string, party: string, mode: string) => `Advance ${no} paid to ${party} (${mode})`,
  adjustInvoice: (no: string, doc: string) => `Advance ${no} adjusted against invoice ${doc}`,
  adjustBill: (no: string, doc: string) => `Advance ${no} adjusted against vendor bill ${doc}`,
  reverseInvoice: (no: string, doc: string) => `Advance ${no} adjustment against invoice ${doc} reversed`,
  reverseBill: (no: string, doc: string) => `Advance ${no} adjustment against vendor bill ${doc} reversed`,
  refundCustomer: (no: string, party: string, mode: string) => `Advance ${no} refunded to ${party} (${mode})`,
  refundSupplier: (no: string, party: string, mode: string) => `Advance ${no} refund received from ${party} (${mode})`,
  cancel: (no: string) => `Advance ${no} cancelled (reversal)`,
};

/** The narration fragment shared by every journal of one advance (see ADVANCE_NARRATION). */
export const advanceJournalKey = (no: string) => `Advance ${no} `;
