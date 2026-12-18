import type { Prisma } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, ok, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { can } from "@/lib/permissions";
import { jobcardWhereForUser } from "@/lib/scoping";
import { computeJobworkTransactionPending, QTY_EPSILON, type JobworkTransactionSnapshot } from "@/lib/jobworkTransaction";
import { r3 } from "./helpers";
import { materialIdentityMatches } from "@/lib/materialIdentity";
import { DISPATCHABLE_INVOICE_STATUSES } from "@/lib/invoice";

const PARTY_SELECT = { id: true, code: true, name: true, gstin: true, stateCode: true, addressLine: true, city: true, pincode: true } as const;

export const JOBWORK_TRANSACTION_INCLUDE = {
  inwardParty: { select: PARTY_SELECT },
  outwardParty: { select: PARTY_SELECT },
  billToParty: { select: PARTY_SELECT },
  originalBillToParty: { select: PARTY_SELECT },
  inwardMovements: { orderBy: { id: "asc" }, include: { item: { select: { id: true, code: true, name: true } }, party: { select: PARTY_SELECT } } },
  jobcards: {
    orderBy: { id: "asc" },
    include: {
      party: { select: PARTY_SELECT },
      item: { select: { id: true, code: true, name: true } },
      inwardMovement: true,
      operations: { orderBy: { sequence: "asc" }, include: { assignees: { select: { id: true, status: true } } } },
    },
  },
  dispatches: { orderBy: { id: "asc" }, include: { party: { select: PARTY_SELECT }, jobcard: { select: { id: true, number: true, inwardMovementId: true } }, lines: true } },
  invoices: { orderBy: { id: "asc" }, include: { party: { select: PARTY_SELECT }, jobcard: { select: { id: true, number: true, inwardMovementId: true } }, billToShift: true, lines: true } },
  billToShifts: {
    orderBy: { createdAt: "desc" },
    include: {
      fromParty: { select: PARTY_SELECT },
      toParty: { select: PARTY_SELECT },
      requestedBy: { select: { id: true, name: true, email: true } },
      confirmedBy: { select: { id: true, name: true, email: true } },
    },
  },
} satisfies Prisma.JobworkTransactionInclude;

export type JobworkTransactionRecord = Prisma.JobworkTransactionGetPayload<{ include: typeof JOBWORK_TRANSACTION_INCLUDE }>;

export function transactionSnapshot(row: JobworkTransactionRecord): JobworkTransactionSnapshot {
  return {
    cancelledAt: row.cancelledAt,
    inwardMovements: row.inwardMovements.map((movement) => ({
      id: movement.id,
      kind: movement.kind,
      qty: Number(movement.qty),
      itemId: movement.itemId,
      itemDescription: movement.itemDescription,
      uom: movement.uom,
      lotBatchNo: movement.lotBatchNo,
    })),
    jobcards: row.jobcards.map((jobcard) => ({
      id: jobcard.id,
      number: jobcard.number,
      status: jobcard.status,
      workStatus: jobcard.workStatus,
      qtyOrdered: Number(jobcard.qtyOrdered),
      qtyProduced: Number(jobcard.qtyProduced),
      inwardMovementId: jobcard.inwardMovementId,
      itemId: jobcard.itemId,
      lotBatchNo: jobcard.lotBatchNo,
      operations: jobcard.operations.map((operation) => ({ status: operation.status })),
      operationTasks: jobcard.operations.flatMap((operation) => operation.assignees.map((task) => ({ status: task.status }))),
    })),
    dispatches: row.dispatches.map((dispatch) => ({
      id: dispatch.id,
      number: dispatch.number,
      status: dispatch.status,
      jobcardId: dispatch.jobcardId,
      lines: dispatch.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })),
    })),
    invoices: row.invoices.map((invoice) => ({
      id: invoice.id,
      number: invoice.number,
      status: invoice.status,
      partyId: invoice.partyId,
      jobcardId: invoice.jobcardId,
      lines: invoice.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })),
    })),
  };
}

export function withTransactionPending(row: JobworkTransactionRecord) {
  return { ...row, pending: computeJobworkTransactionPending(transactionSnapshot(row)) };
}

export async function findJobworkTransaction(id: number, db: DbClient = prisma) {
  return db.jobworkTransaction.findUnique({ where: { id }, include: JOBWORK_TRANSACTION_INCLUDE });
}

