import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/*
 * A purchase order raised directly (createDoc "purchase-orders", e.g. the PO form opened from an
 * indent) that claims requisition lines orders those requisitions like convert does
 * (purchaseFlow.settleOrderedRequisitionsTx): header link, ORDERED once every line is on order, one
 * CONVERT audit per PO (via "purchase-orders"), the requester told. A cancel re-opens it. A requisition
 * an open RFQ still sources is left to the RFQ award: a direct PO may not claim its lines (409), only
 * the award's own PO (createDoc opts.rfqId) does; one already ORDERED is left alone. A PO line
 * posted without a description takes the item's name (purchase-suggestions posts none before r4).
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
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}

it("direct PO against an indent: settles the requisition, re-opens on cancel, leaves RFQ-sourced ones to the award, fills blank descriptions", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const pf = await import("../src/server/api/purchaseFlow");
    const reqApi = await import("../src/server/api/requisitions");
    const { businessDay, todayISO } = await import("../src/lib/format");

    const fab = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
    const mkUser = async (email: string, role: SessionUser["role"], departmentId: number | null = null): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role, departmentId } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId };
    };
    const manager = await mkUser("manager@dpo.test", "MANAGER");
    const buyer = await mkUser("buyer@dpo.test", "STAFF");
    const pe = await mkUser("pe@dpo.test", "PROJECT_ENGINEER", fab.id);
    await prisma.company.create({ data: { name: "Test Fabrication Works", gstin: "27AAAAA0000A1Z5" } });
    const supplier = await prisma.party.create({ data: { code: "S-DPO", name: "Kestrel Steel Stockists", type: "SUPPLIER" } });
    const bar = await prisma.item.create({ data: { code: "RB-DPO-EN8", name: "EN8 round bar 40 mm", gstRate: 18, purchaseRate: 90 } });
    const plate = await prisma.item.create({ data: { code: "PL-DPO-MS10", name: "MS plate 10 mm", gstRate: 18, purchaseRate: 70 } });

    const today = todayISO();
    const createPo = (lines: Record<string, unknown>[]) =>
      call(createDoc("purchase-orders", { partyId: supplier.id, date: today, notes: "Direct order", lines }, buyer));
    const approvedReq = async (lines: Record<string, unknown>[]) => {
      const created = ok(await call(reqApi.createRequisition({ lines, submit: true, purpose: "Frame job" }, pe)));
      ok(await call(reqApi.requisitionAction(created.id, "approve", {}, manager)));
      return reload(created.id);
    };
    const reload = (id: number) => prisma.purchaseRequisition.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });
    const audits = (id: number) => prisma.auditLog.findMany({ where: { entity: "PurchaseRequisition", entityId: id }, orderBy: { id: "asc" } });
    const converts = async (id: number) => (await audits(id)).filter((a) => a.action === "CONVERT").map((a) => JSON.parse(a.details ?? "{}"));
    const notes = (title: string) => prisma.notification.findMany({ where: { title }, orderBy: { id: "asc" } });

    // ── an approved 2-line requisition ordered by two direct POs ──
    const r = await approvedReq([{ itemId: bar.id, qty: 5, vendorId: supplier.id }, { itemId: plate.id, qty: 3, vendorId: supplier.id }]);
    const [l1, l2] = r.lines;
    assert.equal(r.status, "APPROVED");

    const po1 = ok(await createPo([{ itemId: bar.id, description: "EN8 bar for the frame", qty: 5, rate: 90, requisitionLineId: l1.id }]));
    let rx = await reload(r.id);
    assert.deepEqual([rx.status, rx.purchaseOrderId, Number(rx.lines[0].orderedQty), Number(rx.lines[1].orderedQty)], ["APPROVED", po1.id, 5, 0],
      "line 1 fully claimed: still open for line 2, the PO becomes the header link");
    assert.deepEqual(await converts(r.id), [{ purchaseOrders: [po1.number], fullyOrdered: false, via: "purchase-orders" }]);
    assert.equal((await notes(`Requisition ${r.number} partly ordered`)).length, 1);

    const po2 = ok(await createPo([{ itemId: plate.id, description: "Plate for the frame", qty: 3, rate: 70, requisitionLineId: l2.id }]));
    rx = await reload(r.id);
    assert.deepEqual([rx.status, rx.purchaseOrderId, Number(rx.lines[1].orderedQty)], ["ORDERED", po1.id, 3], "every line on order: ORDERED, the header keeps the first PO");
    const settled = await converts(r.id);
    assert.equal(settled.length, 2, "one CONVERT audit per PO");
    assert.deepEqual(settled.filter((d) => d.fullyOrdered), [{ purchaseOrders: [po2.number], fullyOrdered: true, via: "purchase-orders" }],
      "exactly one CONVERT audit orders it, naming the second PO");
    const convertRows = (await audits(r.id)).filter((a) => a.action === "CONVERT");
    assert.ok(convertRows.every((a) => a.userId === buyer.id && a.userEmail === buyer.email), "the audit carries the acting buyer");
    const ordered = await notes(`Requisition ${r.number} ordered`);
    assert.equal(ordered.length, 1, "the requester hears once that it is ordered");
    assert.deepEqual([ordered[0].userId, ordered[0].link], [pe.id, `/requisitions/${r.id}`]);
    assert.match(ordered[0].body ?? "", new RegExp(`${po2.number} \\(Kestrel Steel Stockists\\) raised by buyer`));
    assert.equal(await prisma.notification.count({ where: { userId: buyer.id } }), 0, "not the acting buyer");

    // cancelling the PO that completed the order re-opens the requisition and releases its quantity
    const cancelled = ok(await call(pf.cancelPurchaseOrder(po2.id, { reason: "Supplier cannot cut the plate" }, buyer)));
    assert.deepEqual(cancelled.reopened.map((x: { number: string }) => x.number), [r.number]);
    rx = await reload(r.id);
    assert.deepEqual([rx.status, rx.purchaseOrderId, Number(rx.lines[0].orderedQty), Number(rx.lines[1].orderedQty)], ["APPROVED", po1.id, 5, 0]);
    assert.ok((await audits(r.id)).some((a) => a.action === "REOPEN"));
    // … and the next direct PO for the rest orders it again
    const po3 = ok(await createPo([{ itemId: plate.id, description: "Plate (second supplier lot)", qty: 3, rate: 72, requisitionLineId: l2.id }]));
    rx = await reload(r.id);
    assert.deepEqual([rx.status, rx.purchaseOrderId], ["ORDERED", po1.id]);
    assert.equal((await converts(r.id)).filter((d) => d.fullyOrdered && d.purchaseOrders[0] === po3.number).length, 1);

    // a rejected direct PO is final: like a cancel it releases the indent and re-opens the requisition
    const rj = await approvedReq([{ itemId: bar.id, qty: 6, vendorId: supplier.id }]);
    const rjPo = ok(await createPo([{ itemId: bar.id, description: "EN8 bar", qty: 6, rate: 95, requisitionLineId: rj.lines[0].id }]));
    assert.deepEqual([(await reload(rj.id)).status, (await reload(rj.id)).purchaseOrderId], ["ORDERED", rjPo.id]);
    ok(await call(runAction("purchase-orders", rjPo.id, "submit", undefined, {}, buyer)));
    const rejectedPo = ok(await call(runAction("purchase-orders", rjPo.id, "reject", undefined, { reason: "Rate above the last order" }, manager)));
    assert.deepEqual(rejectedPo.reopened.map((x: { number: string }) => x.number), [rj.number]);
    const rjx = await reload(rj.id);
    assert.deepEqual([rjx.status, rjx.purchaseOrderId, Number(rjx.lines[0].orderedQty)], ["APPROVED", null, 0], "nothing is on order any more");

    // ── a requisition an open RFQ still sources is left to the RFQ award ──
    const rq = await approvedReq([{ itemId: bar.id, qty: 4, vendorId: supplier.id }]);
    const rfq = await prisma.rfq.create({ data: { number: "RFQ-DPO-1", date: businessDay(), requisitionId: rq.id, status: "AWARDED" } });
    const auditsBefore = (await audits(rq.id)).map((a) => a.action);
    const notesBefore = await prisma.notification.count({ where: { userId: pe.id } });
    const poCount = await prisma.purchaseOrder.count();
    const direct = await createPo([{ itemId: bar.id, description: "EN8 bar", qty: 4, rate: 90, requisitionLineId: rq.lines[0].id }]);
    assert.equal(direct.status, 409, JSON.stringify(direct.body));
    assert.match(direct.body.error, new RegExp(`${rq.number} is out for quotation on RFQ-DPO-1: award or cancel the RFQ`));
    assert.equal(await prisma.purchaseOrder.count(), poCount, "the refused PO is not created");
    assert.equal(Number((await reload(rq.id)).lines[0].orderedQty), 0, "nothing is claimed");
    // another RFQ's award may not claim them either; the sourcing RFQ's own award does
    assert.equal((await call(createDoc("purchase-orders", { partyId: supplier.id, date: today, lines: [{ itemId: bar.id, description: "EN8 bar", qty: 4, rate: 90, requisitionLineId: rq.lines[0].id }] }, buyer, { rfqId: rfq.id + 1000 }))).status, 409);
    ok(await call(createDoc("purchase-orders", { partyId: supplier.id, date: today, notes: "RFQ award", lines: [{ itemId: bar.id, description: "EN8 bar", qty: 4, rate: 90, requisitionLineId: rq.lines[0].id }] }, buyer, { rfqId: rfq.id })));
    const rqx = await reload(rq.id);
    assert.deepEqual([rqx.status, rqx.purchaseOrderId, Number(rqx.lines[0].orderedQty)], ["APPROVED", null, 4], "the quantity is claimed, the status is the award's");
    assert.deepEqual((await audits(rq.id)).map((a) => a.action), auditsBefore, "no CONVERT audit");
    assert.equal(await prisma.notification.count({ where: { userId: pe.id } }), notesBefore, "no notification");

    // ── an ORDERED requisition (the rest closed on purpose) is not touched again ──
    const rc = await approvedReq([{ itemId: bar.id, qty: 10, vendorId: supplier.id }]);
    ok(await call(reqApi.requisitionAction(rc.id, "convert", { lines: [{ lineId: rc.lines[0].id, qty: 3 }] }, buyer)));
    assert.equal(ok(await call(reqApi.requisitionAction(rc.id, "cancel", { reason: "Rest from stock" }, buyer))).closed, true);
    const rcAudits = (await audits(rc.id)).length;
    ok(await createPo([{ itemId: bar.id, description: "EN8 bar top-up", qty: 2, rate: 90, requisitionLineId: rc.lines[0].id }]));
    const rcx = await reload(rc.id);
    assert.deepEqual([rcx.status, Number(rcx.lines[0].orderedQty)], ["ORDERED", 5]);
    assert.equal((await audits(rc.id)).length, rcAudits, "no new requisition audit");

    // ── PO line description: a blank one takes the item's name, a given one is kept ──
    const reqAuditCount = await prisma.auditLog.count({ where: { entity: "PurchaseRequisition" } });
    const free = ok(await createPo([
      { itemId: bar.id, qty: 2, rate: 90 },
      { itemId: plate.id, description: "   ", qty: 1, rate: 70 },
      { itemId: plate.id, description: "Plate cut to 300 x 300", qty: 1, rate: 75 },
    ]));
    const freeLines = await prisma.purchaseOrderLine.findMany({ where: { poId: free.id }, orderBy: { id: "asc" } });
    assert.deepEqual(freeLines.map((l) => l.description), ["EN8 round bar 40 mm", "MS plate 10 mm", "Plate cut to 300 x 300"]);
    assert.equal(await prisma.auditLog.count({ where: { entity: "PurchaseRequisition" } }), reqAuditCount, "a PO without indent lines touches no requisition");
    const po1Line = await prisma.purchaseOrderLine.findFirstOrThrow({ where: { poId: po1.id } });
    assert.equal(po1Line.description, "EN8 bar for the frame");
  } finally {
    await db.cleanup();
  }
});
