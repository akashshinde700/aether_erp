import { DISPATCHABLE_INVOICE_STATUSES } from "./invoice";

export const QTY_EPSILON = 0.001;

export type TransactionMaterial = {
  id: number;
  kind: string;
  qty: number | string;
  itemId?: number | null;
  itemDescription?: string | null;
  uom?: string | null;
  lotBatchNo?: string | null;
};

export type TransactionJobcard = {
  id: number;
  number: string;
  status: string;
  workStatus: string;
  qtyOrdered: number | string;
  qtyProduced: number | string;
  inwardMovementId?: number | null;
  itemId?: number | null;
  lotBatchNo?: string | null;
  operations?: { status: string }[];
  operationTasks?: { status: string }[];
};

export type TransactionDispatch = {
  id: number;
  number: string;
  status: string;
  jobcardId?: number | null;
  lines: { itemId: number; qty: number | string }[];
};

export type TransactionInvoice = {
  id: number;
  number: string;
  status: string;
  partyId: number;
  jobcardId?: number | null;
  lines: { itemId: number; qty: number | string }[];
};

export type JobworkTransactionSnapshot = {
  cancelledAt?: Date | string | null;
  inwardMovements: TransactionMaterial[];
  jobcards: TransactionJobcard[];
  dispatches: TransactionDispatch[];
  invoices: TransactionInvoice[];
};

export type InwardPendingRow = {
  inwardMovementId: number;
  itemId: number | null;
  itemDescription: string;
  uom: string;
  lotBatchNo: string | null;
  receivedQty: number;
  processedQty: number;
  dispatchedQty: number;
  invoicedQty: number;
  processingPendingQty: number;
  inwardPendingQty: number;
  outwardPendingQty: number;
  billingPendingQty: number;
  status: "PENDING" | "COMPLETED";
};

const qty = (value: number | string | null | undefined): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const round = (value: number): number => Math.round((value + Number.EPSILON) * 1000) / 1000;
const positive = (value: number): number => round(Math.max(0, value));
const sum = (values: number[]): number => round(values.reduce((total, value) => total + value, 0));

function jobcardQuantityPending(jobcard: TransactionJobcard): number {
  return positive(qty(jobcard.qtyOrdered) - qty(jobcard.qtyProduced));
}

export function jobcardOperationsPending(jobcard: TransactionJobcard): boolean {
  return (jobcard.operations ?? []).some((operation) => !["COMPLETED", "SKIPPED"].includes(operation.status))
    || (jobcard.operationTasks ?? []).some((task) => !["COMPLETED", "CANCELLED"].includes(task.status));
}

export function jobcardIsPending(jobcard: TransactionJobcard): boolean {
  if (jobcard.status === "CANCELLED") return false;
  return jobcardQuantityPending(jobcard) > QTY_EPSILON
    || jobcard.status !== "COMPLETED"
    || jobcard.workStatus !== "COMPLETED"
    || jobcardOperationsPending(jobcard);
}

/**
 * Derive pending from actual linked rows. No party name, GSTIN or address is
 * used here. A dispatch/invoice reaches an inward row only through its Jobcard
 * and that Jobcard's explicit inwardMovementId.
 *
 * Inward pending = received - min(good processed, valid dispatched). Thus a
 * full outward cannot hide incomplete processing, and a partial outward leaves
 * the exact unprocessed/undispatched balance open.
 */
