import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 · C5 purchaseProdDocsUi: the purchase-order document trail (REQ → RFQ → PO → GRN → VB) and
 * the per-line receipt view used by the PO detail page, plus the required reject reason through the
 * API action (422 without a reason, 403 / 409 still first). Page rendering is covered by C10.
 */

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

it("poLineReceipt: open orders use the pending-receipt numbers, others plain arithmetic", async () => {
  const { poLineReceipt } = await import("../src/app/(dashboard)/purchase-orders/[id]/_trail");
  const line = { qty: "10", qtyReceived: "4", qtyShortClosed: "1.5" };
  const plain = poLineReceipt(line, null, true);
  assert.deepEqual(plain, { ordered: 10, received: 4, shortClosed: 1.5, onPendingGrn: 0, open: 4.5, toArrive: 4.5, overdue: false, daysLate: null });
  const closed = poLineReceipt(line, null, false);
  assert.equal(closed.open, 0, "a closed / draft order has nothing open to receive");
  assert.equal(closed.toArrive, 0);
  const pending = poLineReceipt(line, { onPendingGrn: 2, open: 4.5, toArrive: 2.5, overdue: true, daysLate: 3 }, true);
  assert.equal(pending.onPendingGrn, 2);
  assert.equal(pending.toArrive, 2.5);
  assert.equal(pending.overdue, true);
  assert.equal(pending.daysLate, 3);
  const over = poLineReceipt({ qty: 5, qtyReceived: 6, qtyShortClosed: 0 }, null, true);
  assert.equal(over.open, 0, "over-receipt within tolerance never shows a negative open quantity");
});

