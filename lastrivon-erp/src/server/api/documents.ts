import type { Priority } from "@prisma/client";
import { prisma, type DbClient } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { HttpError, audit, bad, dateOf, isRecord, num, ok, optionalDate, optionalStr, posInt } from "@/lib/api";
import { nextNumber } from "@/lib/numbering";
import { computeTotals } from "@/lib/tax";
import { postMovement } from "@/lib/stock";
import { explodeBom } from "@/lib/bom";
import { autoJournalPayment } from "@/lib/journal";
import { isJobcardScopedRole, jobcardAccessError } from "@/lib/scoping";
import { resolveDispatchTransactionLink, resolveInvoiceTransactionLink, resolveJobcardTransactionLink } from "./jobworkTransactions";
import { resolveQualitySource } from "./qualitySource";
import { createGrn } from "./grnFlow";
import { createPurchaseReturn, createSalesReturn } from "./returns";
import { createQuotation, createSalesOrder, invoiceHeaderDefaults } from "./salesFlow";
import { DISPATCHABLE_INVOICE_STATUSES, invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";
import { paymentModeSchema, prioritySchema } from "@/lib/validation";
import { isProcessStage } from "@/lib/processStages";
import { createPurchaseOrder } from "./purchaseFlow";
import { createStockEntry } from "./stockEntryFlow";
import { createVendorBill } from "./apMatch";
import { createProductionBatch } from "./productionCreate";
import { assertWorkOrderTarget, resolveWorkOrderLinks, workOrderBomNote, workOrderCreateDetails } from "./workOrders";
import {
  distributeAcrossLines,
  itemGstMap,
  linesOf,
  r2,
  r3,
  recalcInvoiceStatus,
  requireWarehouse,
  resolveGstRate,
  sumQtyByItem,
} from "./helpers";

// Round 3 · B9a dispatchFulfilment: billedChallanQtyByItem / billedChallanDispatchError moved to
// @/lib/fulfilment (shared with actions.ts and the dispatch module) and stay exported from here,
// with billedServiceSpareQtyByItem (issued chargeable service spares billed on an invoice).
import { billedChallanDispatchError, billedChallanQtyByItem, billedServiceSpareQtyByItem } from "@/lib/fulfilment";
import { createDispatch } from "./fulfilment";
export { billedChallanDispatchError, billedChallanQtyByItem, billedServiceSpareQtyByItem };
// Round 3 · B9b invoiceFromDispatch: the invoice create path (createInvoiceTx, the dispatchId path).
import { createInvoice } from "./dispatchBilling";
// Round 3 · B10 financeCore: books-lock entry guard for dated financial / stock documents.
import { assertCreateBooksOpen } from "./booksGuard";
import { drawJobworkLotsTx } from "./lots";

export async function createDoc(
  resource: string,
  body: Record<string, unknown>,
  user: SessionUser,
  /** Internal callers only: the RFQ whose award raises a purchase order (lets it claim its indent's lines). */
  opts: { rfqId?: number | null } = {},
): Promise<Response> {
  const lines = linesOf(body);
  const partyId = posInt(body.partyId);
  const date = dateOf(body.date);
  // Round 3 · B10: 409 when a dated financial / stock document falls inside locked books.
  await assertCreateBooksOpen(resource, date);

  switch (resource) {
    case "quotations":
      // Round 3 · B5 salesGates: active customer, validity, DRAFT under requireQuotationApproval, salesperson.
      return createQuotation(body, user);

    case "sales-orders":
      // Round 3 · B5 salesGates: active customer, customer PO, delivery date, salesperson.
      return createSalesOrder(body, user);

    case "invoices":
      // Round 3 · B9b invoiceFromDispatch: every invoice rule lives in createInvoiceTx (./dispatchBilling),
      // shared with delivery-challan billing; a dispatchId bills the lines of a dispatched challan.
      return createInvoice(body, user);

    case "dispatch":
      // Round 3 · B9a dispatchFulfilment: draft-aware SO cap, store-kind guard, per-line stock + ATP,
      // SO line links and the pre-dispatch inspection live in ./fulfilment.
      return createDispatch(body, user);

    case "sales-returns":
      return createSalesReturn(body, user);

    case "purchase-orders":
      // Round 3 · B1: supplier / indent / tolerance / project rules live in purchaseFlow.ts.
      return createPurchaseOrder(body, user, opts);

    case "grn":
      // Round 3 · B2: supplier document guard, receipt tolerance, line store / batch and the inward QC gate.
      return createGrn(body, user);

    case "purchase-returns":
      return createPurchaseReturn(body, user);

    case "journals": {
      const ls = lines
        .map((l) => ({
          accountId: posInt(l.accountId),
          debit: r2(num(l.debit)),
          credit: r2(num(l.credit)),
          notes: optionalStr(l.notes),
        }))
        .filter((l): l is typeof l & { accountId: number } => Boolean(l.accountId) && (l.debit > 0 || l.credit > 0));
      if (ls.some((l) => l.debit < 0 || l.credit < 0)) return bad("Debit and credit amounts must be non-negative");
      if (ls.some((l) => l.debit > 0 && l.credit > 0)) {
        return bad("A journal line cannot carry both a debit and a credit; split it into separate lines", 422);
      }
      if (ls.length < 2) return bad("A journal entry requires at least two lines");

      const doc = await prisma.$transaction(async (tx) => {
        const acctIds = [...new Set(ls.map((l) => l.accountId))];
        const accs = await tx.account.findMany({
          where: { id: { in: acctIds } },
          select: { id: true, code: true, name: true, isGroup: true, isActive: true },
        });
        for (const a of accs) {
          if (a.isGroup || !a.isActive) {
            throw new HttpError(`Account ${a.code} ${a.name} is a group/heading or inactive account — post to a leaf account instead`, 422);
          }
        }
        if (accs.length !== acctIds.length) throw new HttpError("One of the accounts does not exist", 422);
        const number = await nextNumber("JE", tx);
        const created = await tx.journalEntry.create({
          data: { number, date, narration: optionalStr(body.narration), status: "DRAFT", lines: { create: ls } },
        });
        await audit(user.email, "CREATE", "JournalEntry", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "payments": {
      const direction = body.direction === "PAYMENT" ? "PAYMENT" : "RECEIPT";
      const modeParsed = paymentModeSchema.safeParse(body.paymentMode ?? body.mode ?? "BANK");
      if (!modeParsed.success) return bad("Invalid payment mode");
      const mode = modeParsed.data;
      const invoiceId = posInt(body.invoiceId);
      const rawAllocs = Array.isArray(body.allocations) ? body.allocations : [];
      const allocations = rawAllocs
        .filter((x): x is Record<string, unknown> => isRecord(x))
        .map((x) => ({ invoiceId: posInt(x.invoiceId), amount: r2(num(x.amount)) }))
        .filter((x): x is { invoiceId: number; amount: number } => Boolean(x.invoiceId) && x.amount > 0);
      const allocTotal = r2(allocations.reduce((s, x) => s + x.amount, 0));
      const rawAmount = r2(num(body.amount));
      const amount = rawAmount > 0 ? rawAmount : allocTotal;
      if (amount <= 0) return bad("Payment amount must be greater than 0");
      if (allocations.length > 0 && rawAmount > 0 && Math.abs(rawAmount - allocTotal) > 0.01) {
        return bad(`Payment amount (${rawAmount.toFixed(2)}) must equal the sum of invoice allocations (${allocTotal.toFixed(2)})`);
      }

      const doc = await prisma.$transaction(async (tx) => {
        let resolvedPartyId = partyId;
        if (invoiceId) {
          if (direction !== "RECEIPT") {
            throw new HttpError("Sales invoice payments apply only to customer receipts", 400);
          }
          const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId } });
          if (!inv) throw new HttpError("Invoice not found", 404);
          if (!OPEN_INVOICE_STATUSES.includes(inv.status)) {
            throw new HttpError("Invoice is not payable", 409);
          }
          resolvedPartyId = inv.partyId;
        }
        if (!resolvedPartyId) throw new HttpError("Select a party", 400);

        const number = await nextNumber("PAY", tx);
        const created = await tx.payment.create({
          data: {
            number,
            date,
            direction,
            partyId: resolvedPartyId,
            invoiceId: allocations.length ? null : invoiceId,
            amount,
            mode,
            reference: optionalStr(body.reference),
            notes: optionalStr(body.notes),
          },
        });

        if (allocations.length) {
          if (direction !== "RECEIPT") {
            throw new HttpError("Sales invoice allocations apply only to customer receipts", 400);
          }
          // Aggregate per invoiceId so duplicate rows in one request cannot bypass overpayment guard
          const perInvoice = new Map<number, number>();
          for (const al of allocations) {
            perInvoice.set(al.invoiceId, r2((perInvoice.get(al.invoiceId) ?? 0) + al.amount));
          }
          for (const [invId, totalAlloc] of perInvoice) {
            const inv = await tx.salesInvoice.findUnique({ where: { id: invId } });
            if (!inv || !OPEN_INVOICE_STATUSES.includes(inv.status)) {
              throw new HttpError(`Invoice #${invId} is not payable`, 409);
            }
            if (inv.partyId !== resolvedPartyId) {
              throw new HttpError(`Invoice ${inv.number} belongs to another party`, 400);
            }
            const outstanding = invoiceOutstanding(inv);
            if (totalAlloc > outstanding + 0.01) {
              throw new HttpError(
                `Allocation exceeds outstanding on ${inv.number}: outstanding ${outstanding.toFixed(2)}, allocated ${totalAlloc.toFixed(2)}`,
                400,
              );
            }
            const lock = await tx.salesInvoice.updateMany({
              where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned },
              data: { amountPaid: r2(Number(inv.amountPaid) + totalAlloc) },
            });
            if (lock.count !== 1) throw new HttpError(`Invoice ${inv.number} changed concurrently; refresh and retry`, 409);
            await tx.paymentAllocation.create({ data: { paymentId: created.id, invoiceId: inv.id, amount: totalAlloc } });
            await tx.invoicePayment.create({
              data: { invoiceId: inv.id, date, amount: totalAlloc, mode, reference: optionalStr(body.reference) },
            });
            await recalcInvoiceStatus(inv.id, tx);
          }
        } else if (invoiceId) {
          const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId } });
          if (!inv) throw new HttpError("Invoice not found", 404);
          const outstanding = invoiceOutstanding(inv);
          if (amount > outstanding + 0.01) {
            throw new HttpError(`Payment exceeds outstanding ${outstanding.toFixed(2)} on ${inv.number}`, 400);
          }
          const lock = await tx.salesInvoice.updateMany({
            where: { id: inv.id, amountPaid: inv.amountPaid, amountReturned: inv.amountReturned },
            data: { amountPaid: r2(Number(inv.amountPaid) + amount) },
          });
          if (lock.count !== 1) throw new HttpError(`Invoice ${inv.number} changed concurrently; refresh and retry`, 409);
          await tx.invoicePayment.create({
            data: { invoiceId, date, amount, mode, reference: optionalStr(body.reference) },
          });
          await recalcInvoiceStatus(invoiceId, tx);
        }

        // Always journal cash/bank movement (including unallocated on-account payments/receipts)
        await autoJournalPayment({ number, date, direction, amount, mode }, tx);
        await audit(user.email, "CREATE", "Payment", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "stock-entries":
      // Round 3 · B4: reason codes, creator and the legacy rules live in stockEntryFlow.ts.
      return createStockEntry(body, user);

    case "jobcards": {
      if (user.role === "DEPARTMENT_HEAD") return bad("Department Heads cannot create jobcards; ask a Project Engineer or Manager", 403);
      // Accept both `operations` and `lines` (DocForm submits line items under `lines`)
      const rawOps = Array.isArray(body.operations) ? body.operations : Array.isArray(body.lines) ? body.lines : [];
      const parsedOps = rawOps
        .filter((o): o is Record<string, unknown> => isRecord(o))
        .map((o) => ({
          processName: optionalStr(o.processName) ?? "",
          // Optional Process-master link: stage, department and approval default from the master.
          processId: o.processId !== undefined && o.processId !== null && o.processId !== "" ? posInt(o.processId) ?? -1 : null,
          stage: optionalStr(o.stage),
          departmentId: o.departmentId !== undefined && o.departmentId !== null && o.departmentId !== "" ? posInt(o.departmentId) ?? -1 : null,
          requiresApproval: o.requiresApproval === undefined || o.requiresApproval === null || o.requiresApproval === ""
            ? null
            : o.requiresApproval === true || o.requiresApproval === "true" || o.requiresApproval === "1",
          instructions: optionalStr(o.instructions),
          machineName: optionalStr(o.machineName),
          assignedTo: optionalStr(o.assignedTo),
          estimatedHours: o.estimatedHours !== undefined && o.estimatedHours !== "" && o.estimatedHours !== null ? num(o.estimatedHours) : null,
          // Round 3 · B6: inline inspection on this operation (B7 raises the in-process QC).
          inspectionRequired: o.inspectionRequired === true || o.inspectionRequired === "true" || o.inspectionRequired === "1",
        }))
        .filter((o) => o.processName !== "" || o.processId !== null);
      if (parsedOps.some((o) => o.processId === -1)) return bad("An operation references an invalid process", 422);
      if (parsedOps.some((o) => o.departmentId === -1)) return bad("An operation references an invalid department", 422);
      if (parsedOps.some((o) => o.stage !== null && !isProcessStage(o.stage))) return bad("An operation has an unknown workflow stage", 422);
      if (parsedOps.some((o) => o.estimatedHours !== null && (o.estimatedHours < 0 || o.estimatedHours > 10000))) {
        return bad("Estimated hours must be between 0 and 10000", 422);
      }

      const qtyOrdered = r3(num(body.qtyOrdered));
      if (qtyOrdered <= 0) return bad("Ordered quantity must be greater than 0");
      const priority: Priority = prioritySchema.safeParse(body.priority).success
        ? (body.priority as Priority)
        : "MEDIUM";
      const startDate = optionalDate(body.startDate);
      const endDate = optionalDate(body.endDate);
      if (startDate && endDate && endDate < startDate) {
        return bad("End date cannot be before start date", 422);
      }
      const assignedOperatorId = posInt(body.assignedOperatorId);
      // A Project Engineer always owns the jobcards they create (cannot assign them to another engineer).
      const projectEngineerId =
        user.role === "PROJECT_ENGINEER" ? user.id : posInt(body.projectEngineerId) ?? null;
      // Optional BOM the job was planned from (BOM planner link): stored as Jobcard.bomId and
      // recorded as a "BOM" note on the jobcard timeline.
      const hasBom = body.bomId !== undefined && body.bomId !== null && body.bomId !== "";
      const bomId = hasBom ? posInt(body.bomId) : null;
      if (hasBom && !bomId) return bad("Invalid BOM", 422);

      const doc = await prisma.$transaction(async (tx) => {
        // Round 3 · B6 workOrders: BOM rules (inactive alternate, approval), project and SO-line links.
        const links = await resolveWorkOrderLinks(tx, body, bomId, user);
        const bom = links.bom;
        const processIds = [...new Set(parsedOps.map((o) => o.processId).filter((id): id is number => id !== null))];
        const masters = processIds.length
          ? await tx.process.findMany({ where: { id: { in: processIds } } })
          : [];
        if (masters.length !== processIds.length) throw new HttpError("An operation references a process that no longer exists", 422);
        const departmentIds = [...new Set(parsedOps.map((o) => o.departmentId).filter((id): id is number => id !== null))];
        if (departmentIds.length) {
          const active = await tx.department.count({ where: { id: { in: departmentIds }, isActive: true } });
          if (active !== departmentIds.length) throw new HttpError("An operation is routed to an inactive department", 422);
        }
        const ops = parsedOps.map((o, i) => {
          const master = o.processId !== null ? masters.find((m) => m.id === o.processId) : undefined;
          return {
            sequence: i + 1,
            processName: o.processName || master?.name || "Operation",
            processId: master?.id ?? null,
            stage: o.stage ?? master?.stage ?? null,
            departmentId: o.departmentId ?? master?.departmentId ?? null,
            requiresApproval: o.requiresApproval ?? master?.requiresApproval ?? false,
            instructions: o.instructions,
            machineName: o.machineName,
            assignedTo: o.assignedTo,
            estimatedHours: o.estimatedHours ?? (master?.standardHours != null ? Number(master.standardHours) : null),
            inspectionRequired: o.inspectionRequired,
            status: "NOT_STARTED" as const,
          };
        });
        if (assignedOperatorId) {
          const op = await tx.user.findUnique({ where: { id: assignedOperatorId }, select: { isActive: true, role: true } });
          if (!op?.isActive || (op.role !== "OPERATOR" && op.role !== "STAFF")) {
            throw new HttpError("Choose an active Operator or Staff member", 422);
          }
        }
        if (projectEngineerId) {
          const eng = await tx.user.findUnique({ where: { id: projectEngineerId }, select: { isActive: true, role: true } });
          if (!eng?.isActive || eng.role !== "PROJECT_ENGINEER") {
            throw new HttpError("Choose an active Project Engineer", 422);
          }
        }
        const transactionLink = await resolveJobcardTransactionLink(tx, {
          transactionId: posInt(body.transactionId),
          inwardMovementId: posInt(body.inwardMovementId),
          partyId,
          itemId: posInt(body.itemId),
          itemDescription: optionalStr(body.itemDescription),
          uom: optionalStr(body.uom),
          lotBatchNo: optionalStr(body.lotBatchNo),
          qtyOrdered,
        });
        const jobItemId = transactionLink ? transactionLink.itemId : posInt(body.itemId) ?? bom?.finishedItemId ?? links.defaultItemId ?? null;
        // BOM and SO line must make this item; duplicate guard (only with BOM + SO line or project).
        await assertWorkOrderTarget(tx, links, jobItemId, user);
        const number = await nextNumber("JC", tx);
        const created = await tx.jobcard.create({
          data: {
            number,
            date,
            partyId: transactionLink?.partyId ?? partyId ?? links.defaultPartyId, // linked cards preserve the original Inward Party
            transactionId: transactionLink?.transactionId ?? null,
            inwardMovementId: transactionLink?.inwardMovementId ?? null,
            lotBatchNo: transactionLink?.lotBatchNo ?? optionalStr(body.lotBatchNo),
            itemId: jobItemId,
            itemDescription: transactionLink
              ? optionalStr(body.itemDescription) ?? transactionLink.inward.itemDescription
              : optionalStr(body.itemDescription) || "Machining job",
            qtyOrdered,
            status: "DRAFT",
            priority,
            remarks: optionalStr(body.remarks),
            projectNumber: optionalStr(body.projectNumber) ?? links.projectCode,
            assemblyNumber: optionalStr(body.assemblyNumber),
            drawingNumber: optionalStr(body.drawingNumber),
            startDate,
            endDate,
            assignedOperatorId,
            projectEngineerId,
            bomId: bom?.id ?? null,
            projectId: links.projectId,
            salesOrderLineId: links.salesOrderLineId,
            operations: { create: ops },
          },
        });
        if (bom) {
          await tx.jobcardNote.create({
            data: { jobcardId: created.id, kind: "BOM", authorId: user.id, body: workOrderBomNote(bom, qtyOrdered, links, user) },
          });
        }
        await audit(user.email, "CREATE", "Jobcard", created.id, tx, { userId: user.id, details: workOrderCreateDetails(links, ops.length) });
        return created;
      });
      return ok({ id: doc.id });
    }

    case "production":
      // Round 3 · B8a issueGates: release / BOM / project gates and the over-production cap — productionCreate.ts.
      return createProductionBatch(body, user);

    case "quality": {
      const rawLines = Array.isArray(body.lines) ? body.lines : [];
      const ls = rawLines
        .filter((l): l is Record<string, unknown> => isRecord(l))
        .map((l) => ({
          parameter: optionalStr(l.parameter) ?? "",
          expected: optionalStr(l.expected),
          actual: optionalStr(l.actual),
          result: l.result === "FAIL" ? ("FAIL" as const) : ("PASS" as const),
        }))
        .filter((l) => l.parameter !== "");

      const doc = await prisma.$transaction(async (tx) => {
        const source = await resolveQualitySource(tx, user, body, "write");
        const number = await nextNumber("QC", tx);
        const created = await tx.qualityCheck.create({
          data: {
            number,
            date,
            refType: source.refType,
            refNo: source.refNo,
            jobcardId: source.jobcardId,
            grnId: source.grnId,
            productionBatchId: source.productionBatchId,
            result: "PENDING",
            inspector: optionalStr(body.inspector),
            remarks: optionalStr(body.remarks),
            lines: { create: ls },
          },
        });
        await audit(user.email, "CREATE", "QualityCheck", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "jobwork": {
      if (!partyId) return bad("Select a vendor");
      const ls = lines
        .map((l) => ({
          itemId: posInt(l.itemId),
          qtySent: r3(num(l.qtySent)),
          rate: l.rate !== undefined && l.rate !== "" && l.rate !== null ? r2(num(l.rate)) : null,
          // Serial-tracked items: the serial numbers leaving for the vendor (lots move only named units).
          serialIds: Array.isArray(l.serialIds) ? l.serialIds.map(posInt).filter((serialId): serialId is number => Boolean(serialId)) : [],
        }))
        .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qtySent > 0);
      if (!ls.length) return bad("Add at least one line with positive quantity");
      if (ls.some((l) => l.rate !== null && l.rate < 0)) return bad("Processing rates cannot be negative", 422);

      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true } });
        if (!party || party.type === "CUSTOMER") throw new HttpError("Select a vendor", 400);
        // Material can leave from any active store (raw stock sits in WH-RM, finished in WH-FG).
        const fromId = posInt(body.warehouseId);
        const wh = fromId
          ? await tx.warehouse.findFirst({ where: { id: fromId, isActive: true } })
          : await requireWarehouse("WH-MAIN", tx);
        if (!wh) throw new HttpError("Select an active warehouse to send material from", 400);
        const number = await nextNumber("JW", tx);
        const created = await tx.jobworkChallan.create({
          data: {
            number,
            date,
            partyId,
            warehouseId: wh.id,
            status: "ISSUED",
            expectedReturnDate: optionalDate(body.expectedReturnDate),
            drawingRef: optionalStr(body.drawingRef),
            notes: optionalStr(body.notes),
            lines: { create: ls.map(({ itemId, qtySent, rate }) => ({ itemId, qtySent, rate })) },
          },
        });
        for (const [index, l] of ls.entries()) {
          // Lot-tracked items: lots leave with the material, before the ledger row (see drawJobworkLotsTx).
          await drawJobworkLotsTx(tx, {
            itemId: l.itemId, warehouseId: wh.id, date, qty: l.qtySent, challanId: created.id, challanNo: number,
            partyId, serialIds: l.serialIds, remarks: `Jobwork challan ${number}`, tag: ls.length > 1 ? `Line ${index + 1}: ` : "",
          }, user);
          await postMovement(
            { itemId: l.itemId, warehouseId: wh.id, date, refType: "JOBWORK_OUT", refId: created.id, refNo: number, qtyOut: l.qtySent },
            tx,
          );
        }
        await audit(user.email, "CREATE", "JobworkChallan", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "vendor-bills":
      // Round 3 · B3 apMatch: supplier-invoice guard, GRN-line matching and the three-way match (./apMatch).
      return createVendorBill(body, user);

    default:
      return bad(`Cannot create unknown resource: ${resource}`, 404);
  }
}