async function activeTransaction(id: number, db: DbClient) {
  const transaction = await db.jobworkTransaction.findUnique({ where: { id } });
  if (!transaction) throw new HttpError("Jobwork transaction not found", 404);
  if (transaction.cancelledAt) throw new HttpError("This jobwork transaction is cancelled", 409);
  return transaction;
}

async function activeParty(id: number, db: DbClient, label: string) {
  const party = await db.party.findFirst({ where: { id, isActive: true, type: { in: ["CUSTOMER", "BOTH"] } } });
  if (!party) throw new HttpError(`${label} must be an active customer party`, 422);
  return party;
}

export async function createJobworkTransaction(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const inwardPartyId = posInt(body.inwardPartyId);
  const outwardPartyId = posInt(body.outwardPartyId);
  const billToPartyId = posInt(body.billToPartyId);
  if (!inwardPartyId || !outwardPartyId || !billToPartyId) {
    return bad("Inward Party, Outward Party and Bill To Party are required");
  }
  const row = await prisma.$transaction(async (tx) => {
    await Promise.all([
      activeParty(inwardPartyId, tx, "Inward Party"),
      activeParty(outwardPartyId, tx, "Outward Party"),
      activeParty(billToPartyId, tx, "Bill To Party"),
    ]);
    const created = await tx.jobworkTransaction.create({
      data: {
        number: await nextNumber("JTX", tx),
        date: dateOf(body.date),
        inwardPartyId,
        outwardPartyId,
        billToPartyId,
        originalBillToPartyId: billToPartyId,
        notes: optionalStr(body.notes),
      },
    });
    await audit(user.email, "CREATE", "JobworkTransaction", created.id, tx);
    return created;
  });
  return ok({ id: row.id, number: row.number }, 201);
}

export async function listJobworkTransactions(user: SessionUser): Promise<Response> {
  const where: Prisma.JobworkTransactionWhereInput = ["PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR"].includes(user.role)
    ? { jobcards: { some: await jobcardWhereForUser(user) } }
    : {};
  const rows = await prisma.jobworkTransaction.findMany({
    where,
    orderBy: { date: "desc" },
    include: JOBWORK_TRANSACTION_INCLUDE,
  });
  return ok(rows.map(withTransactionPending));
}

export async function getJobworkTransaction(id: number, user: SessionUser): Promise<Response> {
  const row = await findJobworkTransaction(id);
  if (!row) return bad("Jobwork transaction not found", 404);
  if (["PROJECT_ENGINEER", "DEPARTMENT_HEAD", "OPERATOR"].includes(user.role)) {
    const scope = await jobcardWhereForUser(user);
    const allowed = await prisma.jobcard.count({ where: { AND: [scope, { transactionId: id }] } });
    if (!allowed) return bad("This transaction is not assigned to you", 403);
  }
  return ok(withTransactionPending(row));
}

/** Resolve and validate the explicit Inward ID + transaction link for a Jobcard. */
export async function resolveJobcardTransactionLink(
  db: DbClient,
  input: { transactionId?: number | null; inwardMovementId?: number | null; partyId?: number | null; itemId?: number | null; itemDescription?: string | null; uom?: string | null; lotBatchNo?: string | null; qtyOrdered: number; excludeJobcardId?: number },
) {
  const transactionId = posInt(input.transactionId);
  const inwardMovementId = posInt(input.inwardMovementId);
  if (!transactionId && !inwardMovementId) return null;
  if (!transactionId || !inwardMovementId) {
    throw new HttpError("Linked Jobcards require both transactionId and inwardMovementId", 422);
  }
  const inward = await db.customerMaterialMovement.findUnique({
    where: { id: inwardMovementId },
    include: { transaction: true },
  });
  if (!inward || inward.kind !== "IN") throw new HttpError("Select a valid IN customer-material row as the inward entry", 422);
  if (!inward.transaction || inward.transactionId !== transactionId) {
    throw new HttpError("The Inward ID does not belong to the selected transaction", 422);
  }
  const transaction = await activeTransaction(transactionId, db);
  if (inward.partyId !== transaction.inwardPartyId) {
    throw new HttpError("The Inward ID belongs to a different Inward Party", 422);
  }
  if (input.partyId && input.partyId !== transaction.inwardPartyId) {
    throw new HttpError(`Linked Jobcard party must remain the original Inward Party (${transaction.inwardPartyId})`, 422);
  }
  const requestedDescription = optionalStr(input.itemDescription) ?? inward.itemDescription;
  const requestedUom = optionalStr(input.uom) ?? inward.uom;
  const requestedLot = optionalStr(input.lotBatchNo);
  if (!materialIdentityMatches(
    { itemId: input.itemId, itemDescription: requestedDescription, uom: requestedUom, lotBatchNo: requestedLot },
    inward,
  )) {
    throw new HttpError("Jobcard Material ID, normalized description/UoM or Lot/Batch does not match the Inward ID", 422);
  }
  const allocated = await db.jobcard.findMany({
    where: { inwardMovementId, status: { not: "CANCELLED" }, ...(input.excludeJobcardId ? { id: { not: input.excludeJobcardId } } : {}) },
    select: { qtyOrdered: true },
  });
  const alreadyAllocated = allocated.reduce((total, jobcard) => total + Number(jobcard.qtyOrdered), 0);
  if (input.qtyOrdered > Number(inward.qty) - alreadyAllocated + QTY_EPSILON) {
    throw new HttpError(`Jobcard quantity exceeds Inward ID ${inward.id}: received ${Number(inward.qty)}, already allocated ${r3(alreadyAllocated)}, requested ${input.qtyOrdered}`, 422);
  }
  return {
    transaction,
    inward,
    transactionId,
    inwardMovementId,
    partyId: transaction.inwardPartyId,
    itemId: input.itemId ?? inward.itemId,
    lotBatchNo: requestedLot ?? inward.lotBatchNo,
  };
}

