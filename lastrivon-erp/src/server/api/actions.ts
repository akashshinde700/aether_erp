import type { JobcardStatus, Prisma, QcResult, WorkStatus } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, num, ok, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { companyStateCode } from "@/lib/tax";
import { postMovement } from "@/lib/stock";
import {
  ACC,
  autoJournalGrn,
  autoJournalInvoice,
  autoJournalPayment,
  autoJournalStockValue,
  itemValuationRate,
  postJournal,
} from "@/lib/journal";
import { notifyRoles, notifyUsers } from "@/lib/notify";
import { validateChecklistPayload } from "@/lib/checklist";
import { hsnApproverGate, hsnApproverIds, issueSlipWhereForUser, jobcardAccessError, jobcardWriteAccessError } from "@/lib/scoping";
import {
  hsnCodeSchema,
  operationStatusSchema,
  paymentModeSchema,
  qcVerdictSchema,
} from "@/lib/validation";
import { assignmentReopen, assignmentReview, assignmentTransition } from "./assignments";
import { operationTaskAction } from "./operationTasks";
import { changeOperationStatus } from "./operationEntries";
import { completeProductionBatch, reworkProductionBatch } from "./productionFlow";
import { applyVendorGrnLineAcceptance, disposeVendorRejection, issueVendorWorkOrder, submitVendorWorkOrder } from "./vendorFlow";
import { returnJobworkLotsTx } from "./lots";
import { assertInvoiceBillToCurrent, resolveDispatchTransactionLink, resolveInvoiceTransactionLink } from "./jobworkTransactions";
import { qualityAccessError } from "./qualitySource";
import { acceptGrn, recordQualityResult, rejectGrn } from "./grnFlow";
import { assertJobcardReady, jobcardStakeholderIds, revertJobcard } from "./ext/jobcards";
import { assertWorkOrderReleased, jobcardStatusHook } from "./workOrders";
import { cancelDispatch, dispatchChallan } from "./fulfilment";
import { issueInvoice } from "./dispatchBilling";
import { cancelInvoice, markIrnCancelled, recordInvoiceIrn } from "./invoiceCompliance";
import { updateDispatchTransport } from "./dispatchTransport";
import { processPurchaseReturn, processSalesReturn } from "./returns";
import { approvePurchaseOrder, rejectPurchaseOrder, submitPurchaseOrder } from "./purchaseFlow";
import { confirmSalesOrder, convertQuotation } from "./salesFlow";
import { postStockEntry } from "./stockEntryFlow";
import { cancelVendorBill, postVendorBill } from "./apMatch";
import { consumeIssueSlip } from "./issueSlipFlow";
import { assertActionBooksOpen } from "./booksGuard";
import { DISPATCHABLE_INVOICE_STATUSES, invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";
import { OPEN_VENDOR_BILL_STATUSES, vendorBillOutstanding } from "@/lib/vendorBill";
import { businessDay } from "@/lib/format";
import { isJobworkLineComplete } from "@/lib/jobworkQuantities";
import { closeRequirementsForJobcard } from "@/lib/materialRequirements";
import { RES_REF, releaseFor } from "@/lib/reservations";
import {
  createNoteRecord,
  dispatchWarehouseForItemType,
  distributeAcrossLines,
  itemGstMap,
  r2,
  r3,
  recalcInvoiceStatus,
  recalcVendorBillStatus,
  requireWarehouse,
  sumQtyByItem,
  syncBackOrdersForDispatch,
} from "./helpers";

function recordField(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = body[key];
  return isRecord(v) ? v : {};
}

// Round 3 · B3 apMatch: grnAcceptedValues moved to ./apMatch with the vendor-bill post/cancel flow.

export async function runOperationStatus(
  jcId: number,
  opId: number,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  const parsedStatus = operationStatusSchema.safeParse(body.status);
  if (!parsedStatus.success) {
    return bad("Status must be NOT_STARTED, IN_PROGRESS, COMPLETED, or SKIPPED");
  }
  // Round 3 · B7 opExecution: the round-1 rules plus the sequence gate, the reset guard, qtyIn,
  // default entry, in-process QC and project start live in ./operationEntries.
  return changeOperationStatus(jcId, opId, parsedStatus.data, body, user);
}

export async function runAction(
  resource: string,
  id: number,
  action: string,
  extraSegment: string | undefined,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  if (resource === "operations" && action === "status") {
    const opId = posInt(extraSegment);
    if (!opId) return bad("Invalid operation id");
    return runOperationStatus(id, opId, body, user);
  }

  // Round 3 · B10: 409 before any work when a posting / cancel action would post inside locked books.
  await assertActionBooksOpen(resource, id, action, body);

  switch (`${resource}/${action}`) {
    case "quotations/convert":
      // Round 3 · B5 salesGates: expiry / revision / approval-policy checks, credit limit, salesperson
      // and customer PO carried to the order, optional auto project (logic in ./salesFlow).
      return convertQuotation(id, body, user);

    case "sales-orders/confirm":
      // Round 3 · B5 salesGates: credit limit with the CREDIT_OVERRIDE reason, optional auto project.
      return confirmSalesOrder(id, body, user);

    case "sales-orders/process": {
      const claim = await prisma.salesOrder.updateMany({
        where: { id, status: "CONFIRMED" },
        data: { status: "PROCESSING" },
      });
      if (claim.count !== 1) {
        const exists = await prisma.salesOrder.findUnique({ where: { id }, select: { status: true } });
        if (!exists) return bad("Sales order not found", 404);
        return bad(`Cannot move a ${exists.status} sales order to processing`, 409);
      }
      await audit(user.email, "PROCESS", "SalesOrder", id);
      return ok({ id });
    }

    case "invoices/issue":
      // Round 3 · B9b invoiceFromDispatch: the issue rules plus the dispatch-line claims, the challan
      // link and the sales-order completion rule live in ./dispatchBilling.
      return issueInvoice(id, user);

    // Round 6 · sales documents: cancel (guards, journal reversal, dispatch-claim release) and the
    // e-invoice IRN record live in ./invoiceCompliance.
    case "invoices/cancel":
      return cancelInvoice(id, body, user);

    case "invoices/irn":
      return recordInvoiceIrn(id, body, user);

    case "invoices/irn-cancel":
      return markIrnCancelled(id, body, user);

    case "invoices/payments": {
      const amount = r2(num(body.amount));
      if (amount <= 0) return bad("Payment amount must be greater than 0");
      const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "BANK");
      if (!modeParsed.success) return bad("Invalid payment mode");
      const mode = modeParsed.data;
      const payDate = dateOf(body.date);

      const pay = await prisma.$transaction(async (tx) => {
        const inv = await tx.salesInvoice.findUnique({ where: { id } });
        if (!inv) throw new HttpError("Invoice not found", 404);
        if (!OPEN_INVOICE_STATUSES.includes(inv.status)) {
          throw new HttpError("Invoice is not payable", 409);
        }
        const outstanding = invoiceOutstanding(inv);
        if (amount > outstanding + 0.01) {
          throw new HttpError(`Payment exceeds outstanding balance (${outstanding.toFixed(2)})`, 400);
        }
        const lock = await tx.salesInvoice.updateMany({
          where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned },
          data: { amountPaid: r2(Number(inv.amountPaid) + amount) },
        });
        if (lock.count !== 1) throw new HttpError("Invoice changed concurrently; refresh and retry", 409);
        const number = await nextNumber("PAY", tx);
        const created = await tx.payment.create({
          data: {
            number,
            date: payDate,
            direction: "RECEIPT",
            partyId: inv.partyId,
            invoiceId: inv.id,
            amount,
            mode,
            reference: optionalStr(body.reference),
            notes: optionalStr(body.notes),
          },
        });
        await tx.invoicePayment.create({
          data: { invoiceId: inv.id, date: payDate, amount, mode, reference: optionalStr(body.reference) },
        });
        await autoJournalPayment({ number, date: payDate, direction: "RECEIPT", amount, mode }, tx);
        await recalcInvoiceStatus(inv.id, tx);
        await audit(user.email, "PAYMENT", "SalesInvoice", inv.id, tx);
        return created;
      });
      return ok({ id: pay.id });
    }

    case "dispatch/dispatch":
      // Round 3 · B9a dispatchFulfilment: inspection gate, line warehouses, ATP + SALES_ORDER
      // reservation consumption, SO line links and recomputeSalesOrderStatus live in ./fulfilment.
      return dispatchChallan(id, user);

    case "dispatch/deliver": {
      const claim = await prisma.dispatchChallan.updateMany({
        where: { id, status: "DISPATCHED" },
        data: { status: "DELIVERED", deliveredAt: new Date() },
      });
      if (claim.count !== 1) {
        const dc = await prisma.dispatchChallan.findUnique({ where: { id }, select: { status: true } });
        if (!dc) return bad("Dispatch challan not found", 404);
        return bad(`Cannot mark a ${dc.status} challan as delivered`, 409);
      }
      await audit(user.email, "DELIVER", "DispatchChallan", id);
      return ok({ id });
    }

    case "dispatch/cancel":
      // Round 3 · B9a dispatchFulfilment: invoiced guard, lot give-back after the stock reversal,
      // SO line links and recomputeSalesOrderStatus live in ./fulfilment.
      return cancelDispatch(id, body, user);

    case "dispatch/transport":
      // Round 6: transporter, LR no. / date and the ship-to address (./dispatchTransport).
      return updateDispatchTransport(id, body, user);

    case "sales-returns/process":
      return processSalesReturn(id, user);

    // Round 3 · B1: APPROVE_PO grant + limit, maker-checker and reject reason live in purchaseFlow.ts.
    case "purchase-orders/submit":
      return submitPurchaseOrder(id, user);

    case "purchase-orders/approve":
      return approvePurchaseOrder(id, user);

    case "purchase-orders/reject":
      return rejectPurchaseOrder(id, body, user);

    case "grn/accept":
      // Round 3 · B2: inward QC gate, receipt tolerance, line stores and QC dispositions (grnFlow.ts).
      return acceptGrn(id, body, user);

    case "grn/reject":
      return rejectGrn(id, body, user);

    case "purchase-returns/process":
      return processPurchaseReturn(id, user);

    case "journals/post": {
      await prisma.$transaction(async (tx) => {
        const je = await tx.journalEntry.findUnique({ where: { id }, include: { lines: true } });
        if (!je) throw new HttpError("Journal entry not found", 404);
        if (je.status !== "DRAFT") throw new HttpError("Already posted or cancelled", 409);
        if (je.lines.length < 2) throw new HttpError("Journal entry needs at least two lines", 422);

        const postableIds = [...new Set(je.lines.map((l) => l.accountId))];
        const accs = await tx.account.findMany({
          where: { id: { in: postableIds } },
          select: { code: true, name: true, isGroup: true, isActive: true },
        });
        const badAcc = accs.find((a) => a.isGroup || !a.isActive);
        if (badAcc) {
          throw new HttpError(`Account ${badAcc.code} ${badAcc.name} is a group/heading or inactive account — post to a leaf account instead`, 422);
        }
        if (accs.length !== postableIds.length) throw new HttpError("One of the accounts does not exist", 422);
        const mixedLine = je.lines.find((l) => Number(l.debit) > 0 && Number(l.credit) > 0);
        if (mixedLine) {
          throw new HttpError(`Journal line ${mixedLine.id} has both a debit and a credit; split it into separate lines`, 422);
        }
        if (je.lines.some((l) => Number(l.debit) < 0 || Number(l.credit) < 0)) {
          throw new HttpError("Journal debit/credit amounts must be non-negative", 422);
        }

        const td = r2(je.lines.reduce((s, l) => s + Number(l.debit), 0));
        const tc = r2(je.lines.reduce((s, l) => s + Number(l.credit), 0));
        if (td <= 0 || Math.abs(td - tc) > 0.01) {
          throw new HttpError(`Journal is not balanced: Dr ${td.toFixed(2)} vs Cr ${tc.toFixed(2)}`, 400);
        }
        const claim = await tx.journalEntry.updateMany({
          where: { id, status: "DRAFT" },
          data: { status: "POSTED", totalDebit: td, totalCredit: tc },
        });
        if (claim.count !== 1) throw new HttpError("Journal already posted", 409);
        await audit(user.email, "POST", "JournalEntry", id, tx);
      });
      return ok({ id });
    }

    case "stock-entries/post":
      // Round 3 · B4: approval gate, postedRate and the shared posting code live in stockEntryFlow.ts.
      return postStockEntry(id, user);

    case "production/complete":
      return completeProductionBatch(id, body, user);
    case "production/rework":
      return reworkProductionBatch(id, body, user);
    case "vendor-work-orders/issue":
      return issueVendorWorkOrder(id, body, user);
    case "vendor-work-orders/submit":
      return submitVendorWorkOrder(id, user);
    case "vendor-rejections/dispose":
      return disposeVendorRejection(id, body, user);

    case "quality/result":
      // Round 3 · B2: legacy checks unchanged (+ lot release on PASS); gate checks sign off and post their disposition.
      return recordQualityResult(id, body, user);

    case "jobwork/receive": {
      const recMap = recordField(body, "received");
      const usedMap = recordField(body, "used");
      const rejMap = recordField(body, "rejected");
      const retMap = recordField(body, "returned");
      const locMap = recordField(body, "rejectLocation");

      const noteNo = await prisma.$transaction(async (tx) => {
        const jw = await tx.jobworkChallan.findUnique({
          where: { id },
          include: { party: true, lines: { include: { item: true } } },
        });
        if (!jw) throw new HttpError("Jobwork challan not found", 404);
        if (jw.vendorWorkOrderId) {
          throw new HttpError("This challan is linked to a vendor work order; receive it through its delivery challan and GRN to prevent double stock posting", 409);
        }
        if (jw.status === "RECEIVED" || jw.status === "CANCELLED") {
          throw new HttpError("Challan already closed", 409);
        }
        // Goods come back to the store they left from (older challans have none: WH-MAIN).
        const wh = jw.warehouseId
          ? await tx.warehouse.findUniqueOrThrow({ where: { id: jw.warehouseId } })
          : await requireWarehouse("WH-MAIN", tx);

        for (const l of jw.lines) {
          const good = r3(num(recMap[String(l.id)]));
          const used = r3(num(usedMap[String(l.id)]));
          const rejected = r3(num(rejMap[String(l.id)]));
          const returned = r3(num(retMap[String(l.id)]));
          const rejectLocation = optionalStr(locMap[String(l.id)]) ?? "";
          if (good < 0 || used < 0 || rejected < 0 || returned < 0) {
            throw new HttpError(`Line ${l.item.code}: quantities cannot be negative`, 422);
          }
          const totalRejected = r3(Number(l.qtyRejected) + rejected);
          const totalReturned = r3(Number(l.qtyReturned) + returned);
          const accounted = r3(Number(l.qtyReceived) + good + Number(l.qtyUsed) + used + totalRejected);
          if (accounted > Number(l.qtySent) + 0.001) {
            throw new HttpError(`Line ${l.item.code}: good + used + rejected (${accounted}) exceeds sent (${l.qtySent}); returned is a subset of rejected, not an extra quantity`, 422);
          }
          if (totalReturned > totalRejected + 0.001) {
            throw new HttpError(`Line ${l.item.code}: rejected returned (${totalReturned}) cannot exceed total rejected (${totalRejected})`, 422);
          }
          if (good > 0) {
            await postMovement(
              { itemId: l.itemId, warehouseId: wh.id, date: businessDay(), refType: "JOBWORK_IN", refId: jw.id, refNo: jw.number, qtyIn: good },
              tx,
            );
            // Good pieces go back into the lots they left from on this challan (the rest stays
            // outside lots); used, rejected and returned-rejected quantity moves no lot.
            await returnJobworkLotsTx(tx, {
              itemId: l.itemId, warehouseId: wh.id, date: businessDay(), qty: good,
              drawRefIds: [jw.id], returnRefType: "JOBWORK_IN", returnRefIds: [jw.id], refId: jw.id, refNo: jw.number,
              remarks: `Back from jobwork challan ${jw.number}`,
            }, { id: user.id, email: user.email });
            await tx.jobworkLine.update({ where: { id: l.id }, data: { qtyReceived: { increment: good } } });
          }
          if (returned > 0 || rejectLocation) {
            // Rejected returns stay in quarantine history. They never enter
            // available stock and must not create a second JOBWORK_IN posting.
            await tx.jobworkLine.update({
              where: { id: l.id },
              data: { qtyReturned: { increment: returned }, rejectLocation: rejectLocation || l.rejectLocation },
            });
          }
          if (used > 0 || rejected > 0 || rejectLocation) {
            await tx.jobworkLine.update({
              where: { id: l.id },
              data: {
                qtyUsed: { increment: used },
                qtyRejected: { increment: rejected },
                rejectLocation: rejectLocation || l.rejectLocation,
              },
            });
          }
        }

        let createdNote: string | null = null;
        if (body.autoNote !== "no") {
          const rejectedLines = jw.lines.filter((l) => num(rejMap[String(l.id)]) > 0 && Number(l.rate ?? 0) > 0);
          if (rejectedLines.length) {
            const amount = r2(rejectedLines.reduce((s, l) => s + num(rejMap[String(l.id)]) * Number(l.rate), 0));
            const qty = r3(rejectedLines.reduce((s, l) => s + num(rejMap[String(l.id)]), 0));
            createdNote = await createNoteRecord(
              {
                kind: "CREDIT",
                partyId: jw.partyId,
                refType: "JOBWORK",
                refId: jw.id,
                refNo: jw.number,
                qty,
                amount,
                reason: `Rejected pieces on jobwork ${jw.number}`,
                // Receipt date as entered, else today's IST business day.
                date: dateOf(body.date),
              },
              tx,
            );
          }
        }

        const fresh = await tx.jobworkChallan.findUnique({ where: { id }, include: { lines: true } });
        const fully = Boolean(fresh) && fresh!.lines.length > 0 && fresh!.lines.every((line) => isJobworkLineComplete(line));
        const claim = await tx.jobworkChallan.updateMany({
          where: { id, status: jw.status },
          data: { status: fully ? "RECEIVED" : "PARTIAL_RECEIVED", returnNotifiedAt: fully ? null : new Date() },
        });
        if (claim.count !== 1) throw new HttpError("Challan changed concurrently; refresh and try again", 409);
        await audit(user.email, "RECEIVE", "JobworkChallan", id, tx);
        return createdNote;
      });
      return ok({ id, note: noteNo });
    }

    case "hsn-approvals/submit": {
      const parsed = hsnCodeSchema.safeParse(body.hsn);
      if (!parsed.success) return bad("Pick or type a valid HSN code (4–8 digits)", 422);
      const hsn = parsed.data;
      const t = await prisma.hsnTask.findUnique({ where: { id }, include: { item: true } });
      if (!t) return bad("HSN task not found", 404);
      if (t.status === "APPROVED" || t.status === "CLOSED") return bad("Task already closed", 409);
      await prisma.hsnTask.update({
        where: { id },
        data: { hsn, status: "SUBMITTED", submittedAt: new Date(), requestedById: user.id },
      });
      await notifyUsers(await hsnApproverIds(), {
        type: "APPROVAL",
        title: `HSN proposed for ${t.item.code} — approval needed`,
        body: `${user.name} proposed HSN ${hsn} for ${t.item.name}. Only an approver can write it onto the item.`,
        link: "/hsn-approvals",
      });
      await audit(user.email, "SUBMIT", "HsnTask", id);
      return ok({ id });
    }

    case "hsn-approvals/approve": {
      if (!(await hsnApproverGate(user.id))) {
        return bad("Only the Admin or a user granted HSN approval access can approve HSN codes", 403);
      }
      await prisma.$transaction(async (tx) => {
        const t = await tx.hsnTask.findUnique({ where: { id } });
        if (!t) throw new HttpError("HSN task not found", 404);
        if (t.status === "APPROVED" || t.status === "CLOSED") throw new HttpError("Task already closed", 409);
        if (!t.hsn || !hsnCodeSchema.safeParse(t.hsn).success) {
          throw new HttpError("Submit a valid HSN code (4–8 digits) first", 422);
        }
        const claim = await tx.hsnTask.updateMany({
          where: { id, status: { in: ["PENDING", "SUBMITTED"] } },
          data: { status: "APPROVED", approvedAt: new Date(), approvedById: user.id },
        });
        if (claim.count !== 1) throw new HttpError("Task already closed", 409);
        await tx.item.update({ where: { id: t.itemId }, data: { hsnCode: t.hsn } });
        await audit(user.email, "APPROVE", "HsnTask", id, tx);
      });
      return ok({ id });
    }

    case "hsn-approvals/urgency": {
      const t = await prisma.hsnTask.findUnique({ where: { id }, select: { id: true, status: true } });
      if (!t) return bad("HSN task not found", 404);
      if (t.status === "APPROVED" || t.status === "CLOSED") return bad("Task already closed", 409);
      const urgency = body.urgency === "URGENT" ? "URGENT" : "OPTIONAL";
      await prisma.hsnTask.update({ where: { id }, data: { urgency } });
      return ok({ id });
    }

    case "hsn-approvals/close": {
      if (!(await hsnApproverGate(user.id))) {
        return bad("Only the Admin or a user granted HSN approval access can close HSN tasks", 403);
      }
      const claim = await prisma.hsnTask.updateMany({
        where: { id, status: { in: ["PENDING", "SUBMITTED"] } },
        data: { status: "CLOSED" },
      });
      if (claim.count !== 1) {
        const exists = await prisma.hsnTask.findUnique({ where: { id }, select: { id: true } });
        if (!exists) return bad("HSN task not found", 404);
        return bad("Task already closed", 409);
      }
      await audit(user.email, "CLOSE", "HsnTask", id);
      return ok({ id });
    }

    case "issue-slips/consume":
      // Round 3 · B8a: consume what is still open on each line (qty − qtyConsumed − qtyReturned), return the
      // rest to the store, the MR and the slip's lots — issueSlipFlow.ts.
      return consumeIssueSlip(id, body, user);

    case "operation-tasks/start":
      return operationTaskAction(user, id, "start", body);
    case "operation-tasks/submit":
      return operationTaskAction(user, id, "submit", body);
    case "operation-tasks/approve":
      return operationTaskAction(user, id, "approve", body);
    case "operation-tasks/rework":
      return operationTaskAction(user, id, "rework", body);
    case "assignments/start":
      return assignmentTransition(user, id, "start", ["ASSIGNED", "REOPENED"], "IN_PROGRESS", "startedAt", false, body);
    case "assignments/complete":
      return assignmentTransition(user, id, "complete", ["IN_PROGRESS"], "COMPLETED", "completedAt", false, body);
    case "assignments/reopen":
      return assignmentReopen(user, id, body);
    case "assignments/approve":
      return assignmentReview(user, id, "approve", body);
    case "assignments/rework":
      return assignmentReview(user, id, "rework", body);
    case "assignments/cancel":
      return assignmentTransition(user, id, "cancel", ["ASSIGNED"], "CANCELLED", null, true, body);

    case "jobcards/assign": {
      const jc = await prisma.jobcard.findUnique({ where: { id } });
      if (!jc) return bad("Jobcard not found", 404);
      if (user.role === "PROJECT_ENGINEER" && jc.projectEngineerId !== user.id) {
        return bad("You can only change assignments on projects you own", 403);
      }
      const data: Prisma.JobcardUncheckedUpdateInput = {};
      if (body.assignedOperatorId !== undefined) {
        const operatorId = body.assignedOperatorId ? posInt(body.assignedOperatorId) : null;
        if (operatorId) {
          const operator = await prisma.user.findUnique({ where: { id: operatorId }, select: { isActive: true, role: true } });
          if (!operator?.isActive || (operator.role !== "OPERATOR" && operator.role !== "STAFF")) {
            return bad("Choose an active Operator or Staff member", 422);
          }
        }
        data.assignedOperatorId = operatorId;
      }
      if (body.projectEngineerId !== undefined) {
        const engineerId = body.projectEngineerId ? posInt(body.projectEngineerId) : null;
        if (engineerId) {
          const engineer = await prisma.user.findUnique({ where: { id: engineerId }, select: { isActive: true, role: true } });
          if (!engineer?.isActive || engineer.role !== "PROJECT_ENGINEER") {
            return bad("Choose an active Project Engineer", 422);
          }
        }
        data.projectEngineerId = engineerId;
      }
      if (!Object.keys(data).length) return bad("Nothing to assign");
      await prisma.jobcard.update({ where: { id }, data });
      await audit(user.email, "ASSIGN", "Jobcard", id);
      return ok({ id });
    }

    case "jobcards/progress": {
      const jc = await prisma.jobcard.findUnique({ where: { id } });
      if (!jc) return bad("Jobcard not found", 404);
      const denied = await jobcardAccessError(user, jc);
      if (denied) return denied;
      const data: Prisma.JobcardUpdateInput = {};
      if (body.workStatus === "COMPLETED") {
        return bad("Use the Complete Jobcard action so quantity, operation and assignment gates run", 400);
      }
      if (
        body.workStatus === "NOT_STARTED" ||
        body.workStatus === "IN_PROGRESS" ||
        body.workStatus === "TESTING"
      ) {
        data.workStatus = body.workStatus as WorkStatus;
      }
      // Round 3 · B6: work may not be marked started on an unreleased work order (flag-gated).
      if ((data.workStatus === "IN_PROGRESS" || data.workStatus === "TESTING") && data.workStatus !== jc.workStatus) {
        await assertWorkOrderReleased(prisma, jc, "mark work as started");
      }
      if (body.checklist !== undefined) {
        if (!validateChecklistPayload(body.checklist)) return bad("Invalid checklist payload");
        data.checklist = JSON.stringify(body.checklist);
      }
      if (!Object.keys(data).length) return bad("Nothing to update");
      await prisma.jobcard.update({ where: { id }, data });
      await audit(user.email, "PROGRESS", "Jobcard", id);
      return ok({ id });
    }

    case "jobcards/complete": {
      const completed = await prisma.$transaction(async (tx) => {
        const jc = await tx.jobcard.findUnique({ where: { id } });
        if (!jc) throw new HttpError("Jobcard not found", 404);
        const denied = (await jobcardAccessError(user, jc, tx)) ?? jobcardWriteAccessError(user, jc);
        if (denied) throw denied;
        // Same checks, same order and same messages as the "Ready to complete?" panel:
        // status, good quantity, operations, operator tasks, vendor work orders,
        // drawing assignments (grouped per department), then quality checks.
        await assertJobcardReady(tx, id);
        const claim = await tx.jobcard.updateMany({
          where: { id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
          data: { status: "COMPLETED", workStatus: "COMPLETED", completedAt: new Date(), completedById: user.id },
        });
        if (claim.count !== 1) throw new HttpError("Jobcard status changed concurrently", 409);
        // Round 3: finished work needs no more material. Its open requirements close (what was issued
        // stays issued; the project's planning MR still counts them as released) and the stock held for
        // the jobcard is released. Nothing to free (no MRs / reservations): the audit row is as before.
        const why = `Jobcard ${jc.number} completed`;
        const mrsClosed = await closeRequirementsForJobcard(tx, id, why, user);
        const released = await releaseFor(tx, RES_REF.JOBCARD, id, why);
        if (mrsClosed.length || released) {
          await audit(user.email, "COMPLETE", "Jobcard", id, tx, {
            userId: user.id,
            details: { materialRequirementsClosed: mrsClosed, jobcardReservationsReleased: released },
          });
        } else {
          await audit(user.email, "COMPLETE", "Jobcard", id, tx);
        }
        return jc;
      });
      const recipients = await jobcardStakeholderIds(prisma, id, user.id, true);
      await notifyUsers(recipients, {
        type: "INFO",
        title: `Jobcard ${completed.number} completed`,
        body: `${completed.itemDescription} · completed by ${user.name}`,
        link: `/jobcards/${id}`,
      });
      return ok({ id });
    }

    case "jobcards/notes": {
      const jc = await prisma.jobcard.findUnique({ where: { id } });
      if (!jc) return bad("Jobcard not found", 404);
      const denied = await jobcardAccessError(user, jc);
      if (denied) return denied;
      const text = optionalStr(body.body);
      if (!text) return bad("Note body is required");
      const note = await prisma.jobcardNote.create({
        data: { jobcardId: id, kind: body.kind === "WORK_UPDATE" ? "WORK_UPDATE" : "COMMENT", body: text, authorId: user.id },
      });
      await audit(user.email, "NOTE", "Jobcard", id);
      return ok({ id: note.id }, 201);
    }

    case "jobcards/status": {
      const jc = await prisma.jobcard.findUnique({ where: { id } });
      if (!jc) return bad("Jobcard not found", 404);
      const denied = (await jobcardAccessError(user, jc)) ?? jobcardWriteAccessError(user, jc);
      if (denied) return denied;
      const requested = String(body.status ?? "");
      if (requested === "COMPLETED") {
        return bad("Use the Complete Jobcard action so production and open assignment checks run", 400);
      }
      if (!["DRAFT", "IN_PROGRESS", "ON_HOLD", "CANCELLED"].includes(requested)) {
        return bad("Invalid jobcard status", 400);
      }
      if (jc.status === "COMPLETED" && !isManager(user)) {
        return bad("Only Admin or Manager can revert a completed jobcard", 403);
      }
      if (jc.status === "COMPLETED") {
        // Reopening finished work always records why (JobcardNote kind REVERT).
        if (!["IN_PROGRESS", "ON_HOLD"].includes(requested)) {
          return bad("Revert a completed jobcard to In Progress or On Hold first", 409);
        }
        return revertJobcard(user, id, { ...body, targetStatus: requested });
      }
      // Round 3 · B6: CANCELLED is terminal and runs the guarded cancel; IN_PROGRESS passes the release gate.
      const handled = await jobcardStatusHook(jc, requested, body, user);
      if (handled) return handled;
      await prisma.jobcard.update({ where: { id }, data: { status: requested as JobcardStatus } });
      await audit(user.email, "STATUS", "Jobcard", id);
      return ok({ id });
    }

    case "vendor-bills/post":
      // Round 3 · B3 apMatch: GRN re-check, qtyBilled claims, three-way match with override (./apMatch).
      return postVendorBill(id, body, user);

    case "vendor-bills/pay": {
      const amount = r2(num(body.amount));
      if (amount <= 0) return bad("Pay amount must be positive");
      const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "BANK");
      if (!modeParsed.success) return bad("Invalid payment mode");
      const mode = modeParsed.data;
      const payDate = dateOf(body.date);

      await prisma.$transaction(async (tx) => {
        const vb = await tx.vendorBill.findUnique({ where: { id } });
        if (!vb) throw new HttpError("Vendor bill not found", 404);
        if (!OPEN_VENDOR_BILL_STATUSES.includes(vb.status)) {
          throw new HttpError("Only open posted bills can be paid", 409);
        }
        const outstanding = vendorBillOutstanding(vb);
        if (amount > outstanding + 0.01) {
          throw new HttpError(`Pay amount exceeds outstanding ${outstanding.toFixed(2)}`, 400);
        }
        const paid = r2(Number(vb.amountPaid) + amount);
        const claim = await tx.vendorBill.updateMany({
          where: { id, status: vb.status, amountPaid: vb.amountPaid, amountReturned: vb.amountReturned },
          data: { amountPaid: paid },
        });
        if (claim.count !== 1) throw new HttpError("Vendor bill changed concurrently; refresh and retry", 409);

        const number = await nextNumber("PAY", tx);
        await tx.payment.create({
          data: {
            number,
            date: payDate,
            direction: "PAYMENT",
            partyId: vb.partyId,
            vendorBillId: vb.id,
            amount,
            mode,
            reference: optionalStr(body.reference),
            notes: `Vendor bill ${vb.number}`,
          },
        });
        await autoJournalPayment({ number, date: payDate, direction: "PAYMENT", amount, mode }, tx);
        await recalcVendorBillStatus(id, tx);
        await audit(user.email, "PAY", "VendorBill", id, tx);
      });
      return ok({ id });
    }

    case "vendor-bills/cancel":
      // Round 3 · B3 apMatch: releases the qtyBilled claims and the supplier-invoice key, exact reversal (./apMatch).
      return cancelVendorBill(id, body, user);

    case "back-orders/fulfill": {
      const claim = await prisma.backOrder.updateMany({
        where: { id, status: "OPEN" },
        data: { status: "FULFILLED", fulfilledAt: new Date() },
      });
      if (claim.count !== 1) {
        const exists = await prisma.backOrder.findUnique({ where: { id }, select: { id: true } });
        if (!exists) return bad("Back order not found", 404);
        return bad("Only open back orders can be fulfilled", 409);
      }
      await audit(user.email, "FULFILL", "BackOrder", id);
      return ok({ id });
    }

    case "back-orders/cancel": {
      const claim = await prisma.backOrder.updateMany({
        where: { id, status: "OPEN" },
        data: { status: "CANCELLED" },
      });
      if (claim.count !== 1) {
        const exists = await prisma.backOrder.findUnique({ where: { id }, select: { id: true } });
        if (!exists) return bad("Back order not found", 404);
        return bad("Only open back orders can be cancelled", 409);
      }
      await audit(user.email, "CANCEL", "BackOrder", id);
      return ok({ id });
    }

    case "machines/retire": {
      await prisma.machine.update({ where: { id }, data: { status: "RETIRED" } });
      await audit(user.email, "RETIRE", "Machine", id);
      return ok({ id });
    }

    case "machines/activate": {
      await prisma.machine.update({ where: { id }, data: { status: "ACTIVE" } });
      await audit(user.email, "ACTIVATE", "Machine", id);
      return ok({ id });
    }

    default:
      return bad(`Unknown action: /${resource}/${id}/${action}`, 404);
  }
}
