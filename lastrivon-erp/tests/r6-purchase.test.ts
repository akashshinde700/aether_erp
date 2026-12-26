import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/*
 * Round 6 · purchase orders: line discount % and the header discount spread before GST, freight and
 * P&F with their own GST rate, the CGST / SGST / IGST split (supplier state against the ship-to or
 * company state), RFQ award charges, line delivery dates in pending receipts, default terms, editing a
 * DRAFT / REJECTED PO, amendments (received-quantity floor, locked received lines, re-approval when the
 * total rises or the approver's limit no longer covers it, maker-checker on the amender) and the net
 * rate a GRN, the pending-receipts register and the vendor-bill match use.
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

it("purchase orders: create with charges, GST split, edit, amendments, re-approval, GRN net rate, pending receipts", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const pf = await import("../src/server/api/purchaseFlow");
    const { businessDay, todayISO } = await import("../src/lib/format");

    const mkUser = async (email: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId: null };
    };
    const admin = await mkUser("admin@r6po.test", "ADMIN");
    const manager = await mkUser("manager@r6po.test", "MANAGER");
    const staff = await mkUser("staff@r6po.test", "STAFF");
    const buyer = await mkUser("buyer@r6po.test", "STAFF");
    const buyerGrant = await prisma.userGrant.create({ data: { userId: buyer.id, grant: "APPROVE_PO", limitAmount: 3000, grantedById: admin.id } });

    await prisma.company.create({ data: { name: "R6 Forge Works", gstin: "27AAAAA0000A1Z5", stateCode: 27, purchaseOrderTerms: "  Payment 30 days from receipt.  " } });
    const local = await prisma.party.create({ data: { code: "S-R6L", name: "Local Steels", type: "SUPPLIER", stateCode: 27 } });
    const outside = await prisma.party.create({ data: { code: "S-R6O", name: "Karnataka Metals", type: "SUPPLIER", stateCode: 29 } });
    const rm1 = await prisma.item.create({ data: { code: "RM-R6-1", name: "SS bar 40", gstRate: 18, purchaseRate: 100 } });
    const rm2 = await prisma.item.create({ data: { code: "RM-R6-2", name: "MS plate 10", gstRate: 12, purchaseRate: 200 } });
    const rm3 = await prisma.item.create({ data: { code: "RM-R6-3", name: "Hex nut M12", gstRate: 18, purchaseRate: 5 } });

    const today = todayISO();
    const inDays = (n: number) => new Date(businessDay().getTime() + n * 86_400_000).toISOString().slice(0, 10);
    const createPo = (body: Record<string, unknown>, user: SessionUser = staff) => call(createDoc("purchase-orders", body, user));
    const act = (id: number, action: string, user: SessionUser, body: Record<string, unknown> = {}) =>
      call(runAction("purchase-orders", id, action, undefined, body, user));
    const edit = (id: number, body: Record<string, unknown>, user: SessionUser = staff) => call(pf.updatePurchaseOrder(id, body, user));
    const amend = (id: number, body: Record<string, unknown>, user: SessionUser = staff) => call(pf.amendPurchaseOrder(id, body, user));
    const load = (id: number) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });
    const lines = (l1: Record<string, unknown> = {}, l2: Record<string, unknown> = {}) => [
      { itemId: rm1.id, description: "SS bar", qty: 10, rate: 100, discountPct: 10, ...l1 },
      { itemId: rm2.id, description: "MS plate", qty: 5, rate: 200, ...l2 },
    ];
    const charges = { discount: 190, freight: 100, freightGstRate: 18, pnf: 50, pnfGstRate: 12 };
    const body = (partyId: number, extra: Record<string, unknown> = {}) =>
      ({ partyId, date: today, expectedDate: inDays(10), notes: "R6 order", lines: lines(), ...charges, ...extra });

    // ── 1. create: line discount, header discount, freight / P&F, CGST + SGST, default terms ──
    rejected(await createPo(body(local.id, { lines: lines({ discountPct: 120 }) })), 422, /discount/i);
    rejected(await createPo(body(local.id, { freightGstRate: 7 })), 422, /GST/);
    rejected(await createPo(body(local.id, { discount: 5000 })), 422, /discount/i);
    rejected(await createPo(body(local.id, { lines: lines({ deliveryDate: inDays(-5) }) })), 422, /delivery date/i);

    const a = ok(await createPo(body(local.id, { lines: lines({}, { deliveryDate: inDays(3) }) })));
    let po = await load(a.id);
    assert.equal(po.status, "DRAFT");
    assert.deepEqual(
      [po.subtotal, po.discount, po.freight, po.freightGstRate, po.pnf, po.pnfGstRate, po.cgst, po.sgst, po.igst, po.gstTotal, po.total].map(Number),
      [2000, 190, 100, 18, 50, 12, 138.9, 138.9, 0, 277.8, 2137.8],
    );
    assert.equal(po.terms, "Payment 30 days from receipt.", "the company's PO terms are the default");
    assert.deepEqual(po.lines.map((l) => [Number(l.discountPct), Number(l.gstRate), Number(l.amount)]), [[10, 18, 810], [0, 12, 900]]);
    assert.equal(po.lines[0].deliveryDate?.toISOString().slice(0, 10), inDays(10), "a line without its own date is due on the PO's expected date");
    assert.equal(po.lines[1].deliveryDate?.toISOString().slice(0, 10), inDays(3));

    // inter-state supplier → IGST; a local supplier shipping to another state → IGST too
    const b = ok(await createPo(body(outside.id, { terms: "Ex-works Bengaluru" })));
    po = await load(b.id);
    assert.deepEqual([po.cgst, po.sgst, po.igst, po.total].map(Number), [0, 0, 277.8, 2137.8]);
    assert.equal(po.terms, "Ex-works Bengaluru");
    const c = ok(await createPo(body(local.id, { shipToName: "Site store", shipToAddress: "Plot 4, Hosur", shipToStateCode: 29 })));
    po = await load(c.id);
    assert.deepEqual([Number(po.cgst), Number(po.igst)], [0, 277.8]);
    assert.deepEqual([po.shipToName, po.shipToAddress, po.shipToStateCode], ["Site store", "Plot 4, Hosur", 29]);

    // ── 2. edit a DRAFT; amend is refused ──
    rejected(await amend(a.id, { ...body(local.id), amendReason: "Price change" }), 409, /edit it instead/);
    po = await load(a.id);
    const edited = ok(await edit(a.id, {
      partyId: local.id, notes: "R6 order (edited)", terms: "Payment 45 days", discount: 0, freight: 0, pnf: 0,
      lines: [
        { id: po.lines[0].id, itemId: rm1.id, description: "SS bar", qty: 12, rate: 100, discountPct: 10 },
        { itemId: rm3.id, description: "Hex nut", qty: 100, rate: 5, gstRate: 18 },
      ],
    }));
    assert.equal(edited.status, "DRAFT");
    po = await load(a.id);
    assert.equal(po.lines.length, 2, "the plate line was removed and a nut line added");
    assert.deepEqual(po.lines.map((l) => [l.itemId, Number(l.qty), Number(l.amount)]), [[rm1.id, 12, 1080], [rm3.id, 100, 500]]);
    assert.deepEqual([Number(po.subtotal), Number(po.gstTotal), Number(po.total), po.notes, po.terms], [1700, 284.4, 1864.4, "R6 order (edited)", "Payment 45 days"]);
    assert.equal(po.amendmentNo, 0);
    const upd = await prisma.auditLog.findFirst({ where: { entity: "PurchaseOrder", entityId: a.id, action: "UPDATE" } });
    assert.ok(upd?.details && /"before"/.test(upd.details) && /"after"/.test(upd.details), "the edit is audited with before / after");
    rejected(await edit(a.id, { lines: [{ id: 999999, itemId: rm1.id, qty: 1, rate: 1 }] }), 422, /is not on/);

    // submit → reject → edit makes it a DRAFT again
    ok(await act(a.id, "submit", staff));
    rejected(await edit(a.id, { notes: "x", lines: [{ id: po.lines[0].id, itemId: rm1.id, qty: 12, rate: 100, discountPct: 10 }] }), 409, /cannot be edited/);
    ok(await act(a.id, "reject", manager, { reason: "Get a better nut rate" }));
    po = await load(a.id);
    ok(await edit(a.id, {
      lines: [
        { id: po.lines[0].id, itemId: rm1.id, qty: 12, rate: 100, discountPct: 10 },
        { id: po.lines[1].id, itemId: rm3.id, qty: 100, rate: 4.5 },
      ],
      freight: 120,
    }));
    po = await load(a.id);
    assert.equal(po.status, "DRAFT");
    assert.deepEqual([Number(po.lines[1].gstRate), Number(po.freight), Number(po.freightGstRate)], [18, 120, 18], "an unchanged item keeps its GST rate");

    // ── 3. approve; a GRN defaults to the net rate; amend is blocked while it is pending ──
    ok(await act(a.id, "submit", staff));
    rejected(await edit(a.id, { lines: [] }), 409);
    ok(await act(a.id, "approve", buyer));
    po = await load(a.id);
    assert.equal(po.status, "APPROVED");
    rejected(await edit(a.id, { notes: "late", lines: po.lines.map((l) => ({ id: l.id, itemId: l.itemId, qty: Number(l.qty), rate: Number(l.rate), discountPct: Number(l.discountPct) })) }), 409, /amend it instead/);
    const [barLine, nutLine] = po.lines;
    const grn = ok(await call(createDoc("grn", {
      date: today, partyId: local.id, poId: a.id,
      lines: [{ itemId: rm1.id, poLineId: barLine.id, qty: 4 }, { itemId: rm3.id, poLineId: nutLine.id, qty: 10 }],
    }, staff)));
    const grnLines = await prisma.grnLine.findMany({ where: { grnId: grn.id }, orderBy: { id: "asc" } });
    assert.deepEqual(grnLines.map((l) => Number(l.rate)), [90, 4.5], "the GRN rate is the PO's net rate (after the 10 % line discount)");
    const lineInput = (over: Record<number, Record<string, unknown>> = {}) => po.lines.map((l) => ({
      id: l.id, itemId: l.itemId, description: l.description, qty: Number(l.qty), rate: Number(l.rate), discountPct: Number(l.discountPct), ...(over[l.id] ?? {}),
    }));
    rejected(await amend(a.id, { amendReason: "Supplier revised", lines: lineInput({ [nutLine.id]: { qty: 90 } }) }), 409, /pending against/);

    // the receipt is accepted (recorded directly — GRN acceptance has its own tests)
    await prisma.gRN.update({ where: { id: grn.id }, data: { status: "ACCEPTED" } });
    await prisma.grnLine.updateMany({ where: { grnId: grn.id, poLineId: barLine.id }, data: { qtyAccepted: 4 } });
    await prisma.grnLine.deleteMany({ where: { grnId: grn.id, poLineId: nutLine.id } });
    await prisma.purchaseOrderLine.update({ where: { id: barLine.id }, data: { qtyReceived: 4 } });
    await prisma.purchaseOrder.update({ where: { id: a.id }, data: { status: "PARTIALLY_RECEIVED" } });

    // ── 4. amendment rules ──
    rejected(await amend(a.id, { lines: lineInput({ [nutLine.id]: { qty: 90 } }) }), 422, /reason for the amendment/);
    rejected(await amend(a.id, { amendReason: "Less bar", lines: lineInput({ [barLine.id]: { qty: 3 } }) }), 422, /cannot go below the 4 already received/);
    rejected(await amend(a.id, { amendReason: "Better rate", lines: lineInput({ [barLine.id]: { rate: 95 } }) }), 422, /rate and discount cannot change/);
    rejected(await amend(a.id, { amendReason: "More discount", lines: lineInput({ [barLine.id]: { discountPct: 12 } }) }), 422, /rate and discount cannot change/);
    rejected(await amend(a.id, { amendReason: "Other grade", lines: lineInput({ [barLine.id]: { itemId: rm2.id } }) }), 422, /item cannot change/);
    rejected(await amend(a.id, { amendReason: "Drop the bar", lines: lineInput().filter((l) => l.id !== barLine.id) }), 422, /cannot be removed/);
    rejected(await amend(a.id, { amendReason: "Other vendor", partyId: outside.id, lines: lineInput() }), 422, /supplier .* cannot change/);
    rejected(await amend(a.id, { amendReason: "Back-date it", date: inDays(-3), lines: lineInput() }), 422, /date .* cannot change/);
    rejected(await amend(a.id, { amendReason: "No change at all", lines: lineInput() }), 422, /Nothing was changed/);

    // total falls, the approver's limit still covers it → stays open for receipt, amendment 1
    const before = Number((await load(a.id)).total);
    const am1 = ok(await amend(a.id, { amendReason: "Fewer nuts needed", lines: lineInput({ [nutLine.id]: { qty: 80, rate: 4.5 } }) }));
    assert.deepEqual([am1.status, am1.amendmentNo, am1.reapproval], ["PARTIALLY_RECEIVED", 1, false]);
    po = await load(a.id);
    assert.ok(Number(po.total) < before);
    assert.deepEqual([po.status, po.amendmentNo, po.amendReason, po.approvedById], ["PARTIALLY_RECEIVED", 1, "Fewer nuts needed", buyer.id]);
    assert.ok(po.amendedAt);
    const amendRow = await prisma.auditLog.findFirst({ where: { entity: "PurchaseOrder", entityId: a.id, action: "AMEND" }, orderBy: { id: "desc" } });
    assert.ok(amendRow?.details?.includes("Fewer nuts needed") && amendRow.details.includes("\"before\"") && amendRow.details.includes("\"after\""));
    // the received line may go down to exactly what was received
    ok(await amend(a.id, { amendReason: "Bar balance not needed", lines: lineInput({ [barLine.id]: { qty: 4 }, [nutLine.id]: { qty: 80, rate: 4.5 } }) }));
    po = await load(a.id);
    assert.deepEqual([po.status, po.amendmentNo, Number(po.lines[0].qty)], ["PARTIALLY_RECEIVED", 2, 4]);

    // total rises → back to approval; the amender cannot approve it (maker-checker)
    await prisma.company.updateMany({ data: { poMakerChecker: true } });
    const am3 = ok(await amend(a.id, { amendReason: "More nuts after all", lines: lineInput({ [barLine.id]: { qty: 4 }, [nutLine.id]: { qty: 150, rate: 4.5 } }) }, buyer));
    assert.deepEqual([am3.status, am3.amendmentNo, am3.reapproval], ["PENDING_APPROVAL", 3, true]);
    po = await load(a.id);
    assert.deepEqual([po.status, po.approvedById, po.approvedAt], ["PENDING_APPROVAL", null, null]);
    assert.equal(await pf.lastAmenderId(a.id, prisma), buyer.id);
    rejected(await act(a.id, "approve", buyer), 403, /You amended .* another approver/);
    rejected(await amend(a.id, { amendReason: "Again", lines: lineInput() }), 409, /cannot be amended/);
    ok(await act(a.id, "approve", manager));
    po = await load(a.id);
    assert.equal(po.status, "PARTIALLY_RECEIVED", "re-approval returns a PO with receipts to partially received");
    await prisma.company.updateMany({ data: { poMakerChecker: false } });

    // the approver's limit no longer covers the order → back to approval even though the total falls
    const d = ok(await createPo({ partyId: local.id, date: today, expectedDate: inDays(5), lines: [{ itemId: rm1.id, qty: 20, rate: 100 }] }));
    ok(await act(d.id, "submit", staff));
    ok(await act(d.id, "approve", buyer));
    await prisma.userGrant.update({ where: { id: buyerGrant.id }, data: { limitAmount: 1000 } });
    const dLine = (await load(d.id)).lines[0];
    const am4 = ok(await amend(d.id, { amendReason: "Two bars fewer", lines: [{ id: dLine.id, itemId: rm1.id, qty: 18, rate: 100 }] }));
    assert.deepEqual([am4.status, am4.reapproval], ["PENDING_APPROVAL", true]);
    ok(await act(d.id, "approve", manager));
    assert.equal((await load(d.id)).status, "APPROVED");

    // a cheaper substitute item is still a commercial change → back to approval though the total falls
    const am5 = ok(await amend(d.id, { amendReason: "Substitute grade", lines: [{ id: dLine.id, itemId: rm2.id, qty: 18, rate: 90 }] }));
    assert.deepEqual([am5.status, am5.reapproval], ["PENDING_APPROVAL", true]);
    ok(await act(d.id, "approve", manager));

    // a header discount spread again must not move the net rate goods were received at
    const f = ok(await createPo({
      partyId: local.id, date: today, expectedDate: inDays(5), discount: 200,
      lines: [{ itemId: rm1.id, qty: 10, rate: 100 }, { itemId: rm2.id, qty: 10, rate: 100 }],
    }));
    ok(await act(f.id, "submit", staff));
    ok(await act(f.id, "approve", manager));
    const fLines = (await load(f.id)).lines;
    await prisma.purchaseOrderLine.update({ where: { id: fLines[0].id }, data: { qtyReceived: 4 } });
    await prisma.purchaseOrder.update({ where: { id: f.id }, data: { status: "PARTIALLY_RECEIVED" } });
    const fInput = (q2: number) => [
      { id: fLines[0].id, itemId: rm1.id, qty: 10, rate: 100 },
      { id: fLines[1].id, itemId: rm2.id, qty: q2, rate: 100 },
    ];
    rejected(await amend(f.id, { amendReason: "More of the second", discount: 200, lines: fInput(12) }), 422, /net rate of 90/);
    ok(await amend(f.id, { amendReason: "Less of the second", discount: 160, lines: fInput(6) }));

    // ── 5. pending receipts: line delivery date drives overdue; the rate is the net rate ──
    const e = ok(await createPo({
      partyId: local.id, date: inDays(-10), expectedDate: inDays(10), discount: 0,
      lines: [
        { itemId: rm1.id, qty: 10, rate: 100, discountPct: 10, deliveryDate: inDays(-2) },
        { itemId: rm2.id, qty: 5, rate: 200 },
      ],
    }));
    ok(await act(e.id, "submit", staff));
    ok(await act(e.id, "approve", manager));
    const all = await pf.pendingReceipts(prisma, { poId: e.id });
    assert.equal(all.rows.length, 2);
    const late = all.rows.find((r) => r.itemId === rm1.id)!;
    const onTime = all.rows.find((r) => r.itemId === rm2.id)!;
    assert.deepEqual([late.overdue, late.daysLate, late.rate, late.pendingValue], [true, 2, 90, 900]);
    assert.equal(late.poExpectedDate?.toISOString().slice(0, 10), inDays(10));
    assert.equal(onTime.overdue, false);
    assert.equal(all.rows[0].itemId, rm1.id, "earliest due first");
    const overdue = await pf.pendingReceipts(prisma, { poId: e.id, overdueOnly: true });
    assert.deepEqual(overdue.rows.map((r) => r.itemId), [rm1.id]);
  } finally {
    await db.cleanup();
  }
});

it("purchase-order maths: discounts, charges, GST split, net rate, award charges", async () => {
  const lib = await import("../src/lib/purchaseOrder");
  const { computeTaxTotals } = await import("../src/lib/tax");
  const { awardCharges } = await import("../src/server/api/rfqs");
  const vb = await import("../src/lib/vendorBill");

  // goods only, no discount: the same figures as the sales tax maths
  const plain = lib.computePoTotals({ lines: [{ qty: 3, rate: 100, gstRate: 18 }, { qty: 8, rate: 12.5, gstRate: 5 }], discount: 40, intraState: true });
  const tax = computeTaxTotals([{ amount: 300, gstRate: 18 }, { amount: 100, gstRate: 5 }], true, 40);
  assert.deepEqual([plain.subtotal, plain.discount, plain.cgst, plain.sgst, plain.igst, plain.total], [tax.subtotal, tax.discount, tax.cgst, tax.sgst, tax.igst, tax.total]);

  // line discount, header discount spread on the line nets, freight 18 % and P&F 12 %
  const input = {
    lines: [{ qty: 10, rate: 100, discountPct: 10, gstRate: 18 }, { qty: 5, rate: 200, gstRate: 12 }],
    discount: 190, freight: 100, freightGstRate: 18, pnf: 50, pnfGstRate: 12,
  };
  const intra = lib.computePoTotals({ ...input, intraState: true });
  assert.deepEqual(
    [intra.subtotal, intra.lineDiscount, intra.discount, intra.taxable, intra.freight, intra.pnf, intra.cgst, intra.sgst, intra.igst, intra.gstTotal, intra.total],
    [2000, 100, 190, 1710, 100, 50, 138.9, 138.9, 0, 277.8, 2137.8],
  );
  assert.deepEqual(intra.lines.map((l) => [l.gross, l.lineDiscount, l.net, l.headerShare, l.taxable, l.netRate]), [
    [1000, 100, 900, 90, 810, 81],
    [1000, 0, 1000, 100, 900, 180],
  ]);
  const inter = lib.computePoTotals({ ...input, intraState: false });
  assert.deepEqual([inter.cgst, inter.sgst, inter.igst, inter.gstTotal, inter.total], [0, 0, 277.8, 277.8, 2137.8]);
  // an odd GST amount splits so CGST + SGST is exactly the GST total (the PO keeps its round-1 total)
  const odd = lib.computePoTotals({ lines: [{ qty: 3, rate: 33.33, gstRate: 18 }, { qty: 7, rate: 12.5, gstRate: 5 }], intraState: true });
  assert.deepEqual([odd.gstTotal, odd.cgst, odd.sgst, odd.total], [22.37, 11.19, 11.18, 209.86]);
  // the header discount is capped at the order value after line discounts
  assert.equal(lib.computePoTotals({ lines: [{ qty: 1, rate: 100, discountPct: 50, gstRate: 18 }], discount: 500, intraState: true }).taxable, 0);
  assert.equal(lib.lineNetAmount(3, 10, 10), 27);

  // tax mode: the supplier's state against the ship-to state, else the company's
  assert.equal(lib.poIntraState(27, null, 27), true);
  assert.equal(lib.poIntraState(29, null, 27), false);
  assert.equal(lib.poIntraState(27, 29, 27), false, "shipping to another state makes it inter-state");
  assert.equal(lib.poIntraState(29, 29, 27), true);
  assert.equal(lib.poIntraState(null, null, 27), true, "no supplier state is treated as local");

  // net rate of a stored PO line; legacy rows (amount 0 or the plain value) keep their rate
  assert.equal(lib.poLineNetRate({ qty: 10, rate: 100, discountPct: 0, amount: 0 }), 100);
  assert.equal(lib.poLineNetRate({ qty: 10, rate: 100, discountPct: 0, amount: 1000 }), 100);
  assert.equal(lib.poLineNetRate({ qty: 10, rate: 100, discountPct: 10, amount: 900 }), 90);
  assert.equal(lib.poLineNetRate({ qty: 10, rate: 100, discountPct: 10, amount: 810 }), 81, "the header discount share lowers the rate");
  assert.equal(vb.poLineNetRate, lib.poLineNetRate, "the vendor-bill match uses the same net rate");
  assert.equal(lib.poReceiptStatus([{ qty: 10, qtyReceived: 0 }]), "APPROVED");
  assert.equal(lib.poReceiptStatus([{ qty: 10, qtyReceived: 4 }, { qty: 2, qtyReceived: 2 }]), "PARTIALLY_RECEIVED");
  assert.equal(lib.poReceiptStatus([{ qty: 10, qtyReceived: 10 }]), "RECEIVED");
  assert.equal(lib.isStandardPoGstRate(18), true);
  assert.equal(lib.isStandardPoGstRate(7), false);

  // RFQ award: the winning quote's freight and other charges go on the PO at the line GST rate
  assert.deepEqual(awardCharges(117.5, 0, [12]), { freight: 117.5, freightGstRate: 12 });
  assert.deepEqual(awardCharges(0, 40, [5, 18]), { pnf: 40, pnfGstRate: 18 });
  assert.deepEqual(awardCharges(10, 5, [3]), { freight: 10, freightGstRate: 18, pnf: 5, pnfGstRate: 18 }, "a non-standard line rate falls back to 18 %");
  assert.deepEqual(awardCharges(0, 0, [18]), {});
});
