import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 · B1 purchaseControls: PO creation rules (active supplier, receipt tolerance, project
 * gate, indent policy and requisition-line claims), APPROVE_PO grant / limit / maker-checker,
 * the required reject reason (C5), cancel and short-close with requisition release, the pending-receipts
 * register, ItemVendor defaults (rate, preferred vendor, MOQ warning) and the dashboard counts.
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
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (pattern) assert.match(String(result.body.error), pattern);
}

const fakeUser = (id: number, role: SessionUser["role"], departmentId: number | null = null): SessionUser => ({
  id, email: `${role.toLowerCase()}@route.test`, name: role, role, departmentId,
});

it("purchase controls: PO rules, approval matrix, requisition partial convert, cancel / short-close, pending receipts, dashboards", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const pf = await import("../src/server/api/purchaseFlow");
    const reqApi = await import("../src/server/api/requisitions");
    const { loadPurchaseActions } = await import("../src/lib/dashboards/purchase");
    const { loadOfficeHome } = await import("../src/lib/dashboards/home");
    const { businessDay, todayISO } = await import("../src/lib/format");

    const mch = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const mkUser = async (email: string, role: SessionUser["role"], departmentId: number | null = null): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role, departmentId } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId };
    };
    const admin = await mkUser("admin@pc.test", "ADMIN");
    const manager = await mkUser("manager@pc.test", "MANAGER");
    const staff = await mkUser("staff@pc.test", "STAFF");
    const buyer = await mkUser("buyer@pc.test", "STAFF");
    const pe = await mkUser("pe@pc.test", "PROJECT_ENGINEER", mch.id);
    const dh = await mkUser("dh@pc.test", "DEPARTMENT_HEAD", mch.id);
    await prisma.userGrant.create({ data: { userId: buyer.id, grant: "APPROVE_PO", limitAmount: 1000, grantedById: admin.id } });
    await prisma.userGrant.create({ data: { userId: buyer.id, grant: "APPROVE_INDENT", grantedById: admin.id } });

    const s1 = await prisma.party.create({ data: { code: "S-1", name: "Alpha Steel Traders", type: "SUPPLIER" } });
    const s2 = await prisma.party.create({ data: { code: "S-2", name: "Beta Hardware Mart", type: "BOTH" } });
    const cust = await prisma.party.create({ data: { code: "C-1", name: "Gamma Buyer", type: "CUSTOMER" } });
    const dormant = await prisma.party.create({ data: { code: "S-9", name: "Dormant Metals", type: "SUPPLIER", isActive: false } });
    const rm1 = await prisma.item.create({ data: { code: "RM-1", name: "SS bar 40", gstRate: 18, purchaseRate: 100, preferredVendorId: s1.id } });
    const rm2 = await prisma.item.create({ data: { code: "RM-2", name: "MS plate 10", gstRate: 12, purchaseRate: 50 } });
    const company = await prisma.company.create({ data: { name: "Test Forge Works", gstin: "27AAAAA0000A1Z5" } });
    const setFlags = (data: Record<string, unknown>) => prisma.company.update({ where: { id: company.id }, data });

    const today = todayISO();
    const inDays = (n: number) => new Date(businessDay().getTime() + n * 86_400_000).toISOString().slice(0, 10);
    const createPo = (body: Record<string, unknown>, user: SessionUser) => call(createDoc("purchase-orders", body, user));
    const act = (id: number, action: string, user: SessionUser, body: Record<string, unknown> = {}) =>
      call(runAction("purchase-orders", id, action, undefined, body, user));
    const reqAct = (id: number, action: string, user: SessionUser, body: Record<string, unknown> = {}) =>
      call(reqApi.requisitionAction(id, action, body, user));
    const poBody = (partyId: number, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
      ({ partyId, date: today, expectedDate: inDays(10), notes: "Test order", lines, ...extra });
    const line1 = (qty = 10, rate = 100, extra: Record<string, unknown> = {}) => ({ itemId: rm1.id, description: "SS bar", qty, rate, ...extra });
    const approvedReq = async (lines: Record<string, unknown>[]) => {
      const created = ok(await call(reqApi.createRequisition({ lines, submit: true, purpose: "Shop stock" }, pe)));
      ok(await reqAct(created.id, "approve", manager));
      return prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: created.id }, include: { lines: { orderBy: { id: "asc" } } } });
    };
    const reload = (id: number) => prisma.purchaseRequisition.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });

    // ── 1. createDoc("purchase-orders"): supplier, tolerance, project ──
    rejected(await createPo(poBody(0, [line1()]), staff), 400, /Select a supplier/);
    rejected(await createPo(poBody(cust.id, [line1()]), staff), 400, /Select a supplier for purchase order/);
    rejected(await createPo(poBody(dormant.id, [line1()]), staff), 422, /Dormant Metals is inactive/);
    rejected(await createPo(poBody(s1.id, [line1()], { receiptTolerancePct: 30 }), staff), 422, /between 0 and 25/);
    rejected(await createPo(poBody(s1.id, [line1()], { receiptTolerancePct: -1 }), staff), 422, /between 0 and 25/);
    const onHold = await prisma.project.create({ data: { code: "PRJ-T1", name: "Held line", status: "ON_HOLD" } });
    rejected(await createPo(poBody(s1.id, [line1()], { projectId: onHold.id }), staff), 409, /PRJ-T1 is on hold/);
    const planning = await prisma.project.create({ data: { code: "PRJ-T2", name: "New line", status: "PLANNING" } });
    await setFlags({ requireProjectApproval: true });
    rejected(await createPo(poBody(s1.id, [line1()], { projectId: planning.id }), staff), 409, /not approved yet/);
    await setFlags({ requireProjectApproval: false });

    const poA = ok(await createPo(poBody(s1.id, [line1()], { receiptTolerancePct: 5, projectId: planning.id }), staff));
    let po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poA.id }, include: { lines: true } });
    assert.equal(po.status, "DRAFT");
    assert.equal(po.createdById, staff.id, "the maker is recorded");
    assert.equal(Number(po.receiptTolerancePct), 5);
    assert.equal(po.projectId, planning.id);
    assert.equal(Number(po.subtotal), 1000);
    assert.equal(Number(po.total), 1180);
    assert.equal(po.lines[0].requisitionLineId, null);

    // ── 2. indent policy and requisition-line claims ──
    await setFlags({ requireIndentForPo: true });
    rejected(await createPo(poBody(s1.id, [line1()]), staff), 422, /Company policy: raise this PO from an approved indent/);
    const rA = await approvedReq([{ itemId: rm1.id, qty: 10, vendorId: s1.id }]);
    const rAl = rA.lines[0].id;
    const claimed = ok(await createPo(poBody(s1.id, [line1(4, 100, { requisitionLineId: rAl })]), staff));
    let rAx = await reload(rA.id);
    assert.equal(Number(rAx.lines[0].orderedQty), 4);
    assert.equal(rAx.status, "APPROVED", "a partial direct PO keeps the requisition open for the rest (fully claimed: tests/requisition-direct-po)");
    assert.equal(rAx.purchaseOrderId, claimed.id, "the direct PO becomes the requisition's header link");
    const claimedPo = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: claimed.id }, include: { lines: true } });
    assert.equal(claimedPo.lines[0].requisitionLineId, rAl);
    rejected(await createPo(poBody(s1.id, [line1(7, 100, { requisitionLineId: rAl })]), staff), 422, /ordering 7 exceeds what is left on requisition .* \(6 of 10\)/);
    rejected(await createPo(poBody(s1.id, [{ itemId: rm2.id, qty: 1, rate: 50, requisitionLineId: rAl }]), staff), 422, /item differs/);
    rejected(await createPo(poBody(s1.id, [line1(1, 100, { requisitionLineId: "abc" })]), staff), 422, /Invalid requisition line/);
    const draftReq = ok(await call(reqApi.createRequisition({ lines: [{ itemId: rm1.id, qty: 2 }] }, pe)));
    const draftLine = (await reload(draftReq.id)).lines[0].id;
    rejected(await createPo(poBody(s1.id, [line1(1, 100, { requisitionLineId: draftLine })]), staff), 422, /only an approved requisition can be ordered/);
    rAx = await reload(rA.id);
    assert.equal(Number(rAx.lines[0].orderedQty), 4, "failed attempts claim nothing");
    await setFlags({ requireIndentForPo: false });

    // ── 3. ItemVendor: MOQ warning, last rate recorded on approval ──
    await prisma.itemVendor.create({ data: { itemId: rm2.id, partyId: s2.id, lastRate: 55, moq: 50, isPreferred: true, lastSource: "QUOTE" } });
    const small = ok(await createPo(poBody(s2.id, [{ itemId: rm2.id, description: "MS plate", qty: 10, rate: 55 }]), staff));
    assert.ok((small.warnings ?? []).some((w: string) => /below Beta Hardware Mart's minimum order quantity of 50/.test(w)), JSON.stringify(small));
    const big = ok(await createPo(poBody(s2.id, [{ itemId: rm2.id, description: "MS plate", qty: 60, rate: 55 }]), staff));
    assert.equal(big.warnings, undefined, "no warning at or above the MOQ");
    const terms = await pf.vendorTermsFor([rm2.id], prisma);
    assert.equal(pf.termsOf(terms, rm2.id, s2.id)?.lastRate, 55);
    await prisma.itemVendor.update({ where: { itemId_partyId: { itemId: rm2.id, partyId: s2.id } }, data: { validUntil: new Date("2001-01-01T00:00:00.000Z") } });
    assert.equal(pf.termsOf(await pf.vendorTermsFor([rm2.id], prisma), rm2.id, s2.id)?.lastRate, null, "an expired price offers no rate");
    await prisma.itemVendor.update({ where: { itemId_partyId: { itemId: rm2.id, partyId: s2.id } }, data: { validUntil: null } });

    // ── 4. submit → approval matrix ──
    ok(await act(poA.id, "submit", staff));
    assert.ok(await prisma.notification.findFirst({ where: { userId: buyer.id, title: { contains: "awaits approval" } } }), "APPROVE_PO holders hear about it");
    assert.equal(await prisma.notification.count({ where: { userId: staff.id, title: { contains: "awaits approval" } } }), 0, "not the submitter");
    rejected(await act(poA.id, "approve", staff), 403, /PO approval right/);
    rejected(await act(poA.id, "approve", pe), 403, /PO approval right/);
    rejected(await act(poA.id, "approve", buyer), 403, /exceeds your approval limit/);
    await setFlags({ poApprovalLimit: 1000 });
    rejected(await act(poA.id, "approve", manager), 403, /exceeds your approval limit/, );
    await setFlags({ poApprovalLimit: null });
    rejected(await act(poA.id, "reject", staff), 403, /PO approval right/);
    await prisma.userGrant.update({ where: { userId_grant: { userId: buyer.id, grant: "APPROVE_PO" } }, data: { limitAmount: 100_000 } });
    ok(await act(poA.id, "approve", buyer));
    po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poA.id }, include: { lines: true } });
    assert.equal(po.status, "APPROVED");
    assert.equal(po.approvedById, buyer.id);
    assert.ok(po.approvedAt);
    rejected(await act(poA.id, "approve", buyer), 409, /Cannot approve a APPROVED purchase order/);
    const iv = await prisma.itemVendor.findUniqueOrThrow({ where: { itemId_partyId: { itemId: rm1.id, partyId: s1.id } } });
    assert.equal(Number(iv.lastRate), 100);
    assert.equal(iv.lastSource, "PO");
    assert.equal(iv.lastRefNo, po.number);
    assert.equal(iv.isPreferred, false, "approval never marks a preferred vendor");
    const approveAudit = await prisma.auditLog.findFirst({ where: { entity: "PurchaseOrder", entityId: poA.id, action: "APPROVE" } });
    assert.ok(approveAudit?.details?.includes("1180"));

    // maker-checker: the creator cannot approve their own PO (Admin exempt)
    await setFlags({ poMakerChecker: true });
    const own = ok(await createPo(poBody(s1.id, [line1(2)]), buyer));
    ok(await act(own.id, "submit", buyer));
    rejected(await act(own.id, "approve", buyer), 403, /another approver must approve it \(maker-checker\)/);
    ok(await act(own.id, "approve", manager));
    const adminOwn = ok(await createPo(poBody(s1.id, [line1(2)]), admin));
    ok(await act(adminOwn.id, "submit", admin));
    ok(await act(adminOwn.id, "approve", admin));
    await setFlags({ poMakerChecker: false });

    // reject: a reason is required (REJECT_REASON_REQUIRED, flipped by C5) and stored
    const rj1 = ok(await createPo(poBody(s1.id, [line1(1)]), staff));
    ok(await act(rj1.id, "submit", staff));
    rejected(await act(rj1.id, "reject", manager), 422, /Give a reason for rejecting the purchase order/);
    rejected(await act(rj1.id, "reject", manager, { reason: "   " }), 422, /at least 3 characters/);
    rejected(await act(rj1.id, "reject", manager, { reason: "no" }), 422, /at least 3 characters/);
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: rj1.id } })).status, "PENDING_APPROVAL", "a refused reject changes nothing");
    ok(await act(rj1.id, "reject", manager, { reason: "Not needed this quarter" }));
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: rj1.id } })).rejectReason, "Not needed this quarter");
    const rj2 = ok(await createPo(poBody(s1.id, [line1(1)]), staff));
    ok(await act(rj2.id, "submit", staff));
    ok(await act(rj2.id, "reject", buyer, { reason: "Rate above the last quote" }));
    const rj2Row = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: rj2.id } });
    assert.equal(rj2Row.status, "REJECTED");
    assert.equal(rj2Row.rejectReason, "Rate above the last quote");
    rejected(await act(rj2.id, "reject", buyer), 409, /Cannot reject a REJECTED/);

    // ── 5. requisition convert: ItemVendor defaults, partial orders, open RFQ, over-order ──
    const rB = await approvedReq([{ itemId: rm1.id, qty: 10 }, { itemId: rm2.id, qty: 100, estRate: 48 }]);
    const [b1, b2] = rB.lines;
    assert.equal(b1.vendorId, s1.id, "the item's preferred vendor fills the line");
    const part = ok(await reqAct(rB.id, "convert", staff, { lines: [{ lineId: b1.id, qty: 4 }, { lineId: b2.id, qty: 0 }] }));
    assert.equal(part.purchaseOrders.length, 1);
    assert.equal(part.fullyOrdered, false);
    let rBx = await reload(rB.id);
    assert.equal(rBx.status, "APPROVED", "a partial convert keeps the requisition open");
    assert.equal(rBx.purchaseOrderId, part.purchaseOrders[0].id);
    assert.equal(Number(rBx.lines[0].orderedQty), 4);
    assert.equal(Number(rBx.lines[1].orderedQty), 0);
    const partPo = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: part.purchaseOrders[0].id }, include: { lines: true } });
    assert.equal(Number(partPo.lines[0].qty), 4);
    assert.equal(Number(partPo.lines[0].rate), 100, "the approved PO rate (ItemVendor.lastRate) is the default");
    assert.equal(partPo.lines[0].requisitionLineId, b1.id);
    assert.equal(partPo.createdById, staff.id);
    rejected(await reqAct(rB.id, "convert", staff, { lines: [{ lineId: b1.id, qty: 7 }] }), 422, /RM-1: 7 is more than what is left to order .* \(6 of 10\)/);
    const rfq = await prisma.rfq.create({ data: { number: "RFQ-T-1", date: businessDay(), requisitionId: rB.id, status: "SENT" } });
    rejected(await reqAct(rB.id, "convert", staff), 409, new RegExp(`Requisition ${rB.number} has an open RFQ RFQ-T-1 — award or cancel it first`));
    await prisma.rfq.update({ where: { id: rfq.id }, data: { status: "CANCELLED" } });
    const rest = ok(await reqAct(rB.id, "convert", staff));
    assert.equal(rest.fullyOrdered, true);
    assert.equal(rest.purchaseOrders.length, 2, "remaining RM-1 to S-1, RM-2 to its preferred price-list vendor");
    rBx = await reload(rB.id);
    assert.equal(rBx.status, "ORDERED");
    assert.equal(rBx.purchaseOrderId, part.purchaseOrders[0].id, "the header keeps the first PO");
    assert.equal(Number(rBx.lines[0].orderedQty), 10);
    assert.equal(Number(rBx.lines[1].orderedQty), 100);
    assert.equal(rBx.lines[1].vendorId, s2.id);
    const restPos = await prisma.purchaseOrder.findMany({ where: { id: { in: rest.purchaseOrders.map((p: { id: number }) => p.id) } }, include: { lines: true }, orderBy: { id: "asc" } });
    const s1Rest = restPos.find((p) => p.partyId === s1.id)!;
    const s2Rest = restPos.find((p) => p.partyId === s2.id)!;
    assert.equal(Number(s1Rest.lines[0].qty), 6);
    assert.equal(Number(s2Rest.lines[0].rate), 55, "a valid price-list rate beats the estimated rate");
    rejected(await reqAct(rB.id, "convert", staff), 409, /approved/);

    // ── 6. cancel: releases the indent, re-opens and re-points the requisition ──
    rejected(await call(pf.cancelPurchaseOrder(s2Rest.id, { reason: "no" }, staff)), 422, /at least 3 characters/);
    const cancelled = ok(await call(pf.cancelPurchaseOrder(s2Rest.id, { reason: "Supplier out of stock" }, staff)));
    assert.deepEqual(cancelled.reopened.map((r: { number: string }) => r.number), [rB.number]);
    let cRow = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: s2Rest.id } });
    assert.equal(cRow.status, "CANCELLED");
    assert.equal(cRow.cancelReason, "Supplier out of stock");
    assert.ok(cRow.cancelledAt);
    rBx = await reload(rB.id);
    assert.equal(rBx.status, "APPROVED", "the requisition can be sourced again");
    assert.equal(Number(rBx.lines[1].orderedQty), 0);
    assert.equal(rBx.purchaseOrderId, part.purchaseOrders[0].id);
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "PurchaseRequisition", entityId: rB.id, action: "REOPEN" } }));
    rejected(await call(pf.cancelPurchaseOrder(s2Rest.id, { reason: "Again please" }, staff)), 409, /cancelled purchase order cannot be cancelled/);
    ok(await call(pf.cancelPurchaseOrder(part.purchaseOrders[0].id, { reason: "Merged into one order" }, staff)));
    rBx = await reload(rB.id);
    assert.equal(rBx.purchaseOrderId, s1Rest.id, "the header moves to the requisition's other live PO");
    assert.equal(Number(rBx.lines[0].orderedQty), 6);

    // ── 7. short-close: receipts first, no pending GRN, releases the open quantity ──
    ok(await act(s1Rest.id, "submit", staff));
    ok(await act(s1Rest.id, "approve", manager));
    rejected(await call(pf.shortClosePurchaseOrder(s1Rest.id, { reason: "Closing the balance" }, manager)), 409, /Nothing has been received .* cancel it instead/);
    const s1Line = s1Rest.lines[0];
    await prisma.gRN.create({ data: { number: "GRN-T-1", date: businessDay(), poId: s1Rest.id, partyId: s1.id, status: "ACCEPTED", lines: { create: [{ itemId: rm1.id, qty: 2, qtyAccepted: 2, poLineId: s1Line.id }] } } });
    await prisma.purchaseOrderLine.update({ where: { id: s1Line.id }, data: { qtyReceived: 2 } });
    await prisma.purchaseOrder.update({ where: { id: s1Rest.id }, data: { status: "PARTIALLY_RECEIVED" } });
    rejected(await call(pf.cancelPurchaseOrder(s1Rest.id, { reason: "Not needed now" }, staff)), 409, /short-close it instead/);
    const pendingGrn = await prisma.gRN.create({ data: { number: "GRN-T-2", date: businessDay(), poId: s1Rest.id, partyId: s1.id, status: "PENDING", lines: { create: [{ itemId: rm1.id, qty: 1, poLineId: s1Line.id }] } } });
    rejected(await call(pf.shortClosePurchaseOrder(s1Rest.id, { reason: "Closing the balance" }, staff)), 403, /PO approval right/);
    rejected(await call(pf.shortClosePurchaseOrder(s1Rest.id, { reason: "Closing the balance" }, manager)), 409, /GRN-T-2 is still pending/);

    // pending receipts while GRN-T-2 waits at the gate
    const pr = await pf.pendingReceipts(prisma, { poId: s1Rest.id });
    assert.equal(pr.rows.length, 1);
    assert.deepEqual(
      { ordered: pr.rows[0].ordered, received: pr.rows[0].received, onPendingGrn: pr.rows[0].onPendingGrn, open: pr.rows[0].open, toArrive: pr.rows[0].toArrive },
      { ordered: 6, received: 2, onPendingGrn: 1, open: 4, toArrive: 3 },
    );
    assert.equal(pr.rows[0].pendingValue, 300);
    const viaRoute = ok(await call(pf.listPendingReceipts(new URLSearchParams(`poId=${s1Rest.id}`))));
    assert.equal(viaRoute.totals.lines, 1);
    rejected(await call(pf.listPendingReceipts(new URLSearchParams("poId=abc"))), 422);

    await prisma.gRN.update({ where: { id: pendingGrn.id }, data: { status: "REJECTED" } });
    const sc = ok(await call(pf.shortClosePurchaseOrder(s1Rest.id, { reason: "Balance not required" }, manager)));
    assert.equal(sc.status, "SHORT_CLOSED");
    const scRow = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: s1Rest.id }, include: { lines: true } });
    assert.equal(scRow.status, "SHORT_CLOSED");
    assert.equal(scRow.shortCloseReason, "Balance not required");
    assert.equal(Number(scRow.lines[0].qtyShortClosed), 4);
    rBx = await reload(rB.id);
    assert.equal(Number(rBx.lines[0].orderedQty), 2, "the short-closed quantity goes back to the indent");
    assert.equal(rBx.purchaseOrderId, s1Rest.id, "a short-closed PO still ordered what it received");
    assert.equal((await pf.pendingReceipts(prisma, { poId: s1Rest.id })).rows.length, 0, "nothing left to receive");
    rejected(await call(pf.shortClosePurchaseOrder(s1Rest.id, { reason: "Again please" }, manager)), 409, /short-closed purchase order cannot be short-closed/);
    rejected(await call(pf.shortClosePurchaseOrder(rj1.id, { reason: "Wrong state" }, manager)), 409, /rejected purchase order cannot be short-closed/);

    // an ORDERED requisition re-opens when a short-close leaves a line short
    const rC = await approvedReq([{ itemId: rm1.id, qty: 5, vendorId: s1.id }]);
    const conv = ok(await reqAct(rC.id, "convert", staff));
    assert.equal((await reload(rC.id)).status, "ORDERED");
    const cPoId = conv.purchaseOrders[0].id;
    ok(await act(cPoId, "submit", staff));
    ok(await act(cPoId, "approve", manager));
    const cLine = (await prisma.purchaseOrderLine.findFirstOrThrow({ where: { poId: cPoId } }));
    await prisma.gRN.create({ data: { number: "GRN-T-3", date: businessDay(), poId: cPoId, partyId: s1.id, status: "ACCEPTED", lines: { create: [{ itemId: rm1.id, qty: 3, qtyAccepted: 3, poLineId: cLine.id }] } } });
    await prisma.purchaseOrderLine.update({ where: { id: cLine.id }, data: { qtyReceived: 3 } });
    await prisma.purchaseOrder.update({ where: { id: cPoId }, data: { status: "PARTIALLY_RECEIVED" } });
    const sc2 = ok(await call(pf.shortClosePurchaseOrder(cPoId, { reason: "Drawing revised" }, buyer)));
    assert.deepEqual(sc2.reopened.map((r: { number: string }) => r.number), [rC.number]);
    const rCx = await reload(rC.id);
    assert.equal(rCx.status, "APPROVED");
    assert.equal(Number(rCx.lines[0].orderedQty), 3);

    // pending receipts: overdue and the filters
    const late = ok(await createPo({ partyId: s2.id, date: inDays(-20), expectedDate: inDays(-2), lines: [{ itemId: rm2.id, description: "MS plate", qty: 60, rate: 55 }] }, staff));
    ok(await act(late.id, "submit", staff));
    ok(await act(late.id, "approve", manager));
    const lateRows = await pf.pendingReceipts(prisma, { partyId: s2.id, overdueOnly: true });
    assert.ok(lateRows.rows.some((r) => r.poId === late.id && r.overdue && r.daysLate === 2));
    assert.ok(lateRows.rows.every((r) => r.partyId === s2.id && r.overdue));
    assert.equal(lateRows.totals.overdueValue, lateRows.totals.pendingValue);

    // ── 8. cancel guards: a pending receipt blocks, an approved PO with nothing received cancels ──
    const blocked = ok(await createPo(poBody(s1.id, [line1(3)]), staff));
    ok(await act(blocked.id, "submit", staff));
    ok(await act(blocked.id, "approve", manager));
    const bLine = await prisma.purchaseOrderLine.findFirstOrThrow({ where: { poId: blocked.id } });
    const gate = await prisma.gRN.create({ data: { number: "GRN-T-4", date: businessDay(), poId: blocked.id, partyId: s1.id, status: "PENDING", lines: { create: [{ itemId: rm1.id, qty: 1, poLineId: bLine.id }] } } });
    rejected(await call(pf.cancelPurchaseOrder(blocked.id, { reason: "Not required" }, staff)), 409, /GRN-T-4 is pending .* reject it first/);
    await prisma.gRN.update({ where: { id: gate.id }, data: { status: "REJECTED" } });
    ok(await call(pf.cancelPurchaseOrder(blocked.id, { reason: "Not required" }, staff)));
    cRow = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: blocked.id } });
    assert.equal(cRow.status, "CANCELLED");
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "PurchaseOrder", entityId: blocked.id, action: "CANCEL" } }));

    // ── 9. requisition review by grant; cancel keeps cancelReason ──
    const rD = ok(await call(reqApi.createRequisition({ lines: [{ itemId: rm2.id, qty: 4 }], submit: true }, pe)));
    rejected(await reqAct(rD.id, "approve", staff), 403, /Indent approval right/);
    rejected(await reqAct(rD.id, "approve", dh), 403, /Indent approval right/);
    const rOwn = ok(await call(reqApi.createRequisition({ lines: [{ itemId: rm2.id, qty: 4 }], submit: true }, buyer)));
    rejected(await reqAct(rOwn.id, "approve", buyer), 403, /another manager/);

    // dashboards: requisitions awaiting review only for APPROVE_INDENT holders, POs within the approver's limit
    const pendingPo = ok(await createPo(poBody(s1.id, [line1(5)]), staff));
    ok(await act(pendingPo.id, "submit", staff));
    const staffDash = await loadPurchaseActions(staff);
    assert.equal(staffDash.indentApprover, false);
    assert.equal(staffDash.reqAwaiting, null, "no indent tile without the grant");
    assert.equal(staffDash.reqPendingVisible, 2, "a non-approver counts the pending indents of their own list (all, for purchasing)");
    assert.equal((await loadPurchaseActions(pe)).reqPendingVisible, 1, "a project engineer counts only their own, never the company-wide figure");
    assert.equal(staffDash.poApprover, false);
    assert.equal(staffDash.posAwaitingMeCount, 0);
    const buyerDash = await loadPurchaseActions(buyer);
    assert.equal(buyerDash.indentApprover, true);
    assert.equal(buyerDash.reqAwaiting, 1, "rD only: the buyer's own requisition waits for someone else");
    assert.equal(buyerDash.reqPendingVisible, null, "approvers get the review tile instead");
    assert.equal(buyerDash.poApprover, true);
    assert.equal(buyerDash.poLimit, 100_000);
    assert.ok(buyerDash.posAwaitingMe.some((p) => p.id === pendingPo.id));
    const managerDash = await loadPurchaseActions(manager);
    assert.equal(managerDash.reqAwaiting, 2);
    assert.ok(managerDash.receipts.lines >= 1);
    const staffHome = await loadOfficeHome(staff);
    assert.equal(staffHome.see.req, false);
    assert.equal(staffHome.attention.reqPending, 0);
    const buyerHome = await loadOfficeHome(buyer);
    assert.equal(buyerHome.see.req, true);
    assert.equal(buyerHome.attention.reqPending, 1);
    assert.equal((await loadOfficeHome(manager)).attention.reqPending, 2);
    assert.equal((await loadOfficeHome(admin)).attention.reqPending, 2, "an admin may review their own, none raised here");

    ok(await reqAct(rD.id, "approve", buyer));
    assert.equal((await loadPurchaseActions(buyer)).reqAwaiting, 0);
    ok(await reqAct(rD.id, "cancel", staff, { reason: "Covered from stock" }));
    const rDx = await reload(rD.id);
    assert.equal(rDx.status, "CANCELLED");
    assert.equal(rDx.cancelReason, "Covered from stock");
    assert.equal(rDx.rejectReason, "Cancelled: Covered from stock");

    // a partly ordered approved requisition is closed, not cancelled
    const rE = await approvedReq([{ itemId: rm1.id, qty: 8, vendorId: s1.id }]);
    ok(await reqAct(rE.id, "convert", staff, { lines: [{ lineId: rE.lines[0].id, qty: 3 }] }));
    const closed = ok(await reqAct(rE.id, "cancel", staff, { reason: "Rest is not needed" }));
    assert.equal(closed.closed, true);
    const rEx = await reload(rE.id);
    assert.equal(rEx.status, "ORDERED");
    assert.equal(rEx.cancelReason, "Rest is not needed");

    // ── 10. reject is final: like a cancel it releases the indent, re-opens and re-points ──
    const rF = await approvedReq([{ itemId: rm1.id, qty: 10, vendorId: s1.id }]);
    const f1 = ok(await reqAct(rF.id, "convert", staff, { lines: [{ lineId: rF.lines[0].id, qty: 4 }] })).purchaseOrders[0].id;
    const f2 = ok(await reqAct(rF.id, "convert", staff)).purchaseOrders[0].id;
    let rFx = await reload(rF.id);
    assert.deepEqual([rFx.status, rFx.purchaseOrderId, Number(rFx.lines[0].orderedQty)], ["ORDERED", f1, 10]);
    ok(await act(f1, "submit", staff));
    const rej = ok(await act(f1, "reject", manager, { reason: "Wrong grade quoted" }));
    assert.deepEqual(rej.reopened.map((r: { number: string }) => r.number), [rF.number]);
    rFx = await reload(rF.id);
    assert.deepEqual(
      [rFx.status, rFx.purchaseOrderId, Number(rFx.lines[0].orderedQty)], ["APPROVED", f2, 6],
      "the rejected 4 can be ordered again; the header moves to the requisition's live PO",
    );
    const rejAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "PurchaseOrder", entityId: f1, action: "REJECT" } });
    assert.match(rejAudit.details ?? "", /Wrong grade quoted/);
    assert.ok((rejAudit.details ?? "").includes(rF.number), "the audit names the re-opened requisition");
    const reopenAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "PurchaseRequisition", entityId: rF.id, action: "REOPEN" } });
    assert.match(reopenAudit.details ?? "", /rejected — Wrong grade quoted/);
    ok(await act(f2, "submit", staff));
    const rej2 = ok(await act(f2, "reject", manager, { reason: "Duplicate of the first order" }));
    assert.equal(rej2.reopened, undefined, "already open: nothing to re-open");
    rFx = await reload(rF.id);
    assert.deepEqual([rFx.status, rFx.purchaseOrderId, Number(rFx.lines[0].orderedQty)], ["APPROVED", null, 0], "nothing is on order any more");
    rejected(await call(pf.shortClosePurchaseOrder(f2, { reason: "Wrong state" }, manager)), 409, /rejected purchase order cannot be short-closed/);
    const again = ok(await reqAct(rF.id, "convert", staff));
    assert.equal(again.fullyOrdered, true, "the requisition can be sourced again after the rejections");
    rFx = await reload(rF.id);
    assert.deepEqual([rFx.status, rFx.purchaseOrderId], ["ORDERED", again.purchaseOrders[0].id]);
    // requisition audits carry the acting user
    const reqAudits = await prisma.auditLog.findMany({ where: { entity: "PurchaseRequisition", entityId: rF.id }, orderBy: { id: "asc" } });
    assert.deepEqual(reqAudits.map((a) => a.action), ["CREATE", "SUBMIT", "APPROVE", "CONVERT", "CONVERT", "REOPEN", "CONVERT"]);
    assert.deepEqual(reqAudits.map((a) => a.userId), [pe.id, pe.id, manager.id, staff.id, staff.id, manager.id, staff.id]);

    // ── 11. a closed requisition ("Close the rest") is not re-opened by a short-close of its PO ──
    const ePo = await prisma.purchaseOrder.findFirstOrThrow({ where: { lines: { some: { requisitionLineId: rE.lines[0].id } } }, include: { lines: true } });
    ok(await act(ePo.id, "submit", staff));
    ok(await act(ePo.id, "approve", manager));
    await prisma.gRN.create({ data: { number: "GRN-T-5", date: businessDay(), poId: ePo.id, partyId: s1.id, status: "ACCEPTED", lines: { create: [{ itemId: rm1.id, qty: 1, qtyAccepted: 1, poLineId: ePo.lines[0].id }] } } });
    await prisma.purchaseOrderLine.update({ where: { id: ePo.lines[0].id }, data: { qtyReceived: 1 } });
    await prisma.purchaseOrder.update({ where: { id: ePo.id }, data: { status: "PARTIALLY_RECEIVED" } });
    const eSc = ok(await call(pf.shortClosePurchaseOrder(ePo.id, { reason: "Balance not required" }, manager)));
    assert.deepEqual(eSc.reopened, [], "the rest was closed on purpose");
    const rEy = await reload(rE.id);
    assert.deepEqual([rEy.status, Number(rEy.lines[0].orderedQty), rEy.purchaseOrderId], ["ORDERED", 1, ePo.id]);
    assert.equal(await prisma.auditLog.count({ where: { entity: "PurchaseRequisition", entityId: rE.id, action: "REOPEN" } }), 0);
    // … it re-opens only when nothing at all is on order for it any more
    const rG = await approvedReq([{ itemId: rm1.id, qty: 5, vendorId: s1.id }]);
    const gPo = ok(await reqAct(rG.id, "convert", staff, { lines: [{ lineId: rG.lines[0].id, qty: 2 }] })).purchaseOrders[0].id;
    assert.equal(ok(await reqAct(rG.id, "cancel", staff)).closed, true, "closing the rest needs no reason");
    const closeAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "PurchaseRequisition", entityId: rG.id, action: "CLOSE" } });
    assert.equal(closeAudit.userId, staff.id);
    const gCancel = ok(await call(pf.cancelPurchaseOrder(gPo, { reason: "Supplier closed shop" }, staff)));
    assert.deepEqual(gCancel.reopened.map((r: { number: string }) => r.number), [rG.number]);
    const rGx = await reload(rG.id);
    assert.deepEqual([rGx.status, Number(rGx.lines[0].orderedQty), rGx.purchaseOrderId], ["APPROVED", 0, null]);

    // ── 12. convert names the vendor that is no longer an active supplier ──
    const rH = await approvedReq([{ itemId: rm2.id, qty: 2, vendorId: s2.id }]);
    await prisma.party.update({ where: { id: s2.id }, data: { isActive: false } });
    rejected(await reqAct(rH.id, "convert", staff), 422, /active supplier — Beta Hardware Mart \(RM-2\) is not: choose another vendor/);
    assert.equal(Number((await reload(rH.id)).lines[0].orderedQty), 0, "a refused convert claims nothing");
    await prisma.party.update({ where: { id: s2.id }, data: { isActive: true } });

    // home receipts trend: TDS settlements are not money collected
    await prisma.payment.create({ data: { number: "RCT-T-1", date: businessDay(), direction: "RECEIPT", partyId: cust.id, amount: 1000, mode: "BANK" } });
    await prisma.payment.create({ data: { number: "RCT-T-2", date: businessDay(), direction: "RECEIPT", partyId: cust.id, amount: 200, mode: "TDS" } });
    const adminHome = await loadOfficeHome(admin);
    assert.equal(adminHome.trend[adminHome.trend.length - 1].values[1], 1000);
  } finally {
    await db.cleanup();
  }
});

