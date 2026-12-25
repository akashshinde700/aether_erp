import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

/*
 * Review fixes for the e-way bill module: one bill per movement (invoice vs dispatch lots),
 * consignment values of invoice-linked dispatches, panels and attention lists that see bills made
 * on the linked document, stale drafts after the source changed, portal JSON of cancelled bills,
 * Part-B history order, duplicate check per supplier, input validation and source audit rows.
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
  if (pattern) assert.match(result.body.error, pattern);
}

const staff: SessionUser = { id: 1, email: "ewbr-staff@test", name: "EWB Review Staff", role: "STAFF" };
const HOUR = 3_600_000;

it("e-way bill review: one bill per movement, invoice-based values, panels, stale drafts, cancelled JSON, history order", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const ewb = await import("../src/server/api/ewayBills");
    const lib = await import("../src/lib/ewayBill");
    const { todayISO } = await import("../src/lib/format");
    const day = (offset: number) => new Date(`${lib.addDays(todayISO(), offset)}T00:00:00.000Z`);
    const now = () => new Date();

    await prisma.user.create({ data: { id: staff.id, email: staff.email, name: staff.name, role: "STAFF", passwordHash: "x" } });
    await prisma.company.create({ data: { name: "Review Forge Pvt Ltd", gstin: "27AAPFU0939F1ZV", stateCode: 27, addressLine: "Plot 42, MIDC Bhosari", city: "Pune", pincode: "411026" } });
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const flange = await prisma.item.create({ data: { code: "FL-50", name: "Flange DN50 SS304", type: "FINISHED", hsnCode: "7307", gstRate: 18, saleRate: 1450, uomId: pcs.id } });
    const bolt = await prisma.item.create({ data: { code: "BT-12", name: "Bolt M12", type: "FINISHED", hsnCode: "7318", gstRate: 18, saleRate: 50, uomId: pcs.id } });
    const mh = await prisma.party.create({ data: { code: "C-1", name: "Deccan Thermal", type: "CUSTOMER", gstin: "27AAACR5055K1Z7", stateCode: 27, addressLine: "MIDC Area", city: "Chakan", pincode: "410501" } });
    const jobber = await prisma.party.create({ data: { code: "S-1", name: "Sorath Machining", type: "SUPPLIER", gstin: "24AAACS4456F1ZK", stateCode: 24, addressLine: "Aji GIDC", city: "Rajkot", pincode: "360002" } });

    const invoice = (number: string, qty: number, discount = 0) => {
      const subtotal = qty * 1450;
      const taxable = subtotal - discount;
      const half = Math.round(taxable * 9) / 100;
      return prisma.salesInvoice.create({
        data: {
          number, partyId: mh.id, date: day(-3), status: "ISSUED", subtotal, discount, cgst: half, sgst: half, total: taxable + 2 * half,
          lines: { create: [{ itemId: flange.id, description: "Flange", qty, rate: 1450, gstRate: 18, amount: subtotal }] },
        },
      });
    };
    const dispatch = (number: string, invoiceId: number | null, qty: number, status: string, vehicleNo: string | null = "MH12AB1234") =>
      prisma.dispatchChallan.create({ data: { number, date: day(-3), partyId: mh.id, invoiceId, vehicleNo, status: status as never, lines: { create: [{ itemId: flange.id, qty }] } } });

    // A: 40 flanges moving on one full dispatch
    const invA = await invoice("INV-R-A", 40);
    const dA = await dispatch("DC-R-A", invA.id, 40, "DISPATCHED");
    // B: 100 flanges with a ₹5,000 discount moving in lots
    const invB = await invoice("INV-R-B", 100, 5000);
    const dB1 = await dispatch("DC-R-B1", invB.id, 35, "DISPATCHED");
    const dB2 = await dispatch("DC-R-B2", invB.id, 30, "DISPATCHED");
    await dispatch("DC-R-B3", invB.id, 35, "DRAFT");

    // ── attention: the movement is listed once, valued from the invoice ──
    const att0 = await ewb.ewbAttention(now(), prisma, lib.DEFAULT_THRESHOLDS);
    const keys0 = att0.missing.map((m) => m.key);
    assert.ok(keys0.includes(`DISPATCH:${dA.id}`), "the full dispatch needs a bill");
    assert.ok(!keys0.includes(`INVOICE:${invA.id}`), "its invoice is the same movement: not listed twice");
    assert.equal(att0.missing.find((m) => m.key === `DISPATCH:${dA.id}`)?.value, 68440, "full dispatch = invoice total");
    assert.ok(!keys0.includes(`INVOICE:${invB.id}`), "goods of invoice B moved on its dispatches");
    const lot1 = att0.missing.find((m) => m.key === `DISPATCH:${dB1.id}`);
    assert.equal(lot1?.value, 57820, "35 of 100 after the invoice discount: 49,000 + 18% GST (not 59,885 from the item rate)");
    assert.ok(!keys0.includes(`DISPATCH:${dB2.id}`), "30 of 100 after the discount is ₹49,560: below the limit");
    assert.equal(att0.counts.missing, att0.missing.length);

    // ── invoice-level bill covers its dispatch: panel and source number ──
    const billA = ok(await call(ewb.createEwayBill({ refType: "INVOICE", refId: invA.id, distanceKm: 32 }, staff)));
    ok(await call(ewb.generateEwayBill(billA.id, { ewbNo: "331000000001", ewbDate: new Date(now().getTime() - 2 * HOUR).toISOString() }, staff)));
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dA.id } })).ewayBillNo, "331000000001");
    assert.equal(await prisma.auditLog.count({ where: { entity: "DispatchChallan", entityId: dA.id, action: "EWAY_BILL_NO" } }), 1, "the copied number is audited on the dispatch");
    const panelA = await ewb.ewbPanelData("DISPATCH", dA.id);
    assert.equal(panelA.manualNo, null, "the number on the dispatch came from the invoice's bill, not typed by hand");
    assert.equal(panelA.active, true);
    assert.equal(panelA.createHref, null, "no second bill offered");
    assert.ok(panelA.bills.some((b) => b.id === billA.id));
    assert.ok(panelA.requirement && !/estimated/.test(panelA.requirement.message), "value from the invoice, not an estimate");
    rejected(await call(ewb.createEwayBill({ refType: "DISPATCH", refId: dA.id, distanceKm: 32 }, staff)), 409);

    // ── one bill per movement: invoice-level bill vs bills of its lots ──
    const lotBill = ok(await call(ewb.createEwayBill({ refType: "DISPATCH", refId: dB1.id, distanceKm: 32 }, staff)));
    const lotRow = await prisma.ewayBill.findUniqueOrThrow({ where: { id: lotBill.id } });
    assert.equal(lotRow.docType, "CHL");
    assert.equal(Number(lotRow.totalValue), 57820);
    rejected(await call(ewb.createEwayBill({ refType: "INVOICE", refId: invB.id, distanceKm: 32 }, staff)), 409, /DC-R-B1/);
    const preB = await ewb.buildPrefill("INVOICE", invB.id, staff);
    assert.equal(preB.active?.id, lotBill.id, "the new-bill page shows the overlapping lot bill");
    const panelB = await ewb.ewbPanelData("INVOICE", invB.id);
    assert.equal(panelB.createHref, null, "an invoice whose goods move in lots is not billed as a whole");
    assert.ok(panelB.bills.some((b) => b.id === lotBill.id), "the lot bill shows on the invoice");
    assert.ok(panelB.lots.some((r) => r.number === "DC-R-B2" && r.prepareHref === `/eway-bills/new?refType=DISPATCH&refId=${dB2.id}`), "the unbilled lot is offered instead");
    assert.equal(panelB.lots.find((r) => r.number === "DC-R-B1")?.bill?.id, lotBill.id);
    assert.ok(preB.notices.some((n) => /move in lots/.test(n) && n.includes("DC-R-B1")), "the invoice prefill explains the lots");
    // and the other way round
    const invD = await invoice("INV-R-D", 50);
    const dD1 = await dispatch("DC-R-D1", invD.id, 20, "DRAFT");
    const billD = ok(await call(ewb.createEwayBill({ refType: "INVOICE", refId: invD.id, distanceKm: 32 }, staff)));
    rejected(await call(ewb.createEwayBill({ refType: "DISPATCH", refId: dD1.id, distanceKm: 32 }, staff)), 409, /INV-R-D/);
    assert.equal((await ewb.ewbPanelData("DISPATCH", dD1.id)).bills[0]?.id, billD.id, "the dispatch panel shows its invoice's bill");
    const choices = await ewb.ewbSourceChoices(staff);
    assert.ok(!choices.some((c) => c.refType === "INVOICE" && c.refId === invB.id), "the picker hides an invoice whose lots have bills");
    assert.ok(!choices.some((c) => c.refType === "DISPATCH" && c.refId === dD1.id), "the picker hides a dispatch covered by its invoice's bill");
    assert.ok(choices.some((c) => c.refType === "DISPATCH" && c.refId === dB2.id), "an unbilled lot stays in the picker");

    // ── Part-B history stays in time order ──
    ok(await call(ewb.updateEwbVehicle(billA.id, { vehicleNo: "MH14XY9876", reason: "BREAKDOWN", remarks: "Clutch", fromPlace: "Chakan", fromStateCode: 27, date: new Date(now().getTime() - HOUR).toISOString() }, staff)));
    rejected(await call(ewb.updateEwbVehicle(billA.id, { vehicleNo: "MH14XY9000", reason: "BREAKDOWN", remarks: "x", fromPlace: "Chakan", fromStateCode: 27, date: new Date(now().getTime() - 90 * 60_000).toISOString() }, staff)), 422, /last Part-B entry/);

    // ── expiring within 24 h: only goods still on the road ──
    const loose = async (number: string, status: string) => prisma.dispatchChallan.create({
      data: { number, date: day(-3), partyId: mh.id, vehicleNo: "MH12CD4321", status: status as never, lines: { create: [{ itemId: flange.id, qty: 50 }] } },
    });
    const dDelivered = await loose("DC-R-E1", "DELIVERED");
    const dMoving = await loose("DC-R-E2", "DISPATCHED");
    const genAt = new Date(now().getTime() - 24 * HOUR); // valid until the end of today, i.e. within 24 hours
    const bDelivered = ok(await call(ewb.createEwayBill({ refType: "DISPATCH", refId: dDelivered.id, distanceKm: 120 }, staff)));
    ok(await call(ewb.generateEwayBill(bDelivered.id, { ewbNo: "331000000011", ewbDate: genAt.toISOString() }, staff)));
    const bMoving = ok(await call(ewb.createEwayBill({ refType: "DISPATCH", refId: dMoving.id, distanceKm: 120 }, staff)));
    ok(await call(ewb.generateEwayBill(bMoving.id, { ewbNo: "331000000012", ewbDate: genAt.toISOString() }, staff)));
    const att1 = await ewb.ewbAttention(now(), prisma, lib.DEFAULT_THRESHOLDS);
    assert.ok(att1.expiring.some((r) => r.id === bMoving.id), "goods on the road");
    assert.ok(!att1.expiring.some((r) => r.id === bDelivered.id), "delivered goods need no extension");
    assert.ok(!att1.missing.some((m) => m.key === `INVOICE:${invD.id}`), "an invoice that moves in lots is not listed as a whole");
    const invF = await invoice("INV-R-F", 60);
    const attF = await ewb.ewbAttention(now(), prisma, lib.DEFAULT_THRESHOLDS);
    assert.ok(attF.missing.some((m) => m.key === `INVOICE:${invF.id}` && m.value === 102660), "an invoice without dispatch records is listed");

    // ── a generated bill whose source is cancelled is flagged ──
    await prisma.dispatchChallan.update({ where: { id: dMoving.id }, data: { status: "CANCELLED" } });
    const movingRow = await ewb.loadEwayBill(bMoving.id);
    const movingCheck = await ewb.checkEwayBill(movingRow!, prisma);
    assert.ok(movingCheck.warnings.some((w) => /cancelled/.test(w.message) && /portal/.test(w.message)), JSON.stringify(movingCheck.warnings));

    // ── portal JSON of a cancelled bill is refused (re-uploading would make an untracked bill) ──
    ok(await call(ewb.cancelEwayBill(billA.id, { reason: "DATA_ENTRY_MISTAKE" }, staff)));
    rejected(await call(ewb.ewayBillJson(billA.id, false, staff)), 409, /cancelled/);
    assert.equal(ok(await call(ewb.ewayBillJson(billA.id, true, staff))).number, billA.number, "the check view still works");
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dA.id } })).ewayBillNo, null, "cancellation clears the copied number");
    assert.equal(await prisma.auditLog.count({ where: { entity: "DispatchChallan", entityId: dA.id, action: "EWAY_BILL_NO" } }), 2);

    // ── a draft goes stale when its delivery challan changes; saving refreshes it ──
    const dlc = await prisma.deliveryChallan.create({
      data: {
        number: "DLC-R-1", date: day(-1), partyId: jobber.id, purpose: "JOB_WORK", status: "DRAFT", totalValue: 34000, totalQty: 120,
        transportMode: "ROAD", vehicleNo: "GJ03AB1234",
        lines: { create: [
          { itemId: flange.id, description: "Flange blanks", hsnCode: "7307", uom: "PCS", qty: 20, rate: 1450, value: 29000, gstRate: 18 },
          { itemId: bolt.id, description: "Bolts", hsnCode: "7318", uom: "PCS", qty: 100, rate: 50, value: 5000, gstRate: 18 },
        ] },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    const draft = ok(await call(ewb.createEwayBill({
      refType: "DLC", refId: dlc.id, distanceKm: 150,
      items: [{ itemId: flange.id, productName: "Flange DN50 SS304" }, { itemId: bolt.id, productName: "Bolt M12 hex, zinc plated" }],
    }, staff)));
    assert.equal((await ewb.checkEwayBill((await ewb.loadEwayBill(draft.id))!, prisma)).errors.length, 0, "fresh draft is ready");
    // a draft challan can still change, so generation is recorded only once it is issued
    rejected(await call(ewb.generateEwayBill(draft.id, { ewbNo: "331000000021" }, staff)), 422, /Issue delivery challan DLC-R-1/);
    // the challan (still a draft) is edited, then issued: the flange line goes, more bolts
    await prisma.deliveryChallanLine.delete({ where: { id: dlc.lines[0].id } });
    await prisma.deliveryChallanLine.update({ where: { id: dlc.lines[1].id }, data: { qty: 120, value: 6000 } });
    await prisma.deliveryChallan.update({ where: { id: dlc.id }, data: { totalValue: 6000, totalQty: 120, status: "ISSUED" } });
    const stale = await ewb.checkEwayBill((await ewb.loadEwayBill(draft.id))!, prisma);
    assert.ok(stale.errors.some((e) => e.field === "source" && /changed after this draft was saved/.test(e.message)), JSON.stringify(stale.errors));
    rejected(await call(ewb.generateEwayBill(draft.id, { ewbNo: "331000000021" }, staff)), 409, /changed after this draft was saved/);
    rejected(await call(ewb.ewayBillJson(draft.id, false, staff)), 422, /changed after this draft was saved/);
    ok(await call(ewb.updateEwayBill(draft.id, {}, staff)));
    const refreshed = (await ewb.loadEwayBill(draft.id))!;
    assert.equal(refreshed.items.length, 1);
    assert.equal(refreshed.items[0].itemId, bolt.id);
    assert.equal(Number(refreshed.items[0].qty), 120);
    assert.equal(refreshed.items[0].productName, "Bolt M12 hex, zinc plated", "a saved name stays with its item, not with the row position");
    assert.equal(Number(refreshed.totalValue), 6000);
    assert.equal((await ewb.checkEwayBill(refreshed, prisma)).errors.filter((e) => e.field === "source").length, 0);
    ok(await call(ewb.generateEwayBill(draft.id, { ewbNo: "331000000021" }, staff)));
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dlc.id } })).ewayBillNo, "331000000021");
    assert.equal(await prisma.auditLog.count({ where: { entity: "DeliveryChallan", entityId: dlc.id, action: "EWAY_BILL_NO" } }), 1, "the copied number is audited on the challan");

    // ── duplicate check per supplier for inward documents ──
    const inward = (fromGstin: string, fromName: string) => ewb.createEwayBill({
      refType: "OTHER", docType: "INV", docNo: "SI-100", docDate: lib.addDays(todayISO(), -1), supplyType: "INWARD", subSupplyType: "SUPPLY",
      fromGstin, fromName, fromAddress1: "GIDC", fromPlace: "Rajkot", fromPincode: "360002", fromStateCode: 24,
      toGstin: "27AAPFU0939F1ZV", toName: "Review Forge Pvt Ltd", toAddress1: "Plot 42", toPlace: "Pune", toPincode: "411026", toStateCode: 27,
      distanceKm: 700, transMode: "ROAD", vehicleNo: "GJ03AB1234",
      items: [{ productName: "Steel bar", hsnCode: "7214", qty: 1000, uom: "KGS", taxableValue: 60000, igstRate: 18 }],
    }, staff);
    ok(await call(inward("24AAACS4456F1ZK", "Sorath Machining")));
    ok(await call(inward("24AAHFG1234R1Z8", "Gujarat Forge Works")));
    rejected(await call(inward("24AAACS4456F1ZK", "Sorath Machining")), 409, /SI-100/);

    // ── input validation ──
    rejected(await call(ewb.exportEwayBills(`${draft.id},abc`, staff)), 400, /abc/);
    rejected(await call(ewb.listEwayBills(new Request("http://localhost/api/eway-bills?display=BOGUS"))), 400);
    rejected(await call(ewb.extendEwayBill(lotBill.id, {
      remainingKm: 10, reason: "OTHERS", remarks: "x", fromPlace: "Pune", fromPincode: "411026", fromStateCode: 27, transDocDate: "2026-02-30",
    }, staff)), 422);
  } finally {
    await db.cleanup();
  }
});