async function linkedJobcard(db: DbClient, jobcardId: number, transactionId?: number | null) {
  const jobcard = await db.jobcard.findUnique({
    where: { id: jobcardId },
    include: { inwardMovement: true, transaction: true },
  });
  if (!jobcard || !jobcard.transaction || !jobcard.inwardMovement || jobcard.inwardMovement.kind !== "IN") {
    throw new HttpError("Linked Outward/Billing documents require a Jobcard with an explicit Inward ID and transaction", 422);
  }
  if (jobcard.status === "CANCELLED") throw new HttpError("Linked Outward/Billing documents cannot use a cancelled Jobcard", 409);
  if (transactionId && jobcard.transactionId !== transactionId) {
    throw new HttpError("The Jobcard does not belong to the selected transaction", 422);
  }
  if (jobcard.transaction.cancelledAt) throw new HttpError("This jobwork transaction is cancelled", 409);
  if (jobcard.inwardMovement.transactionId !== jobcard.transactionId) {
    throw new HttpError("Jobcard Inward ID and transaction links are inconsistent", 409);
  }
  return jobcard;
}

function assertLineMaterial(jobcard: { itemId: number | null; inwardMovement: { itemId: number | null } | null }, lines: { itemId: number }[]) {
  const materialId = jobcard.itemId ?? jobcard.inwardMovement?.itemId ?? null;
  // Dispatch/invoice lines persist an Item ID, so a linked document cannot
  // safely fall back to a free-text description when neither parent has one.
  // Fail closed instead of allowing an unrelated material to bypass the link.
  if (!materialId) {
    throw new HttpError("Linked Outward/Billing documents require a Material ID on the Inward ID or Jobcard", 422);
  }
  if (lines.some((line) => line.itemId !== materialId)) {
    throw new HttpError(`Every linked line must use Material ID ${materialId} from the Inward/Jobcard link`, 422);
  }
}

export async function resolveDispatchTransactionLink(
  db: DbClient,
  input: { transactionId?: number | null; jobcardId?: number | null; inwardMovementId?: number | null; partyId: number; lines: { itemId: number; qty: number }[]; excludeDispatchId?: number },
) {
  const transactionId = posInt(input.transactionId);
  const jobcardId = posInt(input.jobcardId);
  const inwardMovementId = posInt(input.inwardMovementId);
  if (!transactionId && !jobcardId && !inwardMovementId) return null;
  if (!transactionId || !jobcardId) throw new HttpError("Linked Dispatch requires both transactionId and jobcardId", 422);
  const jobcard = await linkedJobcard(db, jobcardId, transactionId);
  if (inwardMovementId && jobcard.inwardMovementId !== inwardMovementId) {
    throw new HttpError("Dispatch Inward ID does not match the linked Jobcard", 422);
  }
  const transaction = jobcard.transaction!;
  if (input.partyId !== transaction.outwardPartyId) {
    throw new HttpError(`Dispatch party must be the transaction Outward Party (${transaction.outwardPartyId}), not the Inward or Bill To Party`, 422);
  }
  assertLineMaterial(jobcard, input.lines);
  const prior = await db.dispatchChallan.findMany({
    where: { jobcardId, status: { not: "CANCELLED" }, ...(input.excludeDispatchId ? { id: { not: input.excludeDispatchId } } : {}) },
    include: { lines: true },
  });
  const already = prior.flatMap((dispatch) => dispatch.lines).reduce((total, line) => total + Number(line.qty), 0);
  const requested = input.lines.reduce((total, line) => total + line.qty, 0);
  if (requested + already > Number(jobcard.qtyOrdered) + QTY_EPSILON) {
    throw new HttpError(`Outward quantity exceeds Jobcard ${jobcard.number}: ordered ${Number(jobcard.qtyOrdered)}, already linked ${r3(already)}, requested ${r3(requested)}`, 422);
  }
  return { transaction, jobcard, transactionId, jobcardId };
}

