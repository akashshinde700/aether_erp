import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status?: number): void {
  if (status) assert.equal(result.status, status, JSON.stringify(result.body));
  else assert.ok(result.status >= 400, `Expected rejection: ${JSON.stringify(result.body)}`);
  assert.ok(result.body.error, "Expected a useful domain error");
}

it("linked inward/jobcard/outward/billing scenarios preserve parties, quantities and invoice history", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createMaster } = await import("../src/server/api/masters");
    const { createParty } = await import("../src/server/api/parties");
    const { createDoc } = await import("../src/server/api/documents");
    const { createCustomerMaterial } = await import("../src/server/api/misc");
    const { runAction, runOperationStatus } = await import("../src/server/api/actions");
    const { postMovement } = await import("../src/lib/stock");
    const {
      createJobworkTransaction,
      findJobworkTransaction,
      runJobworkTransactionAction,
      withTransactionPending,
    } = await import("../src/server/api/jobworkTransactions");

    const adminRow = await prisma.user.create({ data: { email: "flow-admin@test", name: "Flow Admin", role: "ADMIN", passwordHash: "unused" } });
    const admin: SessionUser = { id: adminRow.id, email: adminRow.email, name: adminRow.name, role: "ADMIN" };
    const date = new Date("2026-12-18T09:00:00.000Z");
    await prisma.company.create({ data: { name: "Flow Company", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
    await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main" } });
    await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material" } });
    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["4100", "Sales", "INCOME"], ["2210", "CGST", "LIABILITY"],
      ["2220", "SGST", "LIABILITY"], ["2230", "IGST", "LIABILITY"], ["5790", "Round off", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });

    const umesh = await prisma.party.create({ data: { code: "UMESH", name: "Umesh", type: "CUSTOMER", gstin: "27AAAAA0000A1Z2", stateCode: 27, addressLine: "Pune address" } });
    const akash = await prisma.party.create({ data: { code: "AKASH", name: "Akash", type: "CUSTOMER", gstin: "24BBBBB0000B1Z6", stateCode: 24, addressLine: "Ahmedabad address" } });

    // Party Master must continue to allow the same GSTIN at a different address.
    const branchResult = ok(await call(createParty({
      code: "UMESH-BRANCH", name: "Umesh Branch", type: "CUSTOMER", gstin: umesh.gstin,
      stateCode: 27, addressLine: "Different branch address", city: "Mumbai",
    }, admin)));
    const branch = await prisma.party.findUniqueOrThrow({ where: { id: Number(branchResult.id) } });
    assert.equal(branch.gstin, umesh.gstin);
    assert.notEqual(branch.addressLine, umesh.addressLine);
    assert.equal(await prisma.party.count({ where: { gstin: umesh.gstin } }), 2);

    type Flow = {
      label: string; itemId: number; transactionId: number; inwardId: number; jobcardId: number; operationId: number;
    };
    async function setupFlow(label: string, billToPartyId: number): Promise<Flow> {
      const item = await prisma.item.create({ data: { code: `FG-${label}`, name: `Material ${label}`, type: "FINISHED", saleRate: 10, gstRate: 18 } });
      const transaction = ok(await call(createJobworkTransaction({
        date, inwardPartyId: umesh.id, outwardPartyId: akash.id, billToPartyId, notes: label,
      }, admin)));
      const transactionId = Number(transaction.id);
      const inward = ok(await call(createCustomerMaterial({
        partyId: umesh.id, kind: "IN", qty: 100, itemDescription: item.name, uom: "NOS",
        itemId: item.id, lotBatchNo: `LOT-${label}`, transactionId, date,
      }, admin)));
      const inwardId = Number(inward.id);
      const jobcard = ok(await call(createDoc("jobcards", {
        partyId: umesh.id, transactionId, inwardMovementId: inwardId, itemId: item.id,
        lotBatchNo: `LOT-${label}`, itemDescription: `Job ${label}`, qtyOrdered: 100, date,
        lines: [{ processName: "Machining" }],
      }, admin)));
      const jobcardId = Number(jobcard.id);
      const card = await prisma.jobcard.findUniqueOrThrow({ where: { id: jobcardId }, include: { operations: true } });
      assert.equal(card.partyId, umesh.id, "original Inward Party must be preserved");
      assert.equal(card.transactionId, transactionId);
      assert.equal(card.inwardMovementId, inwardId);
      return { label, itemId: item.id, transactionId, inwardId, jobcardId, operationId: card.operations[0].id };
    }

    async function produce(flow: Flow, quantity: number, finishOperations: boolean) {
      ok(await call(runOperationStatus(flow.jobcardId, flow.operationId, { status: "IN_PROGRESS" }, admin)));
      if (finishOperations) ok(await call(runOperationStatus(flow.jobcardId, flow.operationId, { status: "COMPLETED" }, admin)));
      const fgWarehouse = await prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-FG" } });
      const rmWarehouse = await prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-RM" } });
      const batch = ok(await call(createDoc("production", {
        itemId: flow.itemId, qtyPlanned: quantity, jobcardId: flow.jobcardId, date, finishedWarehouseId: fgWarehouse.id,
      }, admin)));
      const batchId = Number(batch.id);
      const rawMaterial = await prisma.item.create({ data: { code: `RM-${flow.label}-${batchId}`, name: `Consumed material ${flow.label}`, type: "RAW_MATERIAL" } });
      const material = await prisma.productionMaterial.create({ data: { batchId, itemId: rawMaterial.id, qtyPlanned: quantity, warehouseId: rmWarehouse.id } });
      await postMovement({ itemId: rawMaterial.id, warehouseId: rmWarehouse.id, date, refType: "OPENING", qtyIn: quantity }, prisma);
      ok(await call(runAction("production", batchId, "complete", undefined, {
        date,
        qtyProduced: quantity,
        consumed: { [material.id]: quantity },
        warehouses: { finished: fgWarehouse.id, [material.id]: rmWarehouse.id },
      }, admin)));
      if (finishOperations) ok(await call(runAction("jobcards", flow.jobcardId, "complete", undefined, {}, admin)));
    }

    async function dispatch(flow: Flow, quantity: number) {
      const challan = ok(await call(createDoc("dispatch", {
        partyId: akash.id, transactionId: flow.transactionId, jobcardId: flow.jobcardId,
        date, lines: [{ itemId: flow.itemId, qty: quantity }],
      }, admin)));
      const id = Number(challan.id);
      ok(await call(runAction("dispatch", id, "dispatch", undefined, {}, admin)));
      return id;
    }

    async function invoice(flow: Flow, quantity: number, partyId: number) {
      const created = ok(await call(createDoc("invoices", {
        partyId, transactionId: flow.transactionId, jobcardId: flow.jobcardId, date,
        lines: [{ itemId: flow.itemId, description: `Billing ${flow.label}`, qty: quantity, rate: 10, gstRate: 18 }],
      }, admin)));
      const id = Number(created.id);
      ok(await call(runAction("invoices", id, "issue", undefined, {}, admin)));
      return prisma.salesInvoice.findUniqueOrThrow({ where: { id }, include: { lines: true } });
    }

    async function pending(flow: Flow) {
      const row = await findJobworkTransaction(flow.transactionId);
      assert.ok(row);
      return withTransactionPending(row).pending;
    }

    // A: Umesh inward, Akash outward and Bill To; all actual work is complete.
    const a = await setupFlow("A", akash.id);
    await produce(a, 100, true);
    await dispatch(a, 100);
    const aInvoice = await invoice(a, 100, akash.id);
    const aPending = await pending(a);
    assert.equal(aPending.totals.inwardPendingQty, 0);
    assert.equal(aPending.totals.outwardPendingQty, 0);
    assert.equal(aPending.totals.processingPendingQty, 0);
    assert.equal(aPending.transactionStatus, "COMPLETED");
    assert.equal(aPending.billingStatus, "BILLED");
    assert.ok(aPending.jobcards.every((card: Json) => !card.pending));
    assert.equal(aInvoice.partyId, akash.id);
    assert.ok(Number(aInvoice.igst) > 0, "Akash inter-state invoice should use IGST");
    assert.equal(await prisma.jobcard.count({ where: { transactionId: a.transactionId } }), 1, "no duplicate Jobcard");
    const aTransaction = await prisma.jobworkTransaction.findUniqueOrThrow({ where: { id: a.transactionId } });
    assert.equal(aTransaction.inwardPartyId, umesh.id);
    assert.equal(aTransaction.outwardPartyId, akash.id);
    assert.equal(aTransaction.billToPartyId, akash.id);

    // B: same physical parties, but Bill To is Umesh; GST follows Bill To state.
    const b = await setupFlow("B", umesh.id);
    await produce(b, 100, true);
    await dispatch(b, 100);
    const bInvoice = await invoice(b, 100, umesh.id);
    const bPending = await pending(b);
    assert.equal(bPending.totals.inwardPendingQty, 0);
    assert.equal(bPending.transactionStatus, "COMPLETED");
    assert.equal(bInvoice.partyId, umesh.id);
    assert.ok(Number(bInvoice.cgst) > 0 && Number(bInvoice.sgst) > 0);
    assert.equal(Number(bInvoice.igst), 0);

    // C: partial outward leaves exactly 40 open; no party-based forced closure.
    const c = await setupFlow("C", akash.id);
    await produce(c, 100, true);
    await dispatch(c, 60);
    const cPending = await pending(c);
    assert.equal(cPending.totals.receivedQty, 100);
    assert.equal(cPending.totals.dispatchedQty, 60);
    assert.equal(cPending.totals.inwardPendingQty, 40);
    assert.equal(cPending.totals.outwardPendingQty, 40);
    assert.equal(cPending.transactionStatus, "OPEN");

    // D: outward can move stock, but incomplete actual work keeps Jobcard open.
    const d = await setupFlow("D", akash.id);
    await produce(d, 40, false);
    const fg = await prisma.warehouse.findUniqueOrThrow({ where: { code: "WH-FG" } });
    await postMovement({ itemId: d.itemId, warehouseId: fg.id, date, refType: "OPENING", qtyIn: 100 }, prisma);
    await dispatch(d, 100);
    const dPending = await pending(d);
    assert.equal(dPending.totals.dispatchedQty, 100);
    assert.equal(dPending.totals.processedQty, 40);
    assert.equal(dPending.totals.inwardPendingQty, 60);
    assert.equal(dPending.jobcards[0].pending, true);
    assert.equal(dPending.transactionStatus, "OPEN");
    assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: d.jobcardId } })).status, "IN_PROGRESS");

    // E: shift after a finalized invoice never rewrites that invoice or its GL.
    const e = await setupFlow("E", akash.id);
    await produce(e, 100, true);
    await dispatch(e, 100);
    const oldInvoice = await invoice(e, 60, akash.id);
    const oldJournals = await prisma.journalEntry.count({ where: { narration: `Sales invoice ${oldInvoice.number} issued` } });
    const request = ok(await call(runJobworkTransactionAction(e.transactionId, "shift-request", { toPartyId: umesh.id, reason: "Customer billing entity changed" }, admin)));
    const shiftId = Number(request.id);
    ok(await call(runJobworkTransactionAction(e.transactionId, "shift-confirm", { shiftId }, admin)));
    const unchanged = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: oldInvoice.id } });
    assert.equal(unchanged.partyId, akash.id);
    assert.equal(await prisma.journalEntry.count({ where: { narration: `Sales invoice ${oldInvoice.number} issued` } }), oldJournals);
    const newInvoice = await invoice(e, 40, umesh.id);
    assert.equal(newInvoice.partyId, umesh.id);
    assert.equal(newInvoice.billToShiftId, shiftId);
    const eTransaction = await prisma.jobworkTransaction.findUniqueOrThrow({ where: { id: e.transactionId }, include: { billToShifts: true } });
    assert.equal(eTransaction.originalBillToPartyId, akash.id);
    assert.equal(eTransaction.billToPartyId, umesh.id);
    assert.equal(eTransaction.billToShifts.length, 1);
    assert.equal(eTransaction.billToShifts[0].status, "CONFIRMED");
    assert.equal((await pending(e)).billingStatus, "BILLED");

    // Cross-party references are rejected even when descriptions are identical.
    const otherTransaction = ok(await call(createJobworkTransaction({ date, inwardPartyId: akash.id, outwardPartyId: akash.id, billToPartyId: akash.id }, admin)));
    const otherInward = ok(await call(createCustomerMaterial({
      partyId: akash.id, kind: "IN", qty: 100, itemDescription: "Material A", uom: "NOS",
      itemId: a.itemId, lotBatchNo: "OTHER-LOT", transactionId: Number(otherTransaction.id), date,
    }, admin)));
    const beforeCards = await prisma.jobcard.count();
    rejected(await call(createDoc("jobcards", {
      partyId: umesh.id, transactionId: a.transactionId, inwardMovementId: Number(otherInward.id),
      itemId: a.itemId, itemDescription: "Cross party attempt", qtyOrdered: 10, date,
    }, admin)), 422);
    rejected(await call(createCustomerMaterial({
      partyId: umesh.id, kind: "OUT", qty: 10, itemDescription: "Material A", uom: "NOS",
      transactionId: a.transactionId, inwardMovementId: Number(otherInward.id), date,
    }, admin)), 422);
    assert.equal(await prisma.jobcard.count(), beforeCards, "rejected cross-party links must roll back");

    // A pending shift can be cancelled without changing the current Bill To.
    const cancelRequest = ok(await call(runJobworkTransactionAction(a.transactionId, "shift-request", { toPartyId: umesh.id, reason: "Cancel this request" }, admin)));
    ok(await call(runJobworkTransactionAction(a.transactionId, "shift-cancel", { shiftId: Number(cancelRequest.id), reason: "No longer needed" }, admin)));
    assert.equal((await prisma.jobworkTransaction.findUniqueOrThrow({ where: { id: a.transactionId } })).billToPartyId, akash.id);

    // Exact Inward/Jobcard links and cancelled-jobcard guards cannot be bypassed
    // by adding an optional ID to an otherwise valid document payload.
    const linked = await setupFlow("LINK", akash.id);
    const otherInwardForLink = ok(await call(createCustomerMaterial({
      partyId: umesh.id, kind: "IN", qty: 10, itemDescription: `Material ${linked.label}`, uom: "NOS",
      itemId: linked.itemId, lotBatchNo: "LOT-LINK-OTHER", transactionId: linked.transactionId, date,
    }, admin)));
    const dispatchCountBeforeBadLinks = await prisma.dispatchChallan.count();
    const invoiceCountBeforeBadLinks = await prisma.salesInvoice.count();
    rejected(await call(createDoc("dispatch", {
      partyId: akash.id, transactionId: linked.transactionId, jobcardId: linked.jobcardId,
      inwardMovementId: Number(otherInwardForLink.id), date, lines: [{ itemId: linked.itemId, qty: 1 }],
    }, admin)), 422);
    rejected(await call(createDoc("invoices", {
      partyId: akash.id, transactionId: linked.transactionId, jobcardId: linked.jobcardId,
      inwardMovementId: Number(otherInwardForLink.id), date,
      lines: [{ itemId: linked.itemId, description: "Bad inward", qty: 1, rate: 10, gstRate: 18 }],
    }, admin)), 422);
    await prisma.jobcard.update({ where: { id: linked.jobcardId }, data: { status: "CANCELLED" } });
    rejected(await call(createDoc("dispatch", {
      partyId: akash.id, transactionId: linked.transactionId, jobcardId: linked.jobcardId,
      date, lines: [{ itemId: linked.itemId, qty: 1 }],
    }, admin)), 409);
    rejected(await call(createDoc("invoices", {
      partyId: akash.id, transactionId: linked.transactionId, jobcardId: linked.jobcardId, date,
      lines: [{ itemId: linked.itemId, description: "Cancelled card", qty: 1, rate: 10, gstRate: 18 }],
    }, admin)), 409);
    assert.equal(await prisma.dispatchChallan.count(), dispatchCountBeforeBadLinks);
    assert.equal(await prisma.salesInvoice.count(), invoiceCountBeforeBadLinks);

    // With no Item master ID, normalized description + UoM is the fallback;
    // lot/batch is still checked and a mismatch rolls back the Jobcard create.
    const fallbackTransaction = ok(await call(createJobworkTransaction({
      date, inwardPartyId: umesh.id, outwardPartyId: akash.id, billToPartyId: akash.id, notes: "description fallback",
    }, admin)));
    const fallbackInward = ok(await call(createCustomerMaterial({
      partyId: umesh.id, kind: "IN", qty: 100, itemDescription: "  MS   Sheet ", uom: "kg",
      lotBatchNo: "fallback-lot", transactionId: Number(fallbackTransaction.id), date,
    }, admin)));
    const fallbackCard = ok(await call(createDoc("jobcards", {
      partyId: umesh.id, transactionId: Number(fallbackTransaction.id), inwardMovementId: Number(fallbackInward.id),
      itemDescription: "ms sheet", uom: "KG", lotBatchNo: "FALLBACK-LOT", qtyOrdered: 10, date, lines: [],
    }, admin)));
    assert.ok(Number(fallbackCard.id) > 0);
    const cardsBeforeFallbackMismatch = await prisma.jobcard.count();
    rejected(await call(createDoc("jobcards", {
      partyId: umesh.id, transactionId: Number(fallbackTransaction.id), inwardMovementId: Number(fallbackInward.id),
      itemDescription: "different material", uom: "KG", lotBatchNo: "FALLBACK-LOT", qtyOrdered: 1, date, lines: [],
    }, admin)), 422);
    assert.equal(await prisma.jobcard.count(), cardsBeforeFallbackMismatch);
  } finally {
    await db.cleanup();
  }
});