it("purchaseOrderTrail: header- and line-linked requisitions, RFQ by permission, GRNs and header / line bills", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { purchaseOrderTrail } = await import("../src/app/(dashboard)/purchase-orders/[id]/_trail");
    const day = new Date("2026-12-01T00:00:00.000Z");
    const supplier = await prisma.party.create({ data: { code: "S-T1", name: "Trail Steel Traders", type: "SUPPLIER" } });
    const item = await prisma.item.create({ data: { code: "RM-T1", name: "SS bar 25", gstRate: 18, purchaseRate: 90 } });

    const empty = await prisma.purchaseOrder.create({ data: { number: "PO-T-0", date: day, partyId: supplier.id } });
    const none = await purchaseOrderTrail(prisma, empty.id, { withRfq: true });
    assert.deepEqual(none, { requisitions: [], rfq: null, grns: [], bills: [] }, "a PO raised directly has an empty trail");

    const reqHeader = await prisma.purchaseRequisition.create({ data: { number: "REQ-T-2", date: day, status: "APPROVED" } });
    const reqLine = await prisma.purchaseRequisition.create({
      data: { number: "REQ-T-1", date: day, status: "APPROVED", lines: { create: [{ itemId: item.id, qty: 10 }] } },
      include: { lines: true },
    });
    const po = await prisma.purchaseOrder.create({
      data: {
        number: "PO-T-1", date: day, partyId: supplier.id, status: "PARTIALLY_RECEIVED",
        lines: { create: [{ itemId: item.id, description: "SS bar 25", qty: 10, rate: 90, amount: 900, requisitionLineId: reqLine.lines[0].id }] },
      },
      include: { lines: true },
    });
    await prisma.purchaseRequisition.update({ where: { id: reqHeader.id }, data: { purchaseOrderId: po.id } });
    const rfq = await prisma.rfq.create({ data: { number: "RFQ-T-1", date: day, status: "AWARDED" } });
    await prisma.rfqSupplier.create({ data: { rfqId: rfq.id, partyId: supplier.id, status: "AWARDED", purchaseOrderId: po.id } });

    const grnA = await prisma.gRN.create({
      data: {
        number: "GRN-T-1", date: day, poId: po.id, partyId: supplier.id, status: "ACCEPTED",
        lines: { create: [{ itemId: item.id, qty: 4, qtyAccepted: 4, rate: 90, poLineId: po.lines[0].id }] },
      },
      include: { lines: true },
    });
    const grnB = await prisma.gRN.create({
      data: {
        number: "GRN-T-2", date: new Date("2026-12-03T00:00:00.000Z"), poId: po.id, partyId: supplier.id, status: "PENDING",
        lines: { create: [{ itemId: item.id, qty: 2, rate: 90, poLineId: po.lines[0].id }] },
      },
      include: { lines: true },
    });
    // Header-linked bill on GRN A, a line-matched bill on GRN B's line, and an unrelated bill.
    const billHeader = await prisma.vendorBill.create({ data: { number: "VB-T-1", date: day, partyId: supplier.id, grnId: grnA.id, status: "POSTED" } });
    const billLine = await prisma.vendorBill.create({
      data: {
        number: "VB-T-2", date: day, partyId: supplier.id, status: "DRAFT",
        lines: { create: [{ description: "SS bar 25", qty: 2, rate: 90, amount: 180, itemId: item.id, grnLineId: grnB.lines[0].id }] },
      },
    });
    await prisma.vendorBill.create({ data: { number: "VB-T-9", date: day, partyId: supplier.id, status: "POSTED" } });

    const trail = await purchaseOrderTrail(prisma, po.id, { withRfq: true });
    assert.deepEqual(trail.requisitions.map((r) => r.number), ["REQ-T-1", "REQ-T-2"], "line-linked and header-linked indents, by number");
    assert.deepEqual(trail.rfq, { id: rfq.id, number: "RFQ-T-1" });
    assert.deepEqual(trail.grns.map((g) => [g.number, g.status]), [["GRN-T-1", "ACCEPTED"], ["GRN-T-2", "PENDING"]], "GRNs in date order with status");
    assert.deepEqual(trail.bills.map((b) => b.id), [billHeader.id, billLine.id], "header- and line-matched bills, not unrelated ones");
    assert.equal(trail.bills[1].status, "DRAFT");

    const noRfq = await purchaseOrderTrail(prisma, po.id);
    assert.equal(noRfq.rfq, null, "the RFQ is loaded only for users who may read RFQs");

    // A requisition linked both ways is listed once.
    await prisma.purchaseRequisition.update({ where: { id: reqLine.id }, data: { purchaseOrderId: po.id } });
    const merged = await purchaseOrderTrail(prisma, po.id);
    assert.equal(merged.requisitions.length, 2);
  } finally {
    await db.cleanup();
  }
});

it("PO reject through the API action: 422 without a reason (REJECT_REASON_REQUIRED), reason stored", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const pf = await import("../src/server/api/purchaseFlow");
    assert.equal(pf.REJECT_REASON_REQUIRED, true);
    const mk = async (email: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId: null };
    };
    const manager = await mk("manager@c5.test", "MANAGER");
    const staff = await mk("staff@c5.test", "STAFF");
    await prisma.company.create({ data: { name: "Trail Forge Works", gstin: "27AAAAA0000A1Z5" } });
    const supplier = await prisma.party.create({ data: { code: "S-R1", name: "Reject Metals", type: "SUPPLIER" } });
    const item = await prisma.item.create({ data: { code: "RM-R1", name: "MS angle", gstRate: 18, purchaseRate: 60 } });
    const po = await prisma.purchaseOrder.create({
      data: {
        number: "PO-R-1", date: new Date("2026-12-01T00:00:00.000Z"), partyId: supplier.id, status: "PENDING_APPROVAL", createdById: staff.id,
        subtotal: 600, gstTotal: 108, total: 708,
        lines: { create: [{ itemId: item.id, description: "MS angle", qty: 10, rate: 60, amount: 600 }] },
      },
    });

    const noReason = await call(pf.rejectPurchaseOrder(po.id, {}, manager));
    assert.equal(noReason.status, 422, JSON.stringify(noReason.body));
    assert.match(String(noReason.body.error), /Give a reason for rejecting the purchase order/);
    assert.equal((await call(pf.rejectPurchaseOrder(po.id, { reason: "ok" }, manager))).status, 422, "2 characters are not enough");
    const denied = await call(pf.rejectPurchaseOrder(po.id, {}, staff));
    assert.equal(denied.status, 403, "the missing grant is reported before the missing reason");
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "PENDING_APPROVAL");

    const done = await call(pf.rejectPurchaseOrder(po.id, { reason: "Rate above the contract" }, manager));
    assert.ok(done.status >= 200 && done.status < 300, JSON.stringify(done.body));
    const after = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } });
    assert.equal(after.status, "REJECTED");
    assert.equal(after.rejectReason, "Rate above the contract");
    const again = await call(pf.rejectPurchaseOrder(po.id, {}, manager));
    assert.equal(again.status, 409, "an already rejected order answers 409 before the reason check");
    const audit = await prisma.auditLog.findFirst({ where: { entity: "PurchaseOrder", entityId: po.id, action: "REJECT" } });
    assert.ok(audit, "the reject is audited");
  } finally {
    await db.cleanup();
  }
});