export async function resolveInvoiceTransactionLink(
  db: DbClient,
  input: { transactionId?: number | null; jobcardId?: number | null; inwardMovementId?: number | null; partyId: number; lines: { itemId: number; qty: number }[]; excludeInvoiceId?: number },
) {
  const transactionId = posInt(input.transactionId);
  const jobcardId = posInt(input.jobcardId);
  const inwardMovementId = posInt(input.inwardMovementId);
  if (!transactionId && !jobcardId && !inwardMovementId) return null;
  if (!transactionId || !jobcardId) throw new HttpError("Linked Invoice requires both transactionId and jobcardId", 422);
  const jobcard = await linkedJobcard(db, jobcardId, transactionId);
  if (inwardMovementId && jobcard.inwardMovementId !== inwardMovementId) {
    throw new HttpError("Invoice Inward ID does not match the linked Jobcard", 422);
  }
  const transaction = jobcard.transaction!;
  if (input.partyId !== transaction.billToPartyId) {
    throw new HttpError(`Invoice party must be the latest confirmed Bill To Party (${transaction.billToPartyId}). Request and confirm a Bill To shift first.`, 409);
  }
  assertLineMaterial(jobcard, input.lines);
  const prior = await db.salesInvoice.findMany({
    where: { jobcardId, status: { not: "CANCELLED" }, ...(input.excludeInvoiceId ? { id: { not: input.excludeInvoiceId } } : {}) },
    include: { lines: true },
  });
  const already = prior.flatMap((invoice) => invoice.lines).reduce((total, line) => total + Number(line.qty), 0);
  const requested = input.lines.reduce((total, line) => total + line.qty, 0);
  if (requested + already > Number(jobcard.qtyOrdered) + QTY_EPSILON) {
    throw new HttpError(`Billing quantity exceeds Jobcard ${jobcard.number}: ordered ${Number(jobcard.qtyOrdered)}, already linked ${r3(already)}, requested ${r3(requested)}`, 422);
  }
  const latestShift = await db.billToShift.findFirst({
    where: { transactionId, status: "CONFIRMED", toPartyId: input.partyId },
    orderBy: { confirmedAt: "desc" },
    select: { id: true },
  });
  return { transaction, jobcard, transactionId, jobcardId, billToShiftId: latestShift?.id ?? null };
}

export async function assertInvoiceBillToCurrent(db: DbClient, invoiceId: number) {
  const invoice = await db.salesInvoice.findUnique({ where: { id: invoiceId }, include: { transaction: true, jobcard: true, lines: true } });
  if (!invoice) throw new HttpError("Invoice not found", 404);
  if (!invoice.transactionId) return invoice;
  if (!invoice.transaction || invoice.partyId !== invoice.transaction.billToPartyId) {
    throw new HttpError("Bill To changed after this draft was created. Keep this draft unchanged and create a new invoice using the latest confirmed Bill To Party.", 409);
  }
  if (invoice.jobcardId && invoice.jobcard?.transactionId !== invoice.transactionId) {
    throw new HttpError("Invoice Jobcard and transaction links are inconsistent", 409);
  }
  return invoice;
}

