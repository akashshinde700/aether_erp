import type { Priority, StockEntryType } from "@prisma/client";
import { prisma } from "@/lib/db";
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
import { createPurchaseReturn, createSalesReturn } from "./returns";
import { DISPATCHABLE_INVOICE_STATUSES, invoiceOutstanding, OPEN_INVOICE_STATUSES } from "@/lib/invoice";
import { paymentModeSchema, prioritySchema } from "@/lib/validation";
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

export async function createDoc(
  resource: string,
  body: Record<string, unknown>,
  user: SessionUser,
): Promise<Response> {
  const lines = linesOf(body);
  const partyId = posInt(body.partyId);
  const date = dateOf(body.date);

  switch (resource) {
    case "quotations": {
      if (!partyId) return bad("Select a customer");
      const parsed = lines
        .map((l) => ({
          itemId: posInt(l.itemId),
          description: optionalStr(l.description) ?? "",
          qty: num(l.qty),
          rate: num(l.rate),
          rawGst: l.gstRate,
        }))
        .filter((l) => l.qty > 0 && l.rate >= 0 && (l.itemId || l.description));
      if (!parsed.length) return bad("Add at least one valid line");
      const discount = Math.max(0, num(body.discount));

      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true } });
        if (!party || party.type === "SUPPLIER") throw new HttpError("Select a customer for quotation", 400);
        const rates = await itemGstMap(parsed.map((l) => l.itemId), tx);
        const lineGstRates = parsed.map((l) => resolveGstRate(l.rawGst, l.itemId, rates));
        const taxLines = parsed.map((l, i) => ({
          amount: r2(l.qty * l.rate),
          gstRate: lineGstRates[i],
        }));
        const t = await computeTotals(partyId, taxLines, discount, tx);
        const number = await nextNumber("QTN", tx);
        const created = await tx.quotation.create({
          data: {
            number,
            date,
            validTill: optionalDate(body.validTill),
            partyId,
            status: "SENT",
            subtotal: t.subtotal,
            cgst: t.cgst,
            sgst: t.sgst,
            igst: t.igst,
            discount: t.discount,
            total: t.total,
            notes: optionalStr(body.notes),
            lines: {
              create: parsed.map((l, i) => ({
                itemId: l.itemId,
                description: l.description,
                qty: r3(l.qty),
                rate: r2(l.rate),
                // Persist the rate this line was priced at; converting to a
                // sales order must not re-derive a changed item-master rate.
                gstRate: lineGstRates[i],
                amount: r2(l.qty * l.rate),
              })),
            },
          },
        });
        await audit(user.email, "CREATE", "Quotation", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "sales-orders": {
      if (!partyId) return bad("Select a customer");
      const parsed = lines
        .map((l) => ({
          itemId: posInt(l.itemId),
          description: optionalStr(l.description) ?? "",
          qty: num(l.qty),
          rate: num(l.rate),
          rawGst: l.gstRate,
        }))
        .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0 && l.rate >= 0);
      if (!parsed.length) return bad("Add at least one valid line");
      const discount = Math.max(0, num(body.discount));

      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true } });
        if (!party || party.type === "SUPPLIER") throw new HttpError("Select a customer for sales order", 400);
        const rates = await itemGstMap(parsed.map((l) => l.itemId), tx);
        const ls = parsed.map((l) => ({
          itemId: l.itemId,
          description: l.description,
          qty: r3(l.qty),
          rate: r2(l.rate),
          gstRate: resolveGstRate(l.rawGst, l.itemId, rates),
          amount: r2(l.qty * l.rate),
        }));
        const t = await computeTotals(partyId, ls.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), discount, tx);
        const number = await nextNumber("SO", tx);
        const created = await tx.salesOrder.create({
          data: {
            number,
            date,
            partyId,
            status: "DRAFT",
            subtotal: r2(t.subtotal - t.discount),
            cgst: t.cgst,
            sgst: t.sgst,
            igst: t.igst,
            total: t.total,
            notes: optionalStr(body.notes),
            lines: { create: ls },
          },
        });
        await audit(user.email, "CREATE", "SalesOrder", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "invoices": {
      if (!partyId) return bad("Select a customer");
      const parsed = lines
        .map((l) => ({
          itemId: posInt(l.itemId),
          description: optionalStr(l.description) ?? "",
          qty: num(l.qty),
          rate: num(l.rate),
          rawGst: l.gstRate,
        }))
        .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0 && l.rate >= 0);
      if (!parsed.length) return bad("Add at least one valid line");
      const discount = Math.max(0, num(body.discount));
      const roundOff = r2(num(body.roundOff));
      if (Math.abs(roundOff) > 10) return bad("Round-off must be between -10.00 and +10.00", 422);
      const salesOrderId = posInt(body.salesOrderId);
      const transactionId = posInt(body.transactionId);
      const jobcardId = posInt(body.jobcardId);

      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true, creditDays: true } });
        if (!party || party.type === "SUPPLIER") throw new HttpError("Select a customer", 400);
        const transactionLink = await resolveInvoiceTransactionLink(tx, {
          transactionId,
          jobcardId,
          inwardMovementId: posInt(body.inwardMovementId),
          partyId,
          lines: parsed.map((line) => ({ itemId: line.itemId ?? 0, qty: line.qty })),
        });
        if (salesOrderId) {
          const so = await tx.salesOrder.findUnique({ where: { id: salesOrderId }, include: { lines: true } });
          if (!so) throw new HttpError("Sales order not found", 404);
          if (so.partyId !== partyId && !transactionLink) {
            throw new HttpError(`Sales order ${so.number} belongs to another customer`, 400);
          }
          if (transactionLink && so.partyId !== transactionLink.transaction.outwardPartyId) {
            throw new HttpError(`Linked sales order ${so.number} must belong to the transaction Outward Party; Bill To may be different`, 422);
          }
          if (["DRAFT", "CANCELLED"].includes(so.status)) {
            throw new HttpError(`Confirm the sales order before invoicing (current status: ${so.status})`, 409);
          }
          const ordered = sumQtyByItem(so.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })));
          const priorInvoices = await tx.salesInvoice.findMany({
            where: { salesOrderId, status: { not: "CANCELLED" } },
            include: { lines: true },
          });
          const invoiced = sumQtyByItem(priorInvoices.flatMap((invoice) =>
            invoice.lines.map((line) => ({ itemId: line.itemId, qty: Number(line.qty) })),
          ));
          for (const [itemId, requested] of sumQtyByItem(parsed)) {
            const orderedQty = ordered.get(itemId);
            if (orderedQty === undefined) {
              throw new HttpError(`Item ${itemId} is not on sales order ${so.number}`, 422);
            }
            const already = invoiced.get(itemId) ?? 0;
            if (requested > orderedQty - already + 0.001) {
              throw new HttpError(
                `Invoice exceeds sales order ${so.number} for item ${itemId}: ordered ${orderedQty}, already invoiced ${already}, requested ${requested}`,
                422,
              );
            }
          }
        }
        const rates = await itemGstMap(parsed.map((l) => l.itemId), tx);
        const ls = parsed.map((l) => ({
          itemId: l.itemId,
          description: l.description,
          qty: r3(l.qty),
          rate: r2(l.rate),
          gstRate: resolveGstRate(l.rawGst, l.itemId, rates),
          amount: r2(l.qty * l.rate),
        }));
        const t = await computeTotals(partyId, ls.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), discount, tx);
        const total = r2(t.total + roundOff);
        if (total < 0) throw new HttpError("Invoice total cannot be negative after round-off", 422);
        const number = await nextNumber("INV", tx);
        // Default the due date from the customer's credit days when not supplied.
        const explicitDue = optionalDate(body.dueDate);
        const creditDays = party.creditDays && party.creditDays > 0 ? party.creditDays : 0;
        const dueDate = explicitDue ?? (creditDays > 0 ? new Date(date.getTime() + creditDays * 86_400_000) : null);
        const created = await tx.salesInvoice.create({
          data: {
            number,
            date,
            dueDate,
            partyId,
            salesOrderId,
            transactionId: transactionLink?.transactionId ?? null,
            jobcardId: transactionLink?.jobcardId ?? null,
            billToShiftId: transactionLink?.billToShiftId ?? null,
            status: "DRAFT",
            subtotal: t.subtotal,
            cgst: t.cgst,
            sgst: t.sgst,
            igst: t.igst,
            discount: t.discount,
            roundOff,
            total,
            notes: optionalStr(body.notes),
            lines: { create: ls },
          },
        });
        await audit(user.email, "CREATE", "SalesInvoice", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "dispatch": {
      if (!partyId) return bad("Select a customer for dispatch");
      const ls = lines
        .map((l) => ({ itemId: posInt(l.itemId), qty: r3(num(l.qty)) }))
        .filter((l): l is { itemId: number; qty: number } => Boolean(l.itemId) && l.qty > 0);
      if (!ls.length) return bad("A dispatch challan needs at least one line with positive quantity");
      const invoiceId = posInt(body.invoiceId);
      const salesOrderId = posInt(body.salesOrderId);
      const transactionId = posInt(body.transactionId);
      const jobcardId = posInt(body.jobcardId);

      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId } });
        if (!party || party.type === "SUPPLIER") throw new HttpError("Select a customer for dispatch", 400);
        const transactionLink = await resolveDispatchTransactionLink(tx, {
          transactionId,
          jobcardId,
          inwardMovementId: posInt(body.inwardMovementId),
          partyId,
          lines: ls,
        });

        if (salesOrderId) {
          const so = await tx.salesOrder.findUnique({ where: { id: salesOrderId }, select: { id: true, number: true, partyId: true, status: true } });
          if (!so) throw new HttpError("Sales order not found", 404);
          if (so.partyId !== partyId && !transactionLink) {
            throw new HttpError(`Sales order ${so.number} belongs to another customer`, 400);
          }
          if (transactionLink && so.partyId !== transactionLink.transaction.outwardPartyId) {
            throw new HttpError(`Linked sales order ${so.number} must belong to the transaction Outward Party`, 422);
          }
          if (!["CONFIRMED", "PROCESSING"].includes(so.status)) {
            throw new HttpError(`Dispatch requires a CONFIRMED or PROCESSING sales order (current: ${so.status})`, 409);
          }
        }

        if (invoiceId) {
          const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId }, include: { lines: true } });
          if (!inv) throw new HttpError("Invoice not found", 404);
          if (!DISPATCHABLE_INVOICE_STATUSES.includes(inv.status)) {
            throw new HttpError(`Dispatch requires an issued invoice (current: ${inv.status})`, 409);
          }
          if (transactionLink && (inv.transactionId !== transactionLink.transactionId || inv.jobcardId !== transactionLink.jobcardId)) {
            throw new HttpError(`Invoice ${inv.number} must share the Dispatch transaction and Jobcard links`, 422);
          }
          if (inv.transactionId && !transactionLink) {
            throw new HttpError("Link this Dispatch to the invoice's transaction and Jobcard; do not bypass inward pending", 422);
          }
          // Different Outward and Bill To parties are valid only inside the
          // same explicit transaction. Legacy documents retain the old guard.
          if (inv.partyId !== partyId && !transactionLink) {
            throw new HttpError(`Invoice ${inv.number} belongs to another customer`, 400);
          }

          const invoiced = new Map<number, number>();
          for (const l of inv.lines) invoiced.set(l.itemId, r3((invoiced.get(l.itemId) ?? 0) + Number(l.qty)));
          const prior = await tx.dispatchChallan.findMany({
            where: { invoiceId, status: { not: "CANCELLED" } },
            include: { lines: true },
          });
          const shipped = new Map<number, number>();
          for (const ch of prior) {
            for (const l of ch.lines) shipped.set(l.itemId, r3((shipped.get(l.itemId) ?? 0) + Number(l.qty)));
          }
          // Aggregate duplicate itemId lines within the new dispatch payload
          const requestedByItem = sumQtyByItem(ls);
          for (const [itemId, reqQty] of requestedByItem) {
            const invoicedQty = invoiced.get(itemId);
            if (invoicedQty === undefined) {
              throw new HttpError(`Item ${itemId} is not on invoice ${inv.number} — bill it before dispatching`, 400);
            }
            const already = shipped.get(itemId) ?? 0;
            if (reqQty > invoicedQty - already + 0.001) {
              throw new HttpError(
                `Dispatch exceeds invoice ${inv.number} for item ${itemId}: invoiced ${invoicedQty}, already dispatched ${already}, requested ${reqQty}`,
                400,
              );
            }
          }
        }

        const number = await nextNumber("DC", tx);
        const created = await tx.dispatchChallan.create({
          data: {
            number,
            date,
            partyId,
            salesOrderId,
            invoiceId,
            transactionId: transactionLink?.transactionId ?? null,
            jobcardId: transactionLink?.jobcardId ?? null,
            vehicleNo: optionalStr(body.vehicleNo),
            driverName: optionalStr(body.driverName),
            driverPhone: optionalStr(body.driverPhone),
            ewayBillNo: optionalStr(body.ewayBillNo),
            status: "DRAFT",
            notes: optionalStr(body.notes),
            lines: { create: ls },
          },
        });
        await audit(user.email, "CREATE", "DispatchChallan", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "sales-returns":
      return createSalesReturn(body, user);

    case "purchase-orders": {
      if (!partyId) return bad("Select a supplier");
      const parsed = lines
        .map((l) => ({
          itemId: posInt(l.itemId),
          description: optionalStr(l.description) ?? "",
          qty: r3(num(l.qty)),
          rate: r2(num(l.rate)),
          rawGst: l.gstRate,
        }))
        .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0 && l.rate >= 0);
      if (!parsed.length) return bad("Add at least one valid line");

      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true } });
        if (!party || party.type === "CUSTOMER") throw new HttpError("Select a supplier for purchase order", 400);
        const rates = await itemGstMap(parsed.map((l) => l.itemId), tx);
        const ls = parsed.map((l) => ({
          itemId: l.itemId,
          description: l.description,
          qty: l.qty,
          rate: l.rate,
          gstRate: resolveGstRate(l.rawGst, l.itemId, rates),
          amount: r2(l.qty * l.rate),
        }));
        const subtotal = r2(ls.reduce((s, l) => s + l.amount, 0));
        const gstTotal = r2(ls.reduce((s, l) => s + (l.amount * l.gstRate) / 100, 0));
        const number = await nextNumber("PO", tx);
        const created = await tx.purchaseOrder.create({
          data: {
            number,
            date,
            expectedDate: optionalDate(body.expectedDate),
            partyId,
            status: "DRAFT",
            subtotal,
            gstTotal,
            total: r2(subtotal + gstTotal),
            notes: optionalStr(body.notes),
            lines: { create: ls },
          },
        });
        await audit(user.email, "CREATE", "PurchaseOrder", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "grn": {
      if (!partyId) return bad("Select a supplier");
      const requested = lines
        .map((l) => ({
          itemId: posInt(l.itemId),
          poLineId: posInt(l.poLineId),
          qty: r3(num(l.qty)),
          rate: l.rate !== undefined && l.rate !== "" && l.rate !== null ? r2(num(l.rate)) : null,
        }))
        .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty > 0);
      if (!requested.length) return bad("Add at least one valid line");
      if (requested.some((l) => l.rate !== null && l.rate < 0)) return bad("Line rates cannot be negative", 422);
      const poId = posInt(body.poId);
      if (!poId && requested.some((line) => line.poLineId)) return bad("poLineId requires a purchase order", 422);

      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId }, select: { id: true, type: true } });
        if (!party || party.type === "CUSTOMER") throw new HttpError("Select a supplier", 400);
        const items = await tx.item.findMany({ where: { id: { in: requested.map((line) => line.itemId) } } });
        if (items.length !== new Set(requested.map((line) => line.itemId)).size) throw new HttpError("One or more receipt items do not exist", 404);
        for (const item of items) {
          if (!item.isActive || !["RAW_MATERIAL", "CONSUMABLE", "SEMI_FINISHED"].includes(item.type)) {
            throw new HttpError(`Item ${item.code} is not an active receipt-eligible material`, 422);
          }
        }

        let ls: { itemId: number; poLineId: number | null; qty: number; rate: number | null }[] = requested.map((line) => ({ ...line, poLineId: null }));
        if (poId) {
          const po = await tx.purchaseOrder.findUnique({ where: { id: poId }, include: { lines: true } });
          if (!po) throw new HttpError("Purchase order not found", 404);
          if (po.partyId !== partyId) throw new HttpError(`Purchase order ${po.number} belongs to another supplier`, 400);
          if (!["APPROVED", "PARTIALLY_RECEIVED"].includes(po.status)) {
            throw new HttpError(`Cannot receive goods against a ${po.status} purchase order; approval is required`, 409);
          }
          const priorGrns = await tx.gRN.findMany({ where: { poId, status: { in: ["PENDING", "ACCEPTED"] } }, include: { lines: true } });
          const reserved = new Map<number, number>();
          for (const grn of priorGrns) for (const line of grn.lines) {
            // Accepted quantity is already represented by POLine.qtyReceived;
            // only pending receipts consume the remaining reservation balance.
            if (grn.status !== "PENDING" || !line.poLineId) continue;
            reserved.set(line.poLineId, r3((reserved.get(line.poLineId) ?? 0) + Number(line.qty)));
          }
          // Legacy pending rows without poLineId still hold quantity. Reserve
          // them across matching lines so a new linked GRN cannot bypass them.
          for (const grn of priorGrns) for (const line of grn.lines) {
            if (grn.status !== "PENDING" || line.poLineId || Number(line.qty) <= 0) continue;
            const matching = po.lines
              .filter((candidate) => candidate.itemId === line.itemId)
              .map((candidate) => ({
                id: candidate.id,
                capacity: Math.max(0, Number(candidate.qty) - Number(candidate.qtyReceived) - (reserved.get(candidate.id) ?? 0)),
              }));
            for (const step of distributeAcrossLines(matching, Number(line.qty))) {
              reserved.set(step.id, r3((reserved.get(step.id) ?? 0) + step.delta));
            }
          }
          const requestedByPoLine = new Map<number, number>();
          ls = requested.map((line) => {
            let poLine = line.poLineId ? po.lines.find((candidate) => candidate.id === line.poLineId) : undefined;
            if (line.poLineId && !poLine) throw new HttpError(`PO line ${line.poLineId} does not belong to ${po.number}`, 422);
            if (poLine && poLine.itemId !== line.itemId) throw new HttpError(`GRN item does not match PO line ${poLine.id}`, 422);
            if (!poLine) {
              const candidates = po.lines.filter((candidate) => candidate.itemId === line.itemId);
              if (candidates.length !== 1) {
                throw new HttpError(`Select an explicit poLineId for item ${line.itemId} on ${po.number}; automatic lineage is ambiguous`, 422);
              }
              poLine = candidates[0];
            }
            const alreadyRequested = requestedByPoLine.get(poLine.id) ?? 0;
            requestedByPoLine.set(poLine.id, r3(alreadyRequested + line.qty));
            return { itemId: line.itemId, poLineId: poLine.id, qty: line.qty, rate: line.rate ?? Number(poLine.rate) };
          });
          for (const poLine of po.lines) {
            const requestedQty = requestedByPoLine.get(poLine.id) ?? 0;
            if (!requestedQty) continue;
            const remaining = r3(Number(poLine.qty) - Number(poLine.qtyReceived) - (reserved.get(poLine.id) ?? 0));
            if (requestedQty > remaining + 0.001) {
              throw new HttpError(`GRN exceeds PO line ${poLine.id}: ordered ${Number(poLine.qty)}, received/reserved ${r3(Number(poLine.qtyReceived) + (reserved.get(poLine.id) ?? 0))}, remaining ${remaining}, requested ${requestedQty}`, 422);
            }
          }
        }
        const number = await nextNumber("GRN", tx);
        const created = await tx.gRN.create({
          data: {
            number,
            date,
            poId,
            partyId,
            status: "PENDING",
            vehicleNo: optionalStr(body.vehicleNo),
            notes: optionalStr(body.notes),
            lines: { create: ls },
          },
        });
        await audit(user.email, "CREATE", "GRN", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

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

    case "stock-entries": {
      const warehouseId = posInt(body.warehouseId);
      if (!warehouseId) return bad("Select a warehouse");
      const type: StockEntryType = body.type === "OPENING" ? "OPENING" : "ADJUSTMENT";
      const ls = lines
        .map((l) => ({
          itemId: posInt(l.itemId),
          qty: r3(num(l.qty)),
          rate: l.rate !== undefined && l.rate !== "" && l.rate !== null ? r2(num(l.rate)) : null,
        }))
        .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qty !== 0);
      if (!ls.length) return bad("Add at least one line with non-zero quantity");
      if (type === "OPENING" && ls.some((l) => l.qty < 0)) {
        return bad("Opening stock entry quantities must be positive", 422);
      }

      const doc = await prisma.$transaction(async (tx) => {
        const wh = await tx.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true } });
        if (!wh) throw new HttpError("Warehouse not found", 404);
        const number = await nextNumber("SE", tx);
        const created = await tx.stockEntry.create({
          data: { number, date, warehouseId, type, status: "DRAFT", notes: optionalStr(body.notes), lines: { create: ls } },
        });
        await audit(user.email, "CREATE", "StockEntry", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "boms": {
      const finishedItemId = posInt(body.finishedItemId);
      if (!finishedItemId) return bad("Select the finished item");
      const ls = lines
        .map((l) => ({ itemId: posInt(l.itemId), qty: r3(num(l.qty)) }))
        .filter((l): l is { itemId: number; qty: number } => Boolean(l.itemId) && l.qty > 0);
      if (!ls.length) return bad("Add at least one BOM component");
      const code = optionalStr(body.code) || `BOM-${Date.now().toString().slice(-5)}`;
      const doc = await prisma.$transaction(async (tx) => {
        const duplicate = await tx.bom.findFirst({ where: { finishedItemId }, select: { id: true, code: true } });
        if (duplicate) throw new HttpError(`Item already has BOM ${duplicate.code}; keep one unambiguous recursive BOM per finished item`, 409);
        const created = await tx.bom.create({
          data: { code, name: optionalStr(body.name) || "BOM", finishedItemId, notes: optionalStr(body.notes), items: { create: ls } },
        });
        await explodeBom(created.id, 1, tx);
        await audit(user.email, "CREATE", "Bom", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "jobcards": {
      // Accept both `operations` and `lines` (DocForm submits line items under `lines`)
      const rawOps = Array.isArray(body.operations) ? body.operations : Array.isArray(body.lines) ? body.lines : [];
      const ops = rawOps
        .filter((o): o is Record<string, unknown> => isRecord(o))
        .map((o) => ({
          processName: optionalStr(o.processName) ?? "",
          machineName: optionalStr(o.machineName),
          assignedTo: optionalStr(o.assignedTo),
          estimatedHours: o.estimatedHours !== undefined && o.estimatedHours !== "" && o.estimatedHours !== null ? num(o.estimatedHours) : null,
        }))
        .filter((o) => o.processName !== "")
        .map((o, i) => ({ sequence: i + 1, ...o, status: "NOT_STARTED" as const }));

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
      const projectEngineerId =
        posInt(body.projectEngineerId) ?? (user.role === "PROJECT_ENGINEER" ? user.id : null);

      const doc = await prisma.$transaction(async (tx) => {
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
        const number = await nextNumber("JC", tx);
        const created = await tx.jobcard.create({
          data: {
            number,
            date,
            partyId: transactionLink?.partyId ?? partyId, // linked cards preserve the original Inward Party
            transactionId: transactionLink?.transactionId ?? null,
            inwardMovementId: transactionLink?.inwardMovementId ?? null,
            lotBatchNo: transactionLink?.lotBatchNo ?? optionalStr(body.lotBatchNo),
            itemId: transactionLink ? transactionLink.itemId : posInt(body.itemId),
            itemDescription: transactionLink
              ? optionalStr(body.itemDescription) ?? transactionLink.inward.itemDescription
              : optionalStr(body.itemDescription) || "Machining job",
            qtyOrdered,
            status: "DRAFT",
            priority,
            remarks: optionalStr(body.remarks),
            projectNumber: optionalStr(body.projectNumber),
            assemblyNumber: optionalStr(body.assemblyNumber),
            drawingNumber: optionalStr(body.drawingNumber),
            startDate,
            endDate,
            assignedOperatorId,
            projectEngineerId,
            operations: { create: ops },
          },
        });
        await audit(user.email, "CREATE", "Jobcard", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    case "production": {
      const itemId = posInt(body.itemId);
      if (!itemId) return bad("Select the item to produce");
      const qtyPlanned = r3(num(body.qtyPlanned));
      if (qtyPlanned <= 0) return bad("Planned quantity must be greater than 0");
      const ls = lines
        .map((l) => ({ itemId: posInt(l.itemId), qtyPlanned: r3(num(l.qty)), qtyConsumed: 0 }))
        .filter((l): l is typeof l & { itemId: number } => Boolean(l.itemId) && l.qtyPlanned > 0);
      let materials: { itemId: number; qtyPlanned: number; qtyConsumed: number; bomItemId?: number; bomPath?: string }[] = ls;
      const jobcardId = posInt(body.jobcardId);
      if (isJobcardScopedRole(user.role) && !jobcardId) {
        return bad("Link this production batch to a jobcard assigned to you", 400);
      }

      const doc = await prisma.$transaction(async (tx) => {
        if (jobcardId) {
          const jc = await tx.jobcard.findUnique({
            where: { id: jobcardId },
            select: { id: true, status: true, assignedOperatorId: true, projectEngineerId: true },
          });
          if (!jc) throw new HttpError("Jobcard not found", 404);
          const denied = await jobcardAccessError(user, jc, tx);
          if (denied) throw denied;
          if (jc.status === "CANCELLED") throw new HttpError("Cannot plan production against a cancelled jobcard", 409);
        }
        const bomId = posInt(body.bomId);
        if (bomId) {
          const bom = await tx.bom.findUnique({ where: { id: bomId }, include: { items: true } });
          if (!bom) throw new HttpError("BOM not found", 404);
          if (bom.finishedItemId !== itemId) throw new HttpError("The selected BOM is for a different item", 422);
          // No explicit override: recursively explode every subassembly to leaf
          // materials and retain each source path for actual-consumption audit.
          if (materials.length === 0) {
            const explosion = await explodeBom(bom.id, qtyPlanned, tx);
            materials = explosion.leaves.map((leaf) => ({
              itemId: leaf.itemId,
              qtyPlanned: leaf.qtyPlanned,
              qtyConsumed: 0,
              bomItemId: leaf.bomItemId,
              bomPath: leaf.bomPath,
            }));
          }
        }
        const finishedWarehouseId = posInt(body.finishedWarehouseId);
        if (finishedWarehouseId) {
          const warehouse = await tx.warehouse.findFirst({ where: { id: finishedWarehouseId, isActive: true }, select: { id: true } });
          if (!warehouse) throw new HttpError("Select an active finished-goods warehouse", 422);
        }
        const number = await nextNumber("PB", tx);
        const created = await tx.productionBatch.create({
          data: {
            number,
            date,
            jobcardId,
            itemId,
            bomId,
            finishedWarehouseId,
            status: "PLANNED",
            qtyPlanned,
            machineName: optionalStr(body.machineName),
            notes: optionalStr(body.notes),
            materials: { create: materials },
          },
        });
        await audit(user.email, "CREATE", "ProductionBatch", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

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
            lines: { create: ls },
          },
        });
        for (const l of ls) {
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

    case "vendor-bills": {
      if (!partyId) return bad("Select a supplier for the vendor bill");
      const ls = lines
        .map((l) => ({
          description: optionalStr(l.description) ?? "",
          qty: r3(num(l.qty)),
          rate: r2(num(l.rate)),
          gstRate: resolveGstRate(l.gstRate, null, new Map()),
        }))
        .filter((l) => l.qty > 0 && l.rate >= 0 && l.description !== "");
      if (!ls.length) return bad("A vendor bill needs at least one line");
      const subtotal = r2(ls.reduce((s, l) => s + r2(l.qty * l.rate), 0));
      const explicitGst = body.gstTotal !== undefined && body.gstTotal !== "" && body.gstTotal !== null ? r2(num(body.gstTotal)) : null;
      const gstTotal = explicitGst !== null && explicitGst >= 0
        ? explicitGst
        : r2(ls.reduce((s, l) => s + (r2(l.qty * l.rate) * l.gstRate) / 100, 0));

      const grnId = posInt(body.grnId);
      const doc = await prisma.$transaction(async (tx) => {
        const party = await tx.party.findUnique({ where: { id: partyId } });
        if (!party || party.type === "CUSTOMER") throw new HttpError("Select a supplier for the vendor bill", 400);
        if (grnId) {
          const grn = await tx.gRN.findUnique({ where: { id: grnId }, select: { id: true, number: true, partyId: true, status: true } });
          if (!grn) throw new HttpError("GRN not found", 404);
          if (grn.partyId !== partyId) throw new HttpError(`GRN ${grn.number} belongs to another supplier`, 400);
          if (grn.status !== "ACCEPTED") throw new HttpError("Vendor bill can only link to an accepted GRN", 409);
          const duplicate = await tx.vendorBill.findFirst({
            where: { grnId, status: { not: "CANCELLED" } },
            select: { number: true },
          });
          if (duplicate) {
            throw new HttpError(`GRN ${grn.number} is already linked to vendor bill ${duplicate.number}`, 409);
          }
        }
        const number = await nextNumber("VB", tx);
        const created = await tx.vendorBill.create({
          data: {
            number,
            date,
            dueDate: optionalDate(body.dueDate),
            partyId,
            grnId,
            status: "DRAFT",
            subtotal,
            gstTotal,
            total: r2(subtotal + gstTotal),
            notes: optionalStr(body.notes),
            lines: {
              create: ls.map((l) => ({
                description: l.description,
                qty: l.qty,
                rate: l.rate,
                amount: r2(l.qty * l.rate),
              })),
            },
          },
        });
        await audit(user.email, "CREATE", "VendorBill", created.id, tx);
        return created;
      });
      return ok({ id: doc.id });
    }

    default:
      return bad(`Cannot create unknown resource: ${resource}`, 404);
  }
}
