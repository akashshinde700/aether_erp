/**
 * Round 3 · C4 salesDocsUi: lifecycle steps of the sales documents (quotation, sales order,
 * invoice, dispatch challan) for <DocStepper>. Pure and client-safe (no Prisma): the detail pages
 * and tests/sales-docs-ui.test.ts use it.
 *
 * A model is the normal flow (`steps`), how far the document got (`reached`, an index into steps;
 * -1 = none) and an optional `terminal` marker for a state outside the flow (rejected, superseded,
 * expired, cancelled, returned) or a caution on the current step (overdue).
 */

export type Step = { key: string; label: string };
export type StepTone = "danger" | "warning" | "muted";
export type StepperModel = {
  steps: Step[];
  reached: number;
  terminal: { label: string; note?: string; tone: StepTone } | null;
  /** A short remark shown after the steps (e.g. "short-closed on 24 Dec 2026"). */
  note?: string;
};

const at = (steps: Step[], key: string) => steps.findIndex((s) => s.key === key);

/* ───────── quotation ───────── */

export type QuotationStepInput = {
  status: string;
  /** quotationDisplayStatus(): EXPIRED for an open quotation past its validity. */
  displayStatus: string;
  /** Company.requireQuotationApproval. */
  requireApproval: boolean;
  customerApprovedOn?: Date | string | null;
  rejectReason?: string | null;
  supersededByNumber?: string | null;
  validTillText?: string | null;
};

/**
 * Draft → Sent → Approved by customer → Converted. The approval step is shown when the company
 * requires it or the quotation was approved; without it a sent quotation converts directly.
 */
export function quotationStepper(q: QuotationStepInput): StepperModel {
  const approved = q.requireApproval || Boolean(q.customerApprovedOn) || q.status === "APPROVED";
  const steps: Step[] = [
    { key: "DRAFT", label: "Draft" },
    { key: "SENT", label: "Sent" },
    ...(approved ? [{ key: "APPROVED", label: "Approved by customer" }] : []),
    { key: "CONVERTED", label: "Converted" },
  ];
  // How far it got before leaving the flow: a rejected / superseded quotation was at least sent
  // (drafts can be rejected too, but an approval date proves the customer accepted it).
  const before = q.customerApprovedOn && approved ? at(steps, "APPROVED") : q.status === "DRAFT" ? 0 : 1;
  if (q.status === "REJECTED") {
    return { steps, reached: Math.max(0, before), terminal: { label: "Rejected", note: q.rejectReason || undefined, tone: "danger" } };
  }
  if (q.status === "SUPERSEDED") {
    return {
      steps, reached: Math.max(0, before),
      terminal: { label: "Superseded", note: q.supersededByNumber ? `replaced by ${q.supersededByNumber}` : undefined, tone: "muted" },
    };
  }
  const reached = Math.max(0, at(steps, q.status));
  if (q.displayStatus === "EXPIRED") {
    return { steps, reached, terminal: { label: "Expired", note: q.validTillText ? `valid till ${q.validTillText}` : undefined, tone: "warning" } };
  }
  return { steps, reached, terminal: null };
}

/* ───────── sales order ───────── */

export type SalesOrderStepInput = { status: string; closedAt?: Date | string | null; closedText?: string | null };

/** Draft → Confirmed → Processing → Dispatched → Completed (cancelled: terminal). */
export function salesOrderStepper(o: SalesOrderStepInput): StepperModel {
  const steps: Step[] = [
    { key: "DRAFT", label: "Draft" },
    { key: "CONFIRMED", label: "Confirmed" },
    { key: "PROCESSING", label: "Processing" },
    { key: "DISPATCHED", label: "Dispatched" },
    { key: "COMPLETED", label: "Completed" },
  ];
  if (o.status === "CANCELLED") return { steps, reached: 0, terminal: { label: "Cancelled", tone: "danger" } };
  const reached = Math.max(0, at(steps, o.status));
  return { steps, reached, terminal: null, note: o.closedAt ? `short-closed${o.closedText ? ` on ${o.closedText}` : ""}` : undefined };
}

/* ───────── invoice ───────── */

export type InvoiceStepInput = { status: string; amountPaid: number };

/**
 * Draft → Issued → Partially paid → Paid. OVERDUE keeps the payment progress with a caution;
 * a (partly) returned invoice keeps its progress with a remark; CANCELLED is terminal.
 */
export function invoiceStepper(inv: InvoiceStepInput): StepperModel {
  const steps: Step[] = [
    { key: "DRAFT", label: "Draft" },
    { key: "ISSUED", label: "Issued" },
    { key: "PARTIALLY_PAID", label: "Partially paid" },
    { key: "PAID", label: "Paid" },
  ];
  const paidSome = inv.amountPaid > 0.005;
  switch (inv.status) {
    case "CANCELLED":
      return { steps, reached: 0, terminal: { label: "Cancelled", tone: "danger" } };
    case "OVERDUE":
      return { steps, reached: paidSome ? 2 : 1, terminal: { label: "Overdue", note: "past the due date", tone: "warning" } };
    case "RETURNED":
      return { steps, reached: paidSome ? 2 : 1, terminal: { label: "Returned", note: "goods returned in full", tone: "muted" } };
    case "PARTIALLY_RETURNED":
      return { steps, reached: paidSome ? 2 : 1, terminal: null, note: "partly returned" };
    default:
      return { steps, reached: Math.max(0, at(steps, inv.status)), terminal: null };
  }
}

/* ───────── dispatch challan ───────── */

export type DispatchStepInput = { status: string; inspection: boolean; inspected: boolean };

/** Draft → (Inspected, when the pre-dispatch inspection applies) → Dispatched → Delivered. */
export function dispatchStepper(d: DispatchStepInput): StepperModel {
  const steps: Step[] = [
    { key: "DRAFT", label: "Draft" },
    ...(d.inspection ? [{ key: "INSPECTED", label: "Inspected" }] : []),
    { key: "DISPATCHED", label: "Dispatched" },
    { key: "DELIVERED", label: "Delivered" },
  ];
  if (d.status === "CANCELLED") {
    return { steps, reached: d.inspection && d.inspected ? 1 : 0, terminal: { label: "Cancelled", tone: "danger" } };
  }
  if (d.status === "DRAFT") return { steps, reached: d.inspection && d.inspected ? 1 : 0, terminal: null };
  return { steps, reached: Math.max(0, at(steps, d.status)), terminal: null };
}