/* ---- Review fixes (C5 review): page view rules extracted into testable helpers. ---- */

it("grnLineQcView: gate states show their governing QC; outside the gate a linked QC is advisory, not \"No QC needed\"", async () => {
  const { grnLineQcView } = await import("../src/app/(dashboard)/grn/[id]/_grnView");
  const failed = { id: 7, number: "QC-7", result: "FAIL", inspectionStartedAt: "2026-12-02T05:00:00.000Z" };
  const open = { id: 9, number: "QC-9", result: "PENDING", inspectionStartedAt: null };
  const started = { ...open, inspectionStartedAt: new Date("2026-12-03T05:00:00.000Z") };

  assert.deepEqual(grnLineQcView({ state: "PASS", decided: { ...failed, result: "PASS" }, pending: null }), { state: "PASS", doc: { id: 7, number: "QC-7" }, advisory: false });
  assert.deepEqual(grnLineQcView({ state: "FAIL", decided: failed, pending: open }), { state: "FAIL", doc: { id: 7, number: "QC-7" }, advisory: false },
    "a decided gate line links the deciding QC, not a later pending one");
  assert.deepEqual(grnLineQcView({ state: "PENDING", decided: failed, pending: open }), { state: "PENDING", doc: { id: 9, number: "QC-9" }, advisory: false });
  assert.deepEqual(grnLineQcView({ state: "UNDER_INSPECTION", decided: null, pending: started }).doc, { id: 9, number: "QC-9" });
  assert.deepEqual(grnLineQcView({ state: "MISSING", decided: null, pending: null }), { state: "MISSING", doc: null, advisory: false });

  // Gate off (or an item without QC): nothing linked → "No QC needed"; a linked check shows its own result.
  assert.deepEqual(grnLineQcView({ state: "NOT_REQUIRED", decided: null, pending: null }), { state: "NOT_REQUIRED", doc: null, advisory: false });
  assert.deepEqual(grnLineQcView({ state: "NOT_REQUIRED", decided: failed, pending: null }), { state: "FAIL", doc: { id: 7, number: "QC-7" }, advisory: true },
    "a failed check on a line outside the gate is shown as FAIL (advisory), never as \"No QC needed\"");
  assert.deepEqual(grnLineQcView({ state: "NOT_REQUIRED", decided: failed, pending: started }), { state: "UNDER_INSPECTION", doc: { id: 9, number: "QC-9" }, advisory: true },
    "the latest check covering the line wins, with its own state");
  assert.equal(grnLineQcView({ state: "NOT_REQUIRED", decided: null, pending: open }).state, "PENDING");
});

