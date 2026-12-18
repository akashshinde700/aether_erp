import type { JobcardStatus, LeadStatus, Prisma, QcResult, WorkStatus } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { isManager } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, num, ok, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { computeTotals } from "@/lib/tax";
import { postMovement } from "@/lib/stock";
import {
  ACC,
  autoJournalGrn,
  autoJournalInvoice,
  autoJournalPayment,
  autoJournalPurchaseReturn,
  autoJournalSalesReturn,
  autoJournalVendorBill,
  autoJournalVendorBillCancel,
} from "@/lib/journal";
import { notifyRoles, notifyUsers } from "@/lib/notify";
import { validateChecklistPayload } from "@/lib/checklist";
import { hsnApproverGate, hsnApproverIds, jobcardAccessError } from "@/lib/scoping";
import {
  hsnCodeSchema,
  leadStatusSchema,
  operationStatusSchema,
  paymentModeSchema,
  qcVerdictSchema,
} from "@/lib/validation";
import { assignmentReopen, assignmentReview, assignmentTransition } from "./assignments";
import { operationTaskAction } from "./operationTasks";
import { completeProductionBatch, reworkProductionBatch } from "./productionFlow";
import { applyVendorGrnLineAcceptance, disposeVendorRejection, issueVendorWorkOrder, submitVendorWorkOrder } from "./vendorFlow";
import { businessDay } from "@/lib/format";
import { isJobworkLineComplete } from "@/lib/jobworkQuantities";
import {
  createNoteRecord,
  dispatchWarehouseForItemType,
  distributeAcrossLines,
  itemGstMap,
  r2,
  r3,
  recalcInvoiceStatus,
  requireWarehouse,
  resolveGstRate,
  sumQtyByItem,
  syncBackOrdersForDispatch,
} from "./helpers";

function recordField(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = body[key];
  return isRecord(v) ? v : {};
}