export function computeJobworkTransactionPending(snapshot: JobworkTransactionSnapshot) {
  const inwardRows = snapshot.inwardMovements.filter((movement) => movement.kind === "IN");
  const activeJobcards = snapshot.jobcards.filter((jobcard) => jobcard.status !== "CANCELLED");
  const jobcardById = new Map(snapshot.jobcards.map((jobcard) => [jobcard.id, jobcard]));
  const validDispatchStatuses = new Set(["DISPATCHED", "DELIVERED"]);
  const validInvoiceStatuses = new Set<string>(DISPATCHABLE_INVOICE_STATUSES);

  const rows: InwardPendingRow[] = inwardRows.map((inward) => {
    const linkedJobcards = activeJobcards.filter((jobcard) => jobcard.inwardMovementId === inward.id);
    const linkedJobcardIds = new Set(linkedJobcards.map((jobcard) => jobcard.id));
    const processedQty = sum(linkedJobcards.map((jobcard) => qty(jobcard.qtyProduced)));
    const dispatchedQty = sum(snapshot.dispatches
      .filter((dispatch) => validDispatchStatuses.has(dispatch.status) && dispatch.jobcardId != null && linkedJobcardIds.has(dispatch.jobcardId))
      .flatMap((dispatch) => dispatch.lines.map((line) => qty(line.qty))));
    const invoicedQty = sum(snapshot.invoices
      .filter((invoice) => validInvoiceStatuses.has(invoice.status) && invoice.jobcardId != null && linkedJobcardIds.has(invoice.jobcardId))
      .flatMap((invoice) => invoice.lines.map((line) => qty(line.qty))));
    const receivedQty = round(qty(inward.qty));
    const inwardPendingQty = positive(receivedQty - Math.min(processedQty, dispatchedQty));
    const processingPendingQty = positive(receivedQty - processedQty);
    const outwardPendingQty = positive(processedQty - dispatchedQty);
    const billingPendingQty = positive(dispatchedQty - invoicedQty);
    return {
      inwardMovementId: inward.id,
      itemId: inward.itemId ?? null,
      itemDescription: inward.itemDescription ?? "",
      uom: inward.uom ?? "",
      lotBatchNo: inward.lotBatchNo ?? null,
      receivedQty,
      processedQty,
      dispatchedQty,
      invoicedQty,
      processingPendingQty,
      inwardPendingQty,
      outwardPendingQty,
      billingPendingQty,
      status: inwardPendingQty <= QTY_EPSILON && processingPendingQty <= QTY_EPSILON && outwardPendingQty <= QTY_EPSILON
        ? "COMPLETED"
        : "PENDING",
    };
  });

  const totals = rows.reduce((acc, row) => ({
    receivedQty: round(acc.receivedQty + row.receivedQty),
    processedQty: round(acc.processedQty + row.processedQty),
    dispatchedQty: round(acc.dispatchedQty + row.dispatchedQty),
    invoicedQty: round(acc.invoicedQty + row.invoicedQty),
    processingPendingQty: round(acc.processingPendingQty + row.processingPendingQty),
    inwardPendingQty: round(acc.inwardPendingQty + row.inwardPendingQty),
    outwardPendingQty: round(acc.outwardPendingQty + row.outwardPendingQty),
    billingPendingQty: round(acc.billingPendingQty + row.billingPendingQty),
  }), {
    receivedQty: 0,
    processedQty: 0,
    dispatchedQty: 0,
    invoicedQty: 0,
    processingPendingQty: 0,
    inwardPendingQty: 0,
    outwardPendingQty: 0,
    billingPendingQty: 0,
  });

  const jobcards = snapshot.jobcards.map((jobcard) => ({
    id: jobcard.id,
    number: jobcard.number,
    inwardMovementId: jobcard.inwardMovementId ?? null,
    quantityPendingQty: jobcardQuantityPending(jobcard),
    operationsPending: jobcardOperationsPending(jobcard),
    pending: jobcardIsPending(jobcard),
    status: jobcard.status === "CANCELLED" ? "CANCELLED" : jobcardIsPending(jobcard) ? "PENDING" : "COMPLETED",
  }));
  const allInwardClosed = rows.length > 0 && rows.every((row) => row.status === "COMPLETED");
  const allJobcardsClosed = snapshot.jobcards.length > 0 && jobcards.every((jobcard) => !jobcard.pending);
  const transactionStatus = snapshot.cancelledAt
    ? "CANCELLED"
    : allInwardClosed && allJobcardsClosed
      ? "COMPLETED"
      : "OPEN";

  const issuedInvoices = snapshot.invoices.filter((invoice) => validInvoiceStatuses.has(invoice.status));
  const draftInvoices = snapshot.invoices.filter((invoice) => invoice.status === "DRAFT");
  const billingStatus = issuedInvoices.length === 0
    ? draftInvoices.length > 0 ? "DRAFT" : totals.dispatchedQty > 0 ? "UNBILLED" : "NOT_STARTED"
    : totals.billingPendingQty > QTY_EPSILON || draftInvoices.length > 0
      ? "PARTIALLY_BILLED"
      : "BILLED";

  // Referencing the map here would hide broken links silently; expose them so
  // reports can show a data-quality warning instead of closing a balance.
  const unlinkedDispatchIds = snapshot.dispatches
    .filter((dispatch) => validDispatchStatuses.has(dispatch.status))
    .filter((dispatch) => dispatch.jobcardId == null || !jobcardById.has(dispatch.jobcardId))
    .map((dispatch) => dispatch.id);

  return { rows, totals, jobcards, transactionStatus, billingStatus, unlinkedDispatchIds };
}