it("grnBillingView: no second bill while a live header-only bill covers the receipt; billable quantity otherwise", async () => {
  const { grnBillingView } = await import("../src/app/(dashboard)/grn/[id]/_grnView");
  const base = { status: "ACCEPTED", vendorWorkOrder: false, billableQty: 4, headerBills: [] as { number: string; status: string }[], canWriteBills: true };

  assert.deepEqual(grnBillingView({ ...base, status: "PENDING" }), { canCreateBill: false, note: null }, "a pending GRN is not billable yet");
  assert.deepEqual(grnBillingView({ ...base, status: "REJECTED" }), { canCreateBill: false, note: null });
  assert.deepEqual(grnBillingView({ ...base, vendorWorkOrder: true }), { canCreateBill: false, note: null }, "vendor work-order receipts are settled on the work order");

  const draft = grnBillingView({ ...base, headerBills: [{ number: "VB-0001", status: "DRAFT" }] });
  assert.equal(draft.canCreateBill, false, "the server refuses a bill next to a live header-only bill, so the page must not offer one");
  assert.equal(draft.note, "The whole receipt is on draft bill VB-0001: post or cancel it.");
  assert.equal(grnBillingView({ ...base, headerBills: [{ number: "VB-0002", status: "POSTED" }] }).note, "The whole receipt is billed on VB-0002.");

  const cancelledHeader = grnBillingView({ ...base, headerBills: [{ number: "VB-0003", status: "CANCELLED" }] });
  assert.deepEqual(cancelledHeader, { canCreateBill: true, note: "4 accepted quantity is still to be billed." }, "a cancelled header bill frees the receipt again");
  assert.equal(grnBillingView({ ...base, canWriteBills: false }).canCreateBill, false, "readers see the note but no button");
  assert.equal(grnBillingView({ ...base, billableQty: 2.5 }).note, "2.5 accepted quantity is still to be billed.");
  assert.deepEqual(grnBillingView({ ...base, billableQty: 0.0001 }), { canCreateBill: false, note: "Everything accepted on this receipt is billed or returned." });
});

it("production page: final QC is raised only while nothing waits in quality; legacy FAIL rows need a disposition", async () => {
  const { canRaiseFinalQc, needsDispositionInput, rejectedOf } = await import("../src/app/(dashboard)/production/[id]/_qcView");
  const base = { status: "COMPLETED", canQualityWrite: true, qtyQcPending: 0, inspectionPending: false, dispositionPending: false, qcRequired: true, qcCount: 1 };

  assert.equal(canRaiseFinalQc({ ...base, qtyQcPending: 6 }), true, "output held for QC with no open inspection");
  assert.equal(canRaiseFinalQc({ ...base, qtyQcPending: 6, dispositionPending: true }), false,
    "a decided QC waiting for its disposition already covers the held output: record the disposition, do not raise another QC");
  assert.equal(canRaiseFinalQc({ ...base, qtyQcPending: 6, inspectionPending: true }), false);
  assert.equal(canRaiseFinalQc({ ...base, qcCount: 0 }), true, "gate off: an item that needs QC gets a manual final inspection when the batch has none");
  assert.equal(canRaiseFinalQc({ ...base }), false, "the item needs QC but the batch already has one");
  assert.equal(canRaiseFinalQc({ ...base, qcRequired: false, qcCount: 0 }), false);
  assert.equal(canRaiseFinalQc({ ...base, qtyQcPending: 6, status: "IN_PROGRESS" }), false);
  assert.equal(canRaiseFinalQc({ ...base, qtyQcPending: 6, canQualityWrite: false }), false);

  assert.equal(rejectedOf({ result: "FAIL", inspectedQty: 5, rejectedQty: null }), 5, "legacy FAIL without quantities: everything inspected is rejected");
  assert.equal(rejectedOf({ result: "PASS", inspectedQty: 5, rejectedQty: null }), 0);
  assert.equal(rejectedOf({ result: "FAIL", inspectedQty: 5, rejectedQty: 2 }), 2);
  const row = { result: "FAIL", status: "DISPOSITION_PENDING", inspectedQty: 5, rejectedQty: null, reworkQty: null, scrapQty: null, rejectDisposition: null };
  assert.equal(needsDispositionInput(row), true, "a legacy FAIL row waiting for its disposition gets the form");
  assert.equal(needsDispositionInput({ ...row, rejectDisposition: "REWORK" }), false);
  assert.equal(needsDispositionInput({ ...row, reworkQty: 2 }), false);
  assert.equal(needsDispositionInput({ ...row, status: "POSTED" }), false);
  assert.equal(needsDispositionInput({ ...row, result: "PASS" }), false, "nothing rejected, nothing to dispose");
});