async function grnAcceptedSubtotal(grnId: number, db: DbClient): Promise<number> {
  const grn = await db.gRN.findUnique({ where: { id: grnId }, include: { lines: true } });
  if (!grn || grn.status !== "ACCEPTED") return 0;
  const accepted = r2(
    grn.lines.reduce((s, l) => s + Number(l.qtyAccepted) * Number(l.rate ?? 0), 0),
  );
  // Subtract any unbilled purchase returns that already debited GRN Clearing (2110) for this GRN.
  const returns = await db.purchaseReturn.findMany({
    where: { grnId, status: "PROCESSED" },
    select: { number: true },
  });
  if (!returns.length) return accepted;
  const narrations = returns.map((r) => `Purchase return ${r.number} processed`);
  const clearingLines = await db.journalLine.findMany({
    where: {
      debit: { gt: 0 },
      account: { code: ACC.GrnClearing },
      journalEntry: { status: "POSTED", narration: { in: narrations } },
    },
    select: { debit: true },
  });
  const alreadyCleared = r2(clearingLines.reduce((s, l) => s + Number(l.debit), 0));
  return r2(Math.max(0, accepted - alreadyCleared));
}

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
  const st = parsedStatus.data;

  await prisma.$transaction(async (tx) => {
    const jc = await tx.jobcard.findUnique({ where: { id: jcId } });
    if (!jc) throw new HttpError("Jobcard not found", 404);
    const denied = await jobcardAccessError(user, jc, tx);
    if (denied) throw denied;
    if (jc.status === "CANCELLED" || jc.status === "COMPLETED") {
      throw new HttpError(`Cannot update operations on a ${jc.status.toLowerCase()} jobcard`, 409);
    }

    const op = await tx.jobcardOperation.findUnique({
      where: { id: opId },
      include: { assignees: { select: { userId: true, status: true } } },
    });
    if (!op || op.jobcardId !== jcId) throw new HttpError("Operation not found on this jobcard", 404);
    if (op.assignees.length && !isManager(user) && !["DEPARTMENT_HEAD", "PROJECT_ENGINEER"].includes(user.role)) {
      throw new HttpError("Use your own operation task actions; the whole operation cannot be updated directly", 403);
    }
    if (st === "COMPLETED" && op.assignees.some((task) => !["COMPLETED", "CANCELLED"].includes(task.status))) {
      throw new HttpError("Every assigned operator task must be submitted and approved before completing this operation", 409);
    }

    const data: Prisma.JobcardOperationUpdateInput = { status: st };
    if (st === "IN_PROGRESS" && !op.startedAt) data.startedAt = new Date();
    if (st === "COMPLETED") data.completedAt = new Date();
    if (st === "NOT_STARTED") {
      data.startedAt = null;
      data.completedAt = null;
    }
    await tx.jobcardOperation.update({ where: { id: opId }, data });

    const ops = await tx.jobcardOperation.findMany({ where: { jobcardId: jcId }, select: { status: true } });
    const allDone = ops.length > 0 && ops.every((o) => o.status === "COMPLETED" || o.status === "SKIPPED");
    if (allDone) {
      // Operation completion must never bypass the central jobcard gate, which
      // also checks production, drawing approvals and linked vendor orders.
      await tx.jobcard.update({ where: { id: jcId }, data: { workStatus: "COMPLETED" } });
    } else if (st === "IN_PROGRESS" && jc.status === "DRAFT") {
      await tx.jobcard.update({ where: { id: jcId }, data: { status: "IN_PROGRESS", workStatus: "IN_PROGRESS" } });
    }
    await audit(user.email, "STATUS", "JobcardOperation", opId, tx);
  });
  return ok({ id: opId });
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

  switch (`${resource}/${action}`) {
    case "quotations/convert": {
      const so = await prisma.$transaction(async (tx) => {
        const q = await tx.quotation.findUnique({ where: { id }, include: { lines: true } });
        if (!q) throw new HttpError("Quotation not found", 404);
        if (q.status === "CONVERTED" || q.status === "REJECTED") {
          throw new HttpError("Quotation is not convertible", 409);
        }
        const claim = await tx.quotation.updateMany({
          where: { id, status: { notIn: ["CONVERTED", "REJECTED"] } },
          data: { status: "CONVERTED" },
        });
        if (claim.count !== 1) throw new HttpError("Quotation already converted", 409);

        const convertLines = q.lines.filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId));
        if (!convertLines.length) throw new HttpError("Quotation has no linked items to convert", 422);
        const rates = await itemGstMap(convertLines.map((l) => l.itemId), tx);
        const lines = convertLines.map((l) => ({
          itemId: l.itemId,
          description: l.description,
          qty: Number(l.qty),
          rate: Number(l.rate),
          gstRate: resolveGstRate(undefined, l.itemId, rates),
          amount: Number(l.amount),
        }));
        const t = await computeTotals(
          q.partyId,
          lines.map((l) => ({ amount: l.amount, gstRate: l.gstRate })),
          Number(q.discount),
          tx,
        );
        const number = await nextNumber("SO", tx);
        const created = await tx.salesOrder.create({
          data: {
            number,
            date: businessDay(),
            partyId: q.partyId,
            quotationId: q.id,
            status: "CONFIRMED",
            subtotal: r2(t.subtotal - t.discount),
            cgst: t.cgst,
            sgst: t.sgst,
            igst: t.igst,
            total: t.total,
            lines: { create: lines },
          },
        });
        await audit(user.email, "CONVERT", "Quotation->SalesOrder", created.id, tx);
        return created;
      });
      return ok({ id: so.id });
    }

    case "sales-orders/confirm": {
      const claim = await prisma.salesOrder.updateMany({
        where: { id, status: "DRAFT" },
        data: { status: "CONFIRMED" },
      });
      if (claim.count !== 1) {
        const exists = await prisma.salesOrder.findUnique({ where: { id }, select: { status: true } });
        if (!exists) return bad("Sales order not found", 404);
        return bad(`Cannot confirm a ${exists.status} sales order`, 409);
      }
      await audit(user.email, "CONFIRM", "SalesOrder", id);
      return ok({ id });
    }

    case "sales-orders/process": {
      const claim = await prisma.salesOrder.updateMany({
        where: { id, status: { in: ["CONFIRMED", "DRAFT"] } },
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

    case "invoices/issue": {
      await prisma.$transaction(async (tx) => {
        const inv = await tx.salesInvoice.findUnique({ where: { id } });
        if (!inv) throw new HttpError("Invoice not found", 404);
        if (inv.status !== "DRAFT") throw new HttpError("Only draft invoices can be issued", 409);
        const claim = await tx.salesInvoice.updateMany({
          where: { id, status: "DRAFT" },
          data: { status: "ISSUED" },
        });
        if (claim.count !== 1) throw new HttpError("Invoice was already issued or modified", 409);
        await autoJournalInvoice(
          {
            number: inv.number,
            date: dateOf(inv.date),
            subtotal: Number(inv.subtotal),
            discount: Number(inv.discount),
            roundOff: Number(inv.roundOff),
            cgst: Number(inv.cgst),
            sgst: Number(inv.sgst),
            igst: Number(inv.igst),
            total: Number(inv.total),
          },
          tx,
        );
        await audit(user.email, "ISSUE", "SalesInvoice", id, tx);
      });
      return ok({ id });
    }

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
        if (inv.status === "DRAFT" || inv.status === "CANCELLED" || inv.status === "PAID") {
          throw new HttpError("Invoice is not payable", 409);
        }
        const outstanding = r2(Number(inv.total) - Number(inv.amountPaid));
        if (amount > outstanding + 0.01) {
          throw new HttpError(`Payment exceeds outstanding balance (${outstanding.toFixed(2)})`, 400);
        }
        const lock = await tx.salesInvoice.updateMany({
          where: { id: inv.id, amountPaid: inv.amountPaid },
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

    case "dispatch/dispatch": {
      await prisma.$transaction(async (tx) => {
        const dc = await tx.dispatchChallan.findUnique({
          where: { id },
          include: { lines: { include: { item: { select: { id: true, code: true, type: true } } } } },
        });
        if (!dc) throw new HttpError("Dispatch challan not found", 404);
        if (dc.status !== "DRAFT") throw new HttpError("Already dispatched or cancelled", 409);

        const claim = await tx.dispatchChallan.updateMany({
          where: { id, status: "DRAFT" },
          data: { status: "DISPATCHED" },
        });
        if (claim.count !== 1) throw new HttpError("Dispatch changed before this action completed; refresh and try again", 409);

        const byItemReq = sumQtyByItem(dc.lines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })));
        let soLines: { id: number; itemId: number; qty: Prisma.Decimal; qtyDispatched: Prisma.Decimal }[] = [];
        if (dc.invoiceId) {
          const inv = await tx.salesInvoice.findUnique({ where: { id: dc.invoiceId }, select: { status: true } });
          if (!inv || inv.status === "CANCELLED") {
            throw new HttpError("Linked invoice is missing or cancelled", 409);
          }
        }
        if (dc.salesOrderId) {
          const so = await tx.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: { orderBy: { id: "asc" } } } });
          if (!so) throw new HttpError("Linked sales order not found", 404);
          if (so.status === "CANCELLED") throw new HttpError("Cannot dispatch against a cancelled sales order", 409);
          soLines = so.lines;
          const remainingByItem = new Map<number, number>();
          for (const sl of so.lines) {
            const rem = r3(Number(sl.qty) - Number(sl.qtyDispatched));
            remainingByItem.set(sl.itemId, r3((remainingByItem.get(sl.itemId) ?? 0) + rem));
          }
          for (const [itemId, reqQty] of byItemReq) {
            const remaining = remainingByItem.get(itemId) ?? 0;
            if (reqQty > remaining + 0.001) {
              throw new HttpError(
                `Dispatch exceeds sales order ${so.number} for item #${itemId}: remaining ${remaining}, shipping ${reqQty}`,
                400,
              );
            }
          }
        }

        for (const l of dc.lines) {
          const wh = await dispatchWarehouseForItemType(l.item?.type, tx);
          await postMovement(
            { itemId: l.itemId, warehouseId: wh.id, date: dateOf(dc.date), refType: "DISPATCH", refId: dc.id, refNo: dc.number, qtyOut: Number(l.qty) },
            tx,
          );
        }

        if (dc.salesOrderId) {
          for (const [itemId, reqQty] of byItemReq) {
            const matching = soLines
              .filter((sl) => sl.itemId === itemId)
              .map((sl) => ({ id: sl.id, capacity: r3(Math.max(0, Number(sl.qty) - Number(sl.qtyDispatched))) }));
            for (const step of distributeAcrossLines(matching, reqQty)) {
              await tx.salesOrderLine.update({
                where: { id: step.id },
                data: { qtyDispatched: { increment: step.delta } },
              });
            }
          }
          await syncBackOrdersForDispatch(dc, tx);
          const freshSo = await tx.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: true } });
          if (
            freshSo &&
            freshSo.lines.length > 0 &&
            freshSo.lines.every((l) => Number(l.qtyDispatched) >= Number(l.qty) - 0.001) &&
            ["DRAFT", "CONFIRMED", "PROCESSING"].includes(freshSo.status)
          ) {
            await tx.salesOrder.update({ where: { id: freshSo.id }, data: { status: "DISPATCHED" } });
          }
        }
        await audit(user.email, "DISPATCH", "DispatchChallan", id, tx);
      });
      return ok({ id });
    }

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

    case "dispatch/cancel": {
      await prisma.$transaction(async (tx) => {
        const dc = await tx.dispatchChallan.findUnique({
          where: { id },
          include: { lines: { include: { item: { select: { type: true } } } } },
        });
        if (!dc) throw new HttpError("Dispatch challan not found", 404);
        if (dc.status !== "DRAFT" && dc.status !== "DISPATCHED") {
          throw new HttpError(`Cannot cancel a ${dc.status} challan`, 409);
        }
        const wasDispatched = dc.status === "DISPATCHED";
        const claim = await tx.dispatchChallan.updateMany({
          where: { id, status: dc.status },
          data: { status: "CANCELLED" },
        });
        if (claim.count !== 1) throw new HttpError("Dispatch status changed concurrently; refresh and retry", 409);

        if (wasDispatched) {
          for (const l of dc.lines) {
            const qty = Number(l.qty);
            if (qty <= 0) continue;
            const wh = await dispatchWarehouseForItemType(l.item?.type, tx);
            await postMovement(
              { itemId: l.itemId, warehouseId: wh.id, date: businessDay(), refType: "DISPATCH_CANCEL", refId: dc.id, refNo: dc.number, qtyIn: qty, notes: `Dispatch ${dc.number} cancelled` },
              tx,
            );
          }
          if (dc.salesOrderId) {
            const soLines = await tx.salesOrderLine.findMany({
              where: { salesOrderId: dc.salesOrderId },
              orderBy: { id: "asc" },
            });
            const byItem = sumQtyByItem(dc.lines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) })));
            for (const [itemId, qtyToRevert] of byItem) {
              const matching = soLines
                .filter((sl) => sl.itemId === itemId)
                .map((sl) => ({ id: sl.id, capacity: r3(Math.max(0, Number(sl.qtyDispatched))) }));
              for (const step of distributeAcrossLines(matching, qtyToRevert)) {
                await tx.salesOrderLine.update({
                  where: { id: step.id },
                  data: { qtyDispatched: { decrement: step.delta } },
                });
              }
            }
            // Cancel open back orders solely opened by this cancelled dispatch, or resync remaining ones
            const otherActive = await tx.dispatchChallan.count({
              where: { salesOrderId: dc.salesOrderId, id: { not: dc.id }, status: { in: ["DISPATCHED", "DELIVERED"] } },
            });
            if (otherActive === 0) {
              await tx.backOrder.updateMany({
                where: { dispatchId: dc.id, status: "OPEN" },
                data: { status: "CANCELLED", notes: `Cancelled with dispatch ${dc.number}` },
              });
            } else {
              await syncBackOrdersForDispatch(dc, tx);
            }
            const freshSo = await tx.salesOrder.findUnique({ where: { id: dc.salesOrderId }, include: { lines: true } });
            if (
              freshSo &&
              freshSo.status === "DISPATCHED" &&
              freshSo.lines.some((l) => Number(l.qtyDispatched) < Number(l.qty) - 0.001)
            ) {
              await tx.salesOrder.update({ where: { id: freshSo.id }, data: { status: "PROCESSING" } });
            }
          }
        }
        await audit(user.email, "CANCEL", "DispatchChallan", id, tx);
      });
      return ok({ id });
    }

    case "sales-returns/process": {
      await prisma.$transaction(async (tx) => {
        const sr = await tx.salesReturn.findUnique({
          where: { id },
          include: { lines: { include: { item: { select: { type: true } } } } },
        });
        if (!sr) throw new HttpError("Sales return not found", 404);
        if (sr.status === "PROCESSED" || sr.status === "CANCELLED") {
          throw new HttpError(`Sales return is already ${sr.status}`, 409);
        }
        const claim = await tx.salesReturn.updateMany({
          where: { id, status: { in: ["DRAFT", "APPROVED"] } },
          data: { status: "PROCESSED" },
        });
        if (claim.count !== 1) throw new HttpError("Sales return already processed", 409);

        for (const l of sr.lines) {
          const wh = await dispatchWarehouseForItemType(l.item?.type, tx);
          await postMovement(
            { itemId: l.itemId, warehouseId: wh.id, date: dateOf(sr.date), refType: "SALES_RETURN", refId: sr.id, refNo: sr.number, qtyIn: Number(l.qty) },
            tx,
          );
        }
        await autoJournalSalesReturn(
          {
            number: sr.number,
            date: dateOf(sr.date),
            subtotal: Number(sr.subtotal),
            cgst: Number(sr.cgst),
            sgst: Number(sr.sgst),
            igst: Number(sr.igst),
            total: Number(sr.total),
          },
          tx,
        );
        await audit(user.email, "PROCESS", "SalesReturn", id, tx);
      });
      return ok({ id });
    }

    case "purchase-orders/submit": {
      const po = await prisma.$transaction(async (tx) => {
        const claim = await tx.purchaseOrder.updateMany({
          where: { id, status: "DRAFT" },
          data: { status: "PENDING_APPROVAL" },
        });
        if (claim.count !== 1) {
          const exists = await tx.purchaseOrder.findUnique({ where: { id }, select: { status: true } });
          if (!exists) throw new HttpError("Purchase order not found", 404);
          throw new HttpError(`Cannot submit a ${exists.status} purchase order`, 409);
        }
        await audit(user.email, "SUBMIT", "PurchaseOrder", id, tx);
        return tx.purchaseOrder.findUnique({ where: { id }, select: { number: true } });
      });
      await notifyRoles(["ADMIN", "MANAGER"], {
        type: "APPROVAL",
        title: `Purchase order ${po?.number ?? id} awaits approval`,
        link: `/purchase-orders/${id}`,
      });
      return ok({ id });
    }

    case "purchase-orders/approve": {
      if (!isManager(user)) return bad("Only Admin/Manager can approve", 403);
      const claim = await prisma.purchaseOrder.updateMany({
        where: { id, status: "PENDING_APPROVAL" },
        data: { status: "APPROVED", approvedById: user.id, approvedAt: new Date() },
      });
      if (claim.count !== 1) {
        const exists = await prisma.purchaseOrder.findUnique({ where: { id }, select: { status: true } });
        if (!exists) return bad("Purchase order not found", 404);
        return bad(`Cannot approve a ${exists.status} purchase order`, 409);
      }
      await audit(user.email, "APPROVE", "PurchaseOrder", id);
      return ok({ id });
    }

    case "purchase-orders/reject": {
      if (!isManager(user)) return bad("Only Admin/Manager can reject", 403);
      const claim = await prisma.purchaseOrder.updateMany({
        where: { id, status: "PENDING_APPROVAL" },
        data: { status: "REJECTED" },
      });
      if (claim.count !== 1) {
        const exists = await prisma.purchaseOrder.findUnique({ where: { id }, select: { status: true } });
        if (!exists) return bad("Purchase order not found", 404);
        return bad(`Cannot reject a ${exists.status} purchase order`, 409);
      }
      await audit(user.email, "REJECT", "PurchaseOrder", id);
      return ok({ id });
    }

    case "grn/accept": {
      const acceptedMap = recordField(body, "accepted");
      const rejectionReasonMap = recordField(body, "rejectionReasons");
      await prisma.$transaction(async (tx) => {
        const g = await tx.gRN.findUnique({
          where: { id },
          include: { lines: { include: { vendorWorkOrderLine: true, vendorDeliveryLine: true } } },
        });
        if (!g) throw new HttpError("GRN not found", 404);
        if (g.status !== "PENDING") throw new HttpError("Only pending GRNs can be accepted", 409);

        const claim = await tx.gRN.updateMany({
          where: { id, status: "PENDING" },
          data: { status: "ACCEPTED" },
        });
        if (claim.count !== 1) throw new HttpError("GRN was already processed", 409);

        if (g.poId) {
          const poHead = await tx.purchaseOrder.findUnique({ where: { id: g.poId }, select: { status: true } });
          if (!poHead) throw new HttpError("Linked purchase order not found", 404);
          if (["DRAFT", "REJECTED", "CANCELLED"].includes(poHead.status)) {
            throw new HttpError(`Cannot accept GRN against a ${poHead.status} purchase order`, 409);
          }
        }
        const defaultWh = await requireWarehouse("WH-RM", tx);
        const poLines = g.poId
          ? await tx.purchaseOrderLine.findMany({ where: { poId: g.poId }, orderBy: { id: "asc" } })
          : [];
        const poRemaining = new Map<number, number>(
          poLines.map((pl) => [pl.id, r3(Math.max(0, Number(pl.qty) - Number(pl.qtyReceived)))]),
        );

        let subtotal = 0;
        let totalAccepted = 0;
        for (const l of g.lines) {
          const lineQty = Number(l.qty);
          const rawExplicit = acceptedMap[String(l.id)];
          let qty: number;
          if (rawExplicit !== undefined && rawExplicit !== "" && rawExplicit !== null) {
            qty = r3(num(rawExplicit));
          } else if (Number(l.qtyRejected) > 0) {
            qty = r3(Math.max(0, lineQty - Number(l.qtyRejected)));
          } else if (Number(l.qtyAccepted) > 0) {
            qty = r3(Number(l.qtyAccepted));
          } else {
            qty = r3(lineQty);
          }
          if (qty < 0 || qty > lineQty + 0.001) {
            throw new HttpError(`Accepted quantity (${qty}) must be between 0 and received quantity (${lineQty})`, 422);
          }
          const rejected = r3(Math.max(0, lineQty - qty));
          totalAccepted = r3(totalAccepted + qty);
          const rate = Number(l.rate ?? 0);
          subtotal = r2(subtotal + qty * rate);
          let wh = defaultWh;
          if (l.vendorWorkOrderLineId) {
            if (!l.vendorWorkOrderLine?.warehouseId) throw new HttpError("Vendor work-order line has no fixed return warehouse", 409);
            const vendorWh = await tx.warehouse.findFirst({ where: { id: l.vendorWorkOrderLine.warehouseId, isActive: true } });
            if (!vendorWh) throw new HttpError("Vendor line's return warehouse is inactive", 409);
            wh = vendorWh;
          }

          if (qty > 0) {
            await postMovement(
              { itemId: l.itemId, warehouseId: wh.id, date: dateOf(g.date), refType: "GRN", refId: g.id, refNo: g.number, qtyIn: qty },
              tx,
            );
          }
          await tx.grnLine.update({ where: { id: l.id }, data: { qtyAccepted: qty, qtyRejected: rejected } });

          if (qty > 0 && rate > 0) {
            const it = await tx.item.findUnique({ where: { id: l.itemId } });
            if (it && Number(it.purchaseRate ?? 0) !== rate) {
              await tx.item.update({ where: { id: l.itemId }, data: { purchaseRate: rate } });
              await tx.itemRateHistory.create({
                data: { itemId: l.itemId, purchaseRate: rate, saleRate: it.saleRate ?? null, source: "GRN", refNo: g.number, changedById: user.id },
              });
            }
          }

          if (g.poId && qty > 0) {
            if (l.poLineId) {
              const poLine = poLines.find((pl) => pl.id === l.poLineId);
              if (!poLine || poLine.itemId !== l.itemId) throw new HttpError("GRN line does not match its linked PO line", 409);
              const remaining = poRemaining.get(poLine.id) ?? 0;
              if (qty > remaining + 0.001) throw new HttpError(`Accepted quantity exceeds PO line remaining quantity ${remaining}`, 422);
              poRemaining.set(poLine.id, r3(remaining - qty));
              await tx.purchaseOrderLine.update({ where: { id: poLine.id }, data: { qtyReceived: { increment: qty } } });
            } else {
              const matching = poLines
                .filter((pl) => pl.itemId === l.itemId)
                .map((pl) => ({ id: pl.id, capacity: poRemaining.get(pl.id) ?? 0 }));
              for (const step of distributeAcrossLines(matching, qty)) {
                poRemaining.set(step.id, r3((poRemaining.get(step.id) ?? 0) - step.delta));
                await tx.purchaseOrderLine.update({
                  where: { id: step.id },
                  data: { qtyReceived: { increment: step.delta } },
                });
              }
            }
          }
          await applyVendorGrnLineAcceptance(
            tx,
            g.id,
            l,
            qty,
            rejected,
            optionalStr(rejectionReasonMap[String(l.id)]),
            user.email,
          );
        }

        if (g.lines.length > 0 && totalAccepted <= 0) {
          await tx.gRN.update({ where: { id }, data: { status: "REJECTED" } });
        }
        // Dr Stock (1300) / Cr GRN Clearing (2110) — cleared when the vendor bill posts
        await autoJournalGrn({ number: g.number, date: dateOf(g.date), subtotal }, tx);

        if (g.poId) {
          const po = await tx.purchaseOrder.findUnique({ where: { id: g.poId }, include: { lines: true } });
          if (po) {
            const allDone = po.lines.every((l) => Number(l.qtyReceived) >= Number(l.qty) - 0.001);
            const anyRec = po.lines.some((l) => Number(l.qtyReceived) > 0);
            await tx.purchaseOrder.update({
              where: { id: g.poId },
              data: { status: allDone ? "RECEIVED" : anyRec ? "PARTIALLY_RECEIVED" : po.status },
            });
          }
        }
        await audit(user.email, "ACCEPT", "GRN", id, tx);
      });
      return ok({ id });
    }

    case "grn/reject": {
      const linked = await prisma.gRN.findUnique({ where: { id }, select: { vendorWorkOrderId: true } });
      if (linked?.vendorWorkOrderId) {
        return bad("Use GRN Accept with accepted quantity 0 for vendor lines so every rejected part gets a traceable disposition", 409);
      }
      const claim = await prisma.gRN.updateMany({ where: { id, status: "PENDING" }, data: { status: "REJECTED" } });
      if (claim.count !== 1) {
        const exists = await prisma.gRN.findUnique({ where: { id }, select: { status: true } });
        if (!exists) return bad("GRN not found", 404);
        return bad(`Cannot reject a ${exists.status} GRN`, 409);
      }
      await audit(user.email, "REJECT", "GRN", id);
      return ok({ id });
    }

    case "purchase-returns/process": {
      await prisma.$transaction(async (tx) => {
        const pr = await tx.purchaseReturn.findUnique({ where: { id }, include: { lines: true } });
        if (!pr) throw new HttpError("Purchase return not found", 404);
        if (pr.status === "PROCESSED" || pr.status === "CANCELLED") {
          throw new HttpError(`Purchase return is already ${pr.status}`, 409);
        }
        const claim = await tx.purchaseReturn.updateMany({
          where: { id, status: { in: ["DRAFT", "APPROVED"] } },
          data: { status: "PROCESSED" },
        });
        if (claim.count !== 1) throw new HttpError("Purchase return already processed", 409);

        const wh = await requireWarehouse("WH-RM", tx);
        for (const l of pr.lines) {
          await postMovement(
            { itemId: l.itemId, warehouseId: wh.id, date: dateOf(pr.date), refType: "GRN_RETURN", refId: pr.id, refNo: pr.number, qtyOut: Number(l.qty) },
            tx,
          );
        }
        const billedCount = await tx.vendorBill.count({
          where: { grnId: pr.grnId, status: { in: ["POSTED", "PARTIALLY_PAID", "PAID"] } },
        });
        await autoJournalPurchaseReturn(
          {
            number: pr.number,
            date: dateOf(pr.date),
            subtotal: Number(pr.subtotal),
            cgst: Number(pr.cgst),
            sgst: Number(pr.sgst),
            igst: Number(pr.igst),
            total: Number(pr.total),
            unbilledGrn: billedCount === 0,
          },
          tx,
        );
        await audit(user.email, "PROCESS", "PurchaseReturn", id, tx);
      });
      return ok({ id });
    }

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

    case "stock-entries/post": {
      await prisma.$transaction(async (tx) => {
        const se = await tx.stockEntry.findUnique({ where: { id }, include: { lines: true } });
        if (!se) throw new HttpError("Stock entry not found", 404);
        if (se.status !== "DRAFT") throw new HttpError("Already posted or cancelled", 409);
        const claim = await tx.stockEntry.updateMany({ where: { id, status: "DRAFT" }, data: { status: "POSTED" } });
        if (claim.count !== 1) throw new HttpError("Stock entry already posted", 409);

        for (const l of se.lines) {
          const qty = Number(l.qty);
          if (qty === 0) continue;
          await postMovement(
            {
              itemId: l.itemId,
              warehouseId: se.warehouseId,
              date: dateOf(se.date),
              refType: se.type,
              refId: se.id,
              refNo: se.number,
              qtyIn: qty > 0 ? qty : 0,
              qtyOut: qty < 0 ? -qty : 0,
            },
            tx,
          );
        }
        await audit(user.email, "POST", "StockEntry", id, tx);
      });
      return ok({ id });
    }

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

    case "quality/result":  {
      const verdictParsed = qcVerdictSchema.safeParse(body.result);
      if (!verdictParsed.success) {
        return bad("Explicit result ('PASS' or 'FAIL') is required", 400);
      }
      const verdict: QcResult = verdictParsed.data;
      const lineVerdictParsed = body.lineResult !== undefined ? qcVerdictSchema.safeParse(body.lineResult) : null;
      const lineVerdict: QcResult = lineVerdictParsed?.success ? lineVerdictParsed.data : verdict;

      await prisma.$transaction(async (tx) => {
        const qc = await tx.qualityCheck.findUnique({ where: { id }, include: { lines: { select: { id: true } } } });
        if (!qc) throw new HttpError("Quality check not found", 404);
        if (qc.result !== "PENDING") throw new HttpError(`Quality check is already recorded as ${qc.result}`, 409);
        const claim = await tx.qualityCheck.updateMany({
          where: { id, result: "PENDING" },
          data: { result: verdict },
        });
        if (claim.count !== 1) throw new HttpError("Quality check already recorded", 409);
        if (qc.lines.length) {
          await tx.qualityCheckLine.updateMany({ where: { qcId: id }, data: { result: lineVerdict } });
        }
        await audit(user.email, "RESULT", "QualityCheck", id, tx);
      });
      return ok({ id, result: verdict });
    }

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

    case "issue-slips/consume": {
      const qtyMap = recordField(body, "qty");
      await prisma.$transaction(async (tx) => {
        const slip = await tx.issueSlip.findUnique({ where: { id }, include: { lines: true } });
        if (!slip) throw new HttpError("Issue slip not found", 404);
        if (slip.status !== "ISSUED") throw new HttpError("Only an issued slip can be consumed", 409);
        const claim = await tx.issueSlip.updateMany({
          where: { id, status: "ISSUED" },
          data: { status: "CONSUMED" },
        });
        if (claim.count !== 1) throw new HttpError("Issue slip was already consumed", 409);

        const bayWh = await requireWarehouse("WH-BAY", tx);
        for (const l of slip.lines) {
          const rawQ = qtyMap[String(l.id)];
          const q = rawQ !== undefined && rawQ !== "" && rawQ !== null ? r3(num(rawQ)) : r3(Number(l.qty));
          if (q < 0) throw new HttpError("Consumed quantity cannot be negative", 422);
          if (q > Number(l.qty) + 0.001) {
            throw new HttpError(`Consumed quantity (${q}) cannot exceed issued quantity (${Number(l.qty)})`, 422);
          }
          if (q > 0) {
            await postMovement(
              { itemId: l.itemId, warehouseId: bayWh.id, date: businessDay(), refType: "BAY_CONSUME", refId: slip.id, refNo: slip.number, qtyOut: q, notes: `Consumed at ${slip.bay}` },
              tx,
            );
          }
        }
        await audit(user.email, "CONSUME", "IssueSlip", id, tx);
      });
      return ok({ id });
    }

    case "leaves/approve": {
      if (!isManager(user)) return bad("Only Admin/Manager can approve leaves", 403);
      const claim = await prisma.leaveRequest.updateMany({ where: { id, status: "PENDING" }, data: { status: "APPROVED" } });
      if (claim.count !== 1) {
        const exists = await prisma.leaveRequest.findUnique({ where: { id }, select: { status: true } });
        if (!exists) return bad("Leave request not found", 404);
        return bad(`Leave request is already ${exists.status}`, 409);
      }
      await audit(user.email, "APPROVE", "LeaveRequest", id);
      return ok({ id });
    }

    case "leaves/reject": {
      if (!isManager(user)) return bad("Only Admin/Manager can reject leaves", 403);
      const claim = await prisma.leaveRequest.updateMany({ where: { id, status: "PENDING" }, data: { status: "REJECTED" } });
      if (claim.count !== 1) {
        const exists = await prisma.leaveRequest.findUnique({ where: { id }, select: { status: true } });
        if (!exists) return bad("Leave request not found", 404);
        return bad(`Leave request is already ${exists.status}`, 409);
      }
      await audit(user.email, "REJECT", "LeaveRequest", id);
      return ok({ id });
    }

    case "leads/status": {
      const parsed = leadStatusSchema.safeParse(body.status ?? "CONTACTED");
      if (!parsed.success) return bad("Invalid lead status");
      const status: LeadStatus = parsed.data;
      await prisma.lead.update({ where: { id }, data: { status } });
      await audit(user.email, "STATUS", "Lead", id);
      return ok({ id });
    }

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
      if (
        body.workStatus === "NOT_STARTED" ||
        body.workStatus === "IN_PROGRESS" ||
        body.workStatus === "TESTING" ||
        body.workStatus === "COMPLETED"
      ) {
        data.workStatus = body.workStatus as WorkStatus;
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
      await prisma.$transaction(async (tx) => {
        const jc = await tx.jobcard.findUnique({ where: { id } });
        if (!jc) throw new HttpError("Jobcard not found", 404);
        const denied = await jobcardAccessError(user, jc, tx);
        if (denied) throw denied;
        if (jc.status === "CANCELLED" || jc.status === "COMPLETED") {
          throw new HttpError(`Jobcard is already ${jc.status}`, 409);
        }
        if (!(Number(jc.qtyProduced) > 0)) {
          throw new HttpError("No production recorded yet — complete at least one production batch for this project before closing it", 400);
        }
        const openOperations = await tx.jobcardOperation.findMany({
          where: { jobcardId: id, status: { notIn: ["COMPLETED", "SKIPPED"] } },
          select: { id: true, processName: true, assignees: { where: { status: { notIn: ["COMPLETED", "CANCELLED"] } }, select: { id: true } } },
        });
        if (openOperations.length) {
          throw new HttpError(`Operations still open: ${openOperations.map((op) => op.processName).join(", ")}. Complete and approve every operator task first.`, 409);
        }
        const openVendorOrders = await tx.vendorWorkOrder.count({
          where: { jobcardId: id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
        });
        if (openVendorOrders) {
          throw new HttpError(`${openVendorOrders} linked vendor work order(s) are still open. Complete their delivery, GRN and rejection disposition first.`, 409);
        }
        const open = await tx.assignment.findMany({
          where: { attachment: { refType: "JOBCARD", refId: id }, status: { notIn: ["COMPLETED", "CANCELLED"] } },
          include: { department: { select: { name: true } } },
        });
        if (open.length) {
          const byDept: Record<string, number> = {};
          for (const o of open) {
            const name = o.department?.name || "Unassigned department";
            byDept[name] = (byDept[name] || 0) + 1;
          }
          const detail = Object.entries(byDept).map(([n, c]) => `${n} (${c})`).join(", ");
          throw new HttpError(
            `${open.length} assignment(s) are still open — ${detail}. Every department must finish its pages before the project can be completed.`,
            400,
          );
        }
        const claim = await tx.jobcard.updateMany({
          where: { id, status: { notIn: ["COMPLETED", "CANCELLED"] } },
          data: { status: "COMPLETED", workStatus: "COMPLETED" },
        });
        if (claim.count !== 1) throw new HttpError("Jobcard status changed concurrently", 409);
        await audit(user.email, "COMPLETE", "Jobcard", id, tx);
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
      const denied = await jobcardAccessError(user, jc);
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
      await prisma.jobcard.update({ where: { id }, data: { status: requested as JobcardStatus } });
      await audit(user.email, "STATUS", "Jobcard", id);
      return ok({ id });
    }

    case "vendor-bills/post": {
      await prisma.$transaction(async (tx) => {
        const vb = await tx.vendorBill.findUnique({ where: { id } });
        if (!vb) throw new HttpError("Vendor bill not found", 404);
        if (vb.status !== "DRAFT") throw new HttpError("Only draft vendor bills can be posted", 409);
        if (vb.grnId) {
          const other = await tx.vendorBill.findFirst({
            where: { grnId: vb.grnId, id: { not: vb.id }, status: { in: ["POSTED", "PARTIALLY_PAID", "PAID"] } },
            select: { number: true },
          });
          if (other) throw new HttpError(`Linked GRN is already billed by ${other.number}`, 409);
        }
        const claim = await tx.vendorBill.updateMany({ where: { id, status: "DRAFT" }, data: { status: "POSTED" } });
        if (claim.count !== 1) throw new HttpError("Vendor bill already posted", 409);

        const grnSubtotal = vb.grnId ? await grnAcceptedSubtotal(vb.grnId, tx) : null;
        await autoJournalVendorBill(
          {
            number: vb.number,
            date: dateOf(vb.date),
            subtotal: r2(Number(vb.subtotal)),
            gstTotal: r2(Number(vb.gstTotal)),
            total: r2(Number(vb.total)),
            grnSubtotal,
          },
          tx,
        );
        await audit(user.email, "POST", "VendorBill", id, tx);
      });
      return ok({ id });
    }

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
        if (vb.status !== "POSTED" && vb.status !== "PARTIALLY_PAID") {
          throw new HttpError("Only posted bills can be paid", 409);
        }
        const outstanding = r2(Number(vb.total) - Number(vb.amountPaid));
        if (amount > outstanding + 0.01) {
          throw new HttpError(`Pay amount exceeds outstanding ${outstanding.toFixed(2)}`, 400);
        }
        const paid = r2(Number(vb.amountPaid) + amount);
        const nextStatus = paid >= Number(vb.total) - 0.01 ? "PAID" : "PARTIALLY_PAID";
        const claim = await tx.vendorBill.updateMany({
          where: { id, status: vb.status, amountPaid: vb.amountPaid },
          data: { amountPaid: paid, status: nextStatus },
        });
        if (claim.count !== 1) throw new HttpError("Vendor bill changed concurrently; refresh and retry", 409);

        const number = await nextNumber("PAY", tx);
        await tx.payment.create({
          data: {
            number,
            date: payDate,
            direction: "PAYMENT",
            partyId: vb.partyId,
            amount,
            mode,
            reference: optionalStr(body.reference),
            notes: `Vendor bill ${vb.number}`,
          },
        });
        await autoJournalPayment({ number, date: payDate, direction: "PAYMENT", amount, mode }, tx);
        await audit(user.email, "PAY", "VendorBill", id, tx);
      });
      return ok({ id });
    }

    case "vendor-bills/cancel": {
      await prisma.$transaction(async (tx) => {
        const vb = await tx.vendorBill.findUnique({ where: { id } });
        if (!vb) throw new HttpError("Vendor bill not found", 404);
        if (vb.status === "PAID" || vb.status === "PARTIALLY_PAID") {
          throw new HttpError("Cannot cancel a bill that has recorded payments", 409);
        }
        if (vb.status === "CANCELLED") throw new HttpError("Vendor bill is already cancelled", 409);
        const wasPosted = vb.status === "POSTED";
        const claim = await tx.vendorBill.updateMany({
          where: { id, status: vb.status },
          data: { status: "CANCELLED" },
        });
        if (claim.count !== 1) throw new HttpError("Vendor bill changed concurrently", 409);
        if (wasPosted) {
          const grnSubtotal = vb.grnId ? await grnAcceptedSubtotal(vb.grnId, tx) : null;
          await autoJournalVendorBillCancel(
            {
              number: vb.number,
              date: businessDay(),
              subtotal: r2(Number(vb.subtotal)),
              gstTotal: r2(Number(vb.gstTotal)),
              total: r2(Number(vb.total)),
              grnSubtotal,
            },
            tx,
          );
        }
        await audit(user.email, "CANCEL", "VendorBill", id, tx);
      });
      return ok({ id });
    }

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