export async function runJobworkTransactionAction(id: number, action: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  if (!can(user.role, "jobwork-transactions", "write")) return bad("Your role cannot change jobwork transactions", 403);
  if (action === "shift-request") {
    const toPartyId = posInt(body.toPartyId);
    const reason = optionalStr(body.reason);
    if (!toPartyId || !reason) return bad("New Bill To Party and Shift Reason are required");
    const shift = await prisma.$transaction(async (tx) => {
      const transaction = await activeTransaction(id, tx);
      await activeParty(toPartyId, tx, "New Bill To Party");
      if (toPartyId === transaction.billToPartyId) throw new HttpError("The selected party is already the current Bill To Party", 422);
      const pending = await tx.billToShift.findFirst({ where: { transactionId: id, status: "PENDING" }, select: { id: true } });
      if (pending) throw new HttpError(`Bill To shift #${pending.id} is already awaiting confirmation`, 409);
      const created = await tx.billToShift.create({
        data: { transactionId: id, fromPartyId: transaction.billToPartyId, toPartyId, reason, requestedById: user.id },
      });
      await audit(user.email, "REQUEST_BILL_TO_SHIFT", "JobworkTransaction", id, tx);
      return created;
    });
    return ok({ id: shift.id, status: shift.status }, 201);
  }
  if (action === "shift-confirm") {
    if (!isManager(user)) return bad("Only Admin or Manager can confirm a Bill To shift", 403);
    const shiftId = posInt(body.shiftId);
    if (!shiftId) return bad("shiftId is required");
    await prisma.$transaction(async (tx) => {
      const transaction = await activeTransaction(id, tx);
      const shift = await tx.billToShift.findUnique({ where: { id: shiftId } });
      if (!shift || shift.transactionId !== id) throw new HttpError("Bill To shift not found", 404);
      if (shift.status !== "PENDING") throw new HttpError(`Only a pending shift can be confirmed (current: ${shift.status})`, 409);
      if (shift.fromPartyId !== transaction.billToPartyId) throw new HttpError("Bill To changed after this request; cancel it and raise a new shift", 409);
      await activeParty(shift.toPartyId, tx, "New Bill To Party");
      const claim = await tx.billToShift.updateMany({ where: { id: shiftId, status: "PENDING" }, data: { status: "CONFIRMED", confirmedById: user.id, confirmedAt: new Date() } });
      if (claim.count !== 1) throw new HttpError("Bill To shift changed concurrently", 409);
      // Existing invoices are deliberately not updated. Their party, tax and
      // journals remain immutable; only future invoice creation reads this value.
      await tx.jobworkTransaction.update({ where: { id }, data: { billToPartyId: shift.toPartyId } });
      await audit(user.email, "CONFIRM_BILL_TO_SHIFT", "JobworkTransaction", id, tx);
    });
    return ok({ id: shiftId, status: "CONFIRMED" });
  }
  if (action === "shift-cancel") {
    const shiftId = posInt(body.shiftId);
    if (!shiftId) return bad("shiftId is required");
    await prisma.$transaction(async (tx) => {
      await activeTransaction(id, tx);
      const shift = await tx.billToShift.findUnique({ where: { id: shiftId } });
      if (!shift || shift.transactionId !== id) throw new HttpError("Bill To shift not found", 404);
      if (shift.status !== "PENDING") throw new HttpError("Confirmed shifts are immutable history; raise a reverse shift instead", 409);
      const claim = await tx.billToShift.updateMany({
        where: { id: shiftId, status: "PENDING" },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancellationReason: optionalStr(body.reason) ?? "Cancelled by requester" },
      });
      if (claim.count !== 1) throw new HttpError("Bill To shift changed concurrently", 409);
      await audit(user.email, "CANCEL_BILL_TO_SHIFT", "JobworkTransaction", id, tx);
    });
    return ok({ id: shiftId, status: "CANCELLED" });
  }
  if (action === "cancel") {
    if (!isManager(user)) return bad("Only Admin or Manager can cancel a transaction", 403);
    const reason = optionalStr(body.reason);
    if (!reason) return bad("Cancellation reason is required");
    await prisma.$transaction(async (tx) => {
      const transaction = await tx.jobworkTransaction.findUnique({ where: { id }, include: { invoices: { where: { status: { not: "CANCELLED" } }, select: { id: true, status: true } }, dispatches: { where: { status: { in: ["DISPATCHED", "DELIVERED"] } }, select: { id: true } } } });
      if (!transaction) throw new HttpError("Jobwork transaction not found", 404);
      if (transaction.cancelledAt) throw new HttpError("Transaction is already cancelled", 409);
      if (transaction.invoices.some((invoice) => DISPATCHABLE_INVOICE_STATUSES.includes(invoice.status)) || transaction.dispatches.length) {
        throw new HttpError("Cancel/amend finalized invoices and dispatches through their own workflows before cancelling this transaction", 409);
      }
      await tx.jobworkTransaction.update({ where: { id }, data: { cancelledAt: new Date(), cancellationReason: reason } });
      await audit(user.email, "CANCEL", "JobworkTransaction", id, tx);
    });
    return ok({ id, status: "CANCELLED" });
  }
  return bad(`Unknown jobwork transaction action: ${action}`, 404);
}