it("checkDisposition: client rules match the server's resolveProductionSplit (rework / scrap all is valid)", async () => {
  const db = await setupPrismaTestDb();
  try {
    const { checkDisposition } = await import("../src/app/(dashboard)/production/[id]/_qcView");
    const { resolveProductionSplit } = await import("../src/lib/qcGate/production");
    const reason = "Bore oversize on 5 bodies";
    const form = (o: Partial<{ rework: string; scrap: string; disposition: string; reason: string }>) =>
      checkDisposition({ rejectedQty: 5, rework: "", scrap: "", disposition: "", reason, ...o });

    const reworkAll = form({ disposition: "REWORK" });
    assert.deepEqual(reworkAll, { ok: true, remainder: 5, body: { reworkQty: 0, scrapQty: 0, rejectDisposition: "REWORK", reason } },
      "\"Rework all\" without a split is valid (the old form rejected it)");
    assert.equal(form({ disposition: "SCRAP" }).ok, true);
    assert.equal(form({ disposition: "USE_AS_IS" }).ok, true);
    const none = form({});
    assert.equal(none.ok, false);
    assert.match(none.ok ? "" : none.error, /choose one disposition for all 5 rejected/);

    const partial = form({ rework: "2", scrap: "1" });
    assert.equal(partial.ok, false);
    assert.match(partial.ok ? "" : partial.error, /^2 is neither reworked nor scrapped/);
    assert.equal(form({ rework: "2", scrap: "1", disposition: "REWORK" }).ok, false, "with a split only \"as is\" may take the rest");
    const asIsRest = form({ rework: "2", scrap: "1", disposition: "USE_AS_IS" });
    assert.ok(asIsRest.ok && asIsRest.remainder === 2 && asIsRest.body.rejectDisposition === "USE_AS_IS");
    const fullSplit = form({ rework: "3", scrap: "2" });
    assert.ok(fullSplit.ok && fullSplit.body.rejectDisposition === null && fullSplit.remainder === 0);
    const over = form({ rework: "4", scrap: "2" });
    assert.match(over.ok ? "" : over.error, /Rework \+ scrap \(6\) cannot exceed the 5 rejected/);
    assert.match((() => { const c = form({ rework: "-1" }); return c.ok ? "" : c.error; })(), /0 or more/);
    assert.match((() => { const c = form({ disposition: "SCRAP", reason: " ok " }); return c.ok ? "" : c.error; })(), /at least 3 characters/);

    // Every body the form sends is accepted by the server split, and every split the form refuses is refused there too.
    const cases = [
      { disposition: "REWORK" }, { disposition: "SCRAP" }, { disposition: "USE_AS_IS" }, {},
      { rework: "2", scrap: "1" }, { rework: "2", scrap: "1", disposition: "USE_AS_IS" }, { rework: "2", scrap: "1", disposition: "SCRAP" },
      { rework: "3", scrap: "2" }, { rework: "5" }, { scrap: "5", disposition: "USE_AS_IS" }, { rework: "4", scrap: "2" },
    ];
    for (const c of cases) {
      const client = form(c);
      const rework = Number(c.rework ?? 0), scrap = Number(c.scrap ?? 0);
      const server = resolveProductionSplit({ accepted: 0, rejected: 5, rework, scrap, disposition: (client.ok ? client.body.rejectDisposition : (c.disposition || null)) as never });
      assert.equal(client.ok, server.ok, `client and server agree on ${JSON.stringify(c)}`);
    }
  } finally {
    await db.cleanup();
  }
});