// Runs after the DB test: @/lib/db binds to the first test database it sees (no DB access here).
it("purchase controls: route permissions (approve/reject at read level, cancel/short-close write, pending receipts)", async () => {
  const { authorizeRoute } = await import("../src/server/api/rbac");
  const staff = fakeUser(1, "STAFF");
  const manager = fakeUser(2, "MANAGER");
  const pe = fakeUser(3, "PROJECT_ENGINEER");
  const dh = fakeUser(4, "DEPARTMENT_HEAD", 1);
  const operator = fakeUser(5, "OPERATOR", 1);
  const check = (method: "GET" | "POST", path: string, user: SessionUser) => authorizeRoute(method, path.split("/").filter(Boolean), user);

  assert.equal(check("POST", "purchase-orders/1/approve", staff), null, "the grant is checked in the handler");
  assert.equal(check("POST", "purchase-orders/1/reject", staff), null);
  assert.equal(check("POST", "purchase-orders/1/approve", manager), null);
  assert.equal(check("POST", "purchase-orders/1/approve", operator)?.status, 403, "no purchase-order access at all");
  assert.equal(check("POST", "purchase-orders/1/submit", staff), null);
  assert.equal(check("POST", "purchase-orders/1/cancel", staff), null);
  assert.equal(check("POST", "purchase-orders/1/short-close", staff), null);
  assert.equal(check("POST", "purchase-orders/1/cancel", pe)?.status, 403, "cancel needs purchase-order write");
  assert.equal(check("POST", "purchase-orders/1/short-close", pe)?.status, 403);
  assert.equal(check("GET", "purchase/pending-receipts", staff), null);
  assert.equal(check("GET", "purchase/pending-receipts", operator)?.status, 403);
  assert.equal(check("POST", "requisitions/1/approve", dh), null, "indent review: requisitions read + APPROVE_INDENT in the handler");
  assert.equal(check("POST", "requisitions/1/reject", staff), null);
  assert.equal(check("POST", "requisitions/1/approve", operator)?.status, 403);

  // the round-3 contract for this extension: nothing it does not own (round3-contracts lists these routes)
  const { purchaseFlowExt } = await import("../src/server/api/ext/purchaseFlow");
  assert.equal(purchaseFlowExt.name, "purchaseFlow");
  const fakeReq = new Request("http://localhost/api/x") as unknown as import("next/server").NextRequest;
  const foreign: [import("../src/server/api/rbac").HttpMethod, string[]][] = [
    ["GET", ["purchase-orders"]], ["GET", ["purchase-orders", "1"]], ["POST", ["purchase-orders", "1", "status"]],
    ["POST", ["purchase-orders", "1", "submit"]], ["POST", ["purchase-orders"]], ["POST", ["requisitions", "1", "approve"]],
    ["GET", ["purchase", "pending-receipts", "x"]], ["POST", ["purchase-orders", "x", "cancel"]], ["POST", ["grn"]],
  ];
  for (const [method, segments] of foreign) {
    assert.equal(purchaseFlowExt.permission?.(method, segments), undefined, `${method} /${segments.join("/")}`);
    const res = method === "GET" ? await purchaseFlowExt.get?.(fakeReq, segments, manager) : await purchaseFlowExt.post?.(fakeReq, segments, {}, manager);
    assert.equal(res ?? null, null, `${method} /${segments.join("/")} passes`);
  }
  assert.deepEqual(purchaseFlowExt.permission?.("POST", ["purchase-orders", "7", "approve"]), { kind: "module", module: "purchase-orders", action: "read" });
  assert.deepEqual(purchaseFlowExt.permission?.("POST", ["purchase-orders", "7", "short-close"]), { kind: "module", module: "purchase-orders", action: "write" });

  const { REJECT_REASON_REQUIRED, MAX_RECEIPT_TOLERANCE_PCT } = await import("../src/server/api/purchaseFlow");
  assert.equal(REJECT_REASON_REQUIRED, true, "module C5 flipped it: every Reject button asks for a reason");
  assert.equal(MAX_RECEIPT_TOLERANCE_PCT, 25);
  const { LIVE_PO_STATUSES } = await import("../src/lib/dashboards/purchase");
  assert.ok((LIVE_PO_STATUSES as readonly string[]).includes("SHORT_CLOSED"));
});