it("issue-slip consume entry: an emptied box is invalid, never \"consume all\"", async () => {
  const { parseConsumeLines } = await import("../src/app/(dashboard)/issue-slips/[id]/_consume");
  const lines = [{ id: 1, label: "SS bar 25", open: 10 }, { id: 2, label: "MS plate 6", open: 2.5, uom: "kg" }];

  const all = parseConsumeLines(lines, { 1: "10", 2: "2.5" });
  assert.deepEqual(all.map((l) => [l.n, l.bad, l.back]), [[10, false, 0], [2.5, false, 0]]);
  const part = parseConsumeLines(lines, { 1: " 7.25 ", 2: "0" });
  assert.deepEqual(part.map((l) => [l.n, l.bad, l.back]), [[7.25, false, 2.75], [0, false, 2.5]], "0 is a valid entry: everything goes back to the store");

  const emptied = parseConsumeLines(lines, { 1: "", 2: "1" });
  assert.equal(emptied[0].bad, true, "an empty box would be sent as \"all open\" by the API default: it must be entered");
  assert.equal(emptied[0].back, 0);
  assert.equal(parseConsumeLines(lines, { 2: "1" })[0].bad, true, "a missing value is invalid too");
  assert.equal(parseConsumeLines(lines, { 1: "10.4", 2: "1" })[0].bad, true, "above the open quantity");
  assert.equal(parseConsumeLines(lines, { 1: "-1", 2: "1" })[0].bad, true);
  assert.equal(parseConsumeLines(lines, { 1: "abc", 2: "1" })[0].bad, true);
  assert.equal(parseConsumeLines(lines, { 1: "10.0004", 2: "1" })[0].bad, false, "rounding tolerance of 0.0005");
});

it("billSourceDocs: line-matched bills list their GRNs and purchase orders once, header link first", async () => {
  const { billSourceDocs } = await import("../src/app/(dashboard)/vendor-bills/[id]/_billView");
  const po1 = { id: 11, number: "PO-0011" }, po2 = { id: 12, number: "PO-0012" };
  const g1 = { id: 21, number: "GRN-0021", po: po1 }, g2 = { id: 22, number: "GRN-0022", po: po2 }, g3 = { id: 23, number: "GRN-0023", po: po1 };

  assert.deepEqual(billSourceDocs({ grn: null, lines: [{ grnLine: null }] }), { grns: [], purchaseOrders: [] }, "a direct (service) bill has no sources");
  assert.deepEqual(billSourceDocs({ grn: g1, lines: [{ grnLine: null }] }), { grns: [{ id: 21, number: "GRN-0021" }], purchaseOrders: [po1] });

  const lineMatched = billSourceDocs({ grn: null, lines: [{ grnLine: { grn: g2 } }, { grnLine: { grn: g3 } }, { grnLine: { grn: g2 } }, { grnLine: null }] });
  assert.deepEqual(lineMatched.grns.map((g) => g.number), ["GRN-0022", "GRN-0023"], "each GRN once, in line order");
  assert.deepEqual(lineMatched.purchaseOrders.map((p) => p.number), ["PO-0012", "PO-0011"],
    "a line-matched bill (no header GRN) still shows its purchase orders");
  const both = billSourceDocs({ grn: g1, lines: [{ grnLine: { grn: g3 } }, { grnLine: { grn: g1 } }] });
  assert.deepEqual(both.grns.map((g) => g.id), [21, 23]);
  assert.deepEqual(both.purchaseOrders, [po1], "two GRNs of one PO list the PO once");
  assert.deepEqual(billSourceDocs({ grn: { id: 30, number: "GRN-0030", po: null }, lines: [] }).purchaseOrders, [], "a GRN without a PO");
});
