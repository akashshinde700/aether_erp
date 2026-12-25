import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json; headers?: Headers };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json(), headers: response.headers };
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

const admin: SessionUser = { id: 1, email: "ewb-admin@test", name: "EWB Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "ewb-staff@test", name: "EWB Staff", role: "STAFF" };
const engineer: SessionUser = { id: 3, email: "ewb-pe@test", name: "EWB Engineer", role: "PROJECT_ENGINEER" };
const operator: SessionUser = { id: 4, email: "ewb-op@test", name: "EWB Operator", role: "OPERATOR" };
const vendor: SessionUser = { id: 5, email: "ewb-vendor@test", name: "EWB Vendor", role: "VENDOR" };
const head: SessionUser = { id: 6, email: "ewb-dh@test", name: "EWB Head", role: "DEPARTMENT_HEAD" };
const HOUR = 3_600_000;

it("e-way bills: prefill from invoices, dispatches and challans, lifecycle, portal JSON, attention lists, permissions", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const ewb = await import("../src/server/api/ewayBills");
    const { ewayBillsExt } = await import("../src/server/api/ext/ewayBills");
    const { can } = await import("../src/lib/permissions");
    const { todayISO } = await import("../src/lib/format");
    const lib = await import("../src/lib/ewayBill");

    const day = (offset: number) => new Date(`${lib.addDays(todayISO(), offset)}T00:00:00.000Z`);
    const now = () => new Date();

    for (const u of [admin, staff, engineer, operator, vendor, head]) {
      await prisma.user.create({ data: { id: u.id, email: u.email, name: u.name, role: u.role as never, passwordHash: "x" } });
    }
    await prisma.company.create({ data: { name: "Test Forge Pvt Ltd", gstin: "27AAPFU0939F1ZV", stateCode: 27, addressLine: "Plot 42, MIDC Bhosari", city: "Pune", pincode: "411026" } });
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
    const flange = await prisma.item.create({ data: { code: "FL-50", name: "Flange DN50 SS304", type: "FINISHED", hsnCode: "7307", gstRate: 18, saleRate: 1450, uomId: pcs.id } });
    const shaft = await prisma.item.create({ data: { code: "SH-40", name: "Shaft EN8 40", type: "FINISHED", hsnCode: "8483", gstRate: 18, saleRate: 900, uomId: kg.id } });
    const mh = await prisma.party.create({ data: { code: "C-1", name: "Deccan Thermal", type: "CUSTOMER", gstin: "27AAACR5055K1Z7", stateCode: 27, addressLine: "MIDC Area", city: "Chakan", pincode: "410501", transporterName: "Om Roadways" } });
    const gj = await prisma.party.create({ data: { code: "C-2", name: "Gujarat Forge Works", type: "CUSTOMER", gstin: "24AAHFG1234R1Z8", stateCode: 24, addressLine: "GIDC", city: "Ahmedabad", pincode: "380001" } });
    const walkIn = await prisma.party.create({ data: { code: "C-3", name: "Walk-in Buyer", type: "CUSTOMER", gstRegType: "UNREGISTERED", stateCode: 27, city: "Pune", pincode: "411001" } });
    const jobber = await prisma.party.create({ data: { code: "S-1", name: "Sorath Machining", type: "SUPPLIER", gstin: "24AAACS4456F1ZK", stateCode: 24, addressLine: "Aji GIDC", city: "Rajkot", pincode: "360002" } });

    const invoice = (number: string, partyId: number, date: Date, status: string, lines: { itemId: number; qty: number; rate: number }[], igst = false) => {
      const subtotal = lines.reduce((s, l) => s + l.qty * l.rate, 0);
      const tax = Math.round(subtotal * 18) / 100;
      return prisma.salesInvoice.create({
        data: {
          number, partyId, date, status: status as never, subtotal,
          cgst: igst ? 0 : tax / 2, sgst: igst ? 0 : tax / 2, igst: igst ? tax : 0, total: subtotal + tax,
          lines: { create: lines.map((l) => ({ itemId: l.itemId, description: "line", qty: l.qty, rate: l.rate, gstRate: 18, amount: l.qty * l.rate })) },
        },
      });
    };
    const inv1 = await invoice("INV-T-1", mh.id, day(-2), "ISSUED", [{ itemId: flange.id, qty: 40, rate: 1450 }]);
    const invDraft = await invoice("INV-T-2", mh.id, day(-1), "DRAFT", [{ itemId: flange.id, qty: 1, rate: 1450 }]);
    const invSmall = await invoice("INV-T-3", gj.id, day(-3), "ISSUED", [{ itemId: shaft.id, qty: 30, rate: 900 }], true);
    const invBig = await invoice("INV-T-4", mh.id, day(-4), "ISSUED", [{ itemId: flange.id, qty: 100, rate: 1450 }]);
    const dFull = await prisma.dispatchChallan.create({ data: { number: "DC-T-1", date: day(-2), partyId: mh.id, invoiceId: inv1.id, vehicleNo: "MH 12 AB 1234", status: "DISPATCHED", lines: { create: [{ itemId: flange.id, qty: 40 }] } } });
    const dPart = await prisma.dispatchChallan.create({ data: { number: "DC-T-2", date: day(-3), partyId: mh.id, invoiceId: invBig.id, status: "DISPATCHED", lines: { create: [{ itemId: flange.id, qty: 30 }] } } });
    const dLoose = await prisma.dispatchChallan.create({ data: { number: "DC-T-3", date: day(-6), partyId: mh.id, status: "DISPATCHED", lines: { create: [{ itemId: shaft.id, qty: 50 }] } } });
    const dlcJob = await prisma.deliveryChallan.create({
      data: {
        number: "DLC-T-1", date: day(-5), partyId: jobber.id, purpose: "JOB_WORK", status: "ISSUED", totalValue: 20000, totalQty: 20,
        transportMode: "ROAD", vehicleNo: "GJ03AB1234", transporterName: "Saurashtra Carriers", lrNo: "LR-7781",
        lines: { create: [{ itemId: flange.id, description: "Flange blanks for machining", hsnCode: "7307", uom: "PCS", qty: 20, rate: 1000, value: 20000, gstRate: 18 }] },
      },
    });
    const dlcSupply = await prisma.deliveryChallan.create({
      data: {
        number: "DLC-T-2", date: day(-1), partyId: mh.id, purpose: "SUPPLY", challanType: "NON_RETURNABLE", status: "ISSUED", totalValue: 45000, totalQty: 50,
        shipToName: "Deccan Thermal Rajkot site", shipToAddress: "Plot 7, Ring Road, Rajkot - 360002", shipToStateCode: 24,
        lines: { create: [{ description: "Shaft pieces", hsnCode: "8483", uom: "KGS", qty: 50, rate: 900, value: 45000, gstRate: 18 }] },
      },
    });

    // ── permissions: module "eway-bills", source-module read for prefill ──
    assert.deepEqual(ewayBillsExt.permission?.("GET", ["eway-bills"]), { kind: "module", module: "eway-bills", action: "read" });
    assert.deepEqual(ewayBillsExt.permission?.("GET", ["eway-bills", "7", "json"]), { kind: "module", module: "eway-bills", action: "read" });
    assert.deepEqual(ewayBillsExt.permission?.("GET", ["eway-bills", "export"]), { kind: "module", module: "eway-bills", action: "read" });
    assert.deepEqual(ewayBillsExt.permission?.("POST", ["eway-bills", "7", "generate"]), { kind: "module", module: "eway-bills", action: "write" });
    assert.deepEqual(ewayBillsExt.permission?.("DELETE", ["eway-bills", "7"]), { kind: "module", module: "eway-bills", action: "write" });
    assert.equal(ewayBillsExt.permission?.("POST", ["eway-bills", "7", "approve"]), undefined, "undeclared actions stay 404");
    assert.equal(ewayBillsExt.permission?.("GET", ["eway-bills", "7", "items"]), undefined);
    for (const u of [engineer, operator, vendor, head]) assert.equal(can(u.role, "eway-bills", "read"), false, u.role);
    for (const u of [admin, staff]) assert.equal(can(u.role, "eway-bills", "write"), true, u.role);
    assert.equal(can(engineer.role, "invoices", "read"), true, "prefill also needs read on the source module");
    await assert.rejects(ewb.buildPrefill("INVOICE", inv1.id, head), (e: { status?: number }) => e.status === 403, "needs read on invoices too");

    // ── prefill: invoice ──
    const pInv = await ewb.buildPrefill("INVOICE", inv1.id, staff);
    assert.equal(pInv.data.docType, "INV");
    assert.equal(pInv.data.docNo, "INV-T-1");
    assert.equal(pInv.data.docDate, lib.addDays(todayISO(), -2));
    assert.equal(pInv.data.supplyType, "OUTWARD");
    assert.equal(pInv.data.subSupplyType, "SUPPLY");
    assert.equal(pInv.data.fromGstin, "27AAPFU0939F1ZV");
    assert.equal(pInv.data.fromPincode, "411026");
    assert.equal(pInv.data.fromStateCode, 27);
    assert.equal(pInv.data.toGstin, "27AAACR5055K1Z7");
    assert.equal(pInv.data.toPincode, "410501");
    assert.equal(pInv.data.toStateCode, 27);
    assert.equal(pInv.data.transporterName, "Om Roadways");
    assert.equal(pInv.data.vehicleNo, "MH12AB1234", "vehicle from the linked dispatch");
    assert.equal(pInv.data.transMode, "ROAD");
    assert.deepEqual(
      { hsn: pInv.data.items[0].hsnCode, qty: pInv.data.items[0].qty, uom: pInv.data.items[0].uom, tv: pInv.data.items[0].taxableValue, c: pInv.data.items[0].cgstRate, s: pInv.data.items[0].sgstRate, i: pInv.data.items[0].igstRate },
      { hsn: "7307", qty: 40, uom: "PCS", tv: 58000, c: 9, s: 9, i: 0 },
    );
    assert.equal(pInv.data.totalValue, 68440);
    assert.equal(pInv.locks.doc, true);
    assert.equal(pInv.locks.values, true);
    assert.equal(pInv.active, null);
    await assert.rejects(ewb.buildPrefill("INVOICE", invDraft.id, staff), (e: { status?: number; message?: string }) => e.status === 422 && /Issue invoice/.test(e.message ?? ""));
    await assert.rejects(ewb.buildPrefill("INVOICE", 99999, staff), (e: { status?: number }) => e.status === 404);
    const pInter = await ewb.buildPrefill("INVOICE", invSmall.id, staff);
    assert.equal(pInter.data.items[0].igstRate, 18, "inter-state invoice carries IGST");
    assert.equal(pInter.data.items[0].uom, "KGS");
    const interCheck = lib.validateEwb(lib.formToDoc(pInter.data), { thresholds: lib.DEFAULT_THRESHOLDS });
    assert.equal(interCheck.requirement.required, false, "₹31,860 to Gujarat is below the limit");

    // ── prefill: dispatches ──
    const pFull = await ewb.buildPrefill("DISPATCH", dFull.id, staff);
    assert.equal(pFull.data.docType, "INV", "full invoice quantity: the bill is made on the invoice");
    assert.equal(pFull.data.docNo, "INV-T-1");
    assert.equal(pFull.data.refId, dFull.id);
    const pPart = await ewb.buildPrefill("DISPATCH", dPart.id, staff);
    assert.equal(pPart.data.docType, "CHL");
    assert.equal(pPart.data.docNo, "DC-T-2");
    assert.equal(pPart.data.subSupplyType, "SKD_CKD");
    assert.equal(pPart.data.items[0].taxableValue, 43500, "30 of 100 flanges, pro-rated from the invoice");
    assert.equal(pPart.data.totalValue, 51330);
    assert.equal(pPart.locks.values, true);
    const pLoose = await ewb.buildPrefill("DISPATCH", dLoose.id, staff);
    assert.equal(pLoose.data.subSupplyType, "OTHERS");
    assert.equal(pLoose.data.subSupplyDesc, "Supply on challan");
    assert.equal(pLoose.locks.values, false, "no invoice: estimated values stay editable");
    assert.equal(pLoose.data.items[0].taxableValue, 45000);
    assert.ok(pLoose.notices.some((n) => /No invoice/.test(n)));

    // ── prefill: delivery challans ──
    const pJob = await ewb.buildPrefill("DLC", dlcJob.id, staff);
    assert.equal(pJob.data.docType, "CHL");
    assert.equal(pJob.data.docNo, "DLC-T-1");
    assert.equal(pJob.data.subSupplyType, "JOB_WORK");
    assert.equal(pJob.data.items[0].igstRate + pJob.data.items[0].cgstRate, 0, "no GST on a job-work challan");
    assert.equal(pJob.data.totalValue, 20000);
    assert.equal(pJob.data.vehicleNo, "GJ03AB1234");
    assert.equal(pJob.data.transDocNo, "LR-7781");
    assert.equal(pJob.data.transporterName, "Saurashtra Carriers");
    const jobCheck = lib.validateEwb(lib.formToDoc({ ...pJob.data, distanceKm: 150 }), {});
    assert.equal(jobCheck.requirement.required, true);
    assert.equal(jobCheck.requirement.basis, "JOB_WORK", "inter-state job work needs one irrespective of value");
    const pShip = await ewb.buildPrefill("DLC", dlcSupply.id, staff);
    assert.equal(pShip.data.subSupplyType, "OTHERS");
    assert.equal(pShip.data.subSupplyDesc, "Supply on challan");
    assert.equal(pShip.data.transactionType, "BILL_TO_SHIP_TO");
    assert.equal(pShip.data.toGstin, "27AAACR5055K1Z7", "billed to the party");
    assert.equal(pShip.data.toAddress1, "Plot 7, Ring Road");
    assert.equal(pShip.data.toPlace, "Rajkot");
    assert.equal(pShip.data.toPincode, "360002");
    assert.equal(pShip.data.toStateCode, 27);
    assert.equal(pShip.data.actToStateCode, 24);
    assert.equal(pShip.data.items[0].cgstRate, 9, "supply on challan carries GST");
    assert.equal(pShip.data.totalValue, 53100);
    assert.deepEqual(ewb.splitShipToAddress("Unit 3, Phase II, GIDC, Vapi - 396195"), { address1: "Unit 3, Phase II, GIDC", address2: "", place: "Vapi", pincode: "396195" });
    const pWalk = await ewb.buildPrefill("OTHER", null, staff, { partyId: walkIn.id });
    assert.equal(pWalk.data.toGstin, "URP", "unregistered recipient");
    assert.equal(pWalk.locks.doc, false);

    // ── create / update / duplicate ──
    const created = ok(await call(ewb.createEwayBill({
      refType: "INVOICE", refId: inv1.id, docNo: "HACKED", taxableValue: 1, distanceKm: 32, vehicleNo: "mh 12 ab 1234", transMode: "ROAD",
      toAddress1: "Gate 2, MIDC Area", items: [{ taxableValue: 1, productName: "Weld neck flange DN50" }],
    }, staff)));
    assert.match(created.number, /^EWB-\d{2}-00001$/);
    const a = await prisma.ewayBill.findUniqueOrThrow({ where: { id: created.id }, include: { items: true } });
    assert.equal(a.docNo, "INV-T-1", "document number comes from the invoice");
    assert.equal(Number(a.taxableValue), 58000);
    assert.equal(Number(a.items[0].taxableValue), 58000);
    assert.equal(a.items[0].productName, "Weld neck flange DN50", "names are editable");
    assert.equal(a.vehicleNo, "MH12AB1234");
    assert.equal(a.toAddress1, "Gate 2, MIDC Area");
    assert.equal(a.refNo, "INV-T-1");
    assert.equal(a.mainHsn, "7307");
    assert.equal(a.status, "DRAFT");
    rejected(await call(ewb.createEwayBill({ refType: "INVOICE", refId: inv1.id }, staff)), 409, /already has e-way bill/);
    rejected(await call(ewb.createEwayBill({ refType: "DISPATCH", refId: dFull.id }, staff)), 409, /already covers INV INV-T-1/);
    rejected(await call(ewb.createEwayBill({ refType: "INVOICE", refId: invDraft.id }, staff)), 422);
    rejected(await call(ewb.createEwayBill({ refType: "INVOICE", refId: inv1.id, distanceKm: 5000 }, staff)), 400);
    ok(await call(ewb.updateEwayBill(a.id, { notes: "Call the stores before unloading", transporterId: "27aaacr5055k1z7" }, staff)));
    const a2 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: a.id } });
    assert.equal(a2.notes, "Call the stores before unloading");
    assert.equal(a2.transporterId, "27AAACR5055K1Z7");
    assert.equal(a2.distanceKm, 32, "stored edits survive a re-save");

    // ── portal JSON ──
    const checked = ok(await call(ewb.ewayBillJson(a.id, true, staff)));
    assert.equal(checked.valid, true, JSON.stringify(checked.errors));
    const file = await ewb.ewayBillJson(a.id, false, staff);
    assert.match(file.headers.get("content-disposition") ?? "", /attachment; filename="ewaybill-EWB-\d{2}-00001\.json"/);
    assert.equal(file.headers.get("cache-control"), "no-store");
    const json = await file.json();
    assert.equal(json.version, lib.NIC_JSON_VERSION);
    assert.equal(json.billLists.length, 1);
    const bill = json.billLists[0];
    assert.equal(bill.docNo, "INV-T-1");
    assert.equal(bill.supplyType, "O");
    assert.equal(bill.subSupplyType, 1);
    assert.equal(bill.docDate, lib.nicDate(day(-2)));
    assert.equal(bill.vehicleNo, "MH12AB1234");
    assert.equal(bill.transMode, 1);
    assert.equal(bill.transDistance, 32);
    assert.equal(bill.totalValue, 58000);
    assert.equal(bill.totInvValue, 68440);
    assert.equal(bill.itemList[0].hsnCode, 7307);
    assert.equal(await prisma.auditLog.count({ where: { entity: "EwayBill", entityId: a.id, action: "EXPORT" } }), 1);

    // ── generate ──
    rejected(await call(ewb.generateEwayBill(a.id, { ewbNo: "12345" }, staff)), 422, /12-digit/);
    rejected(await call(ewb.generateEwayBill(a.id, { ewbNo: "331009876543", ewbDate: new Date(now().getTime() + 2 * HOUR).toISOString() }, staff)), 422, /future/);
    const genAt = new Date(now().getTime() - 2 * HOUR);
    const gen = ok(await call(ewb.generateEwayBill(a.id, { ewbNo: "3310 0987 6543", ewbDate: genAt.toISOString() }, staff)));
    assert.equal(gen.status, "GENERATED");
    const a3 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: a.id }, include: { vehicleUpdates: true } });
    assert.equal(a3.ewbNo, "331009876543");
    assert.equal(a3.validUntil?.toISOString(), lib.validUntilFrom(genAt, 32).toISOString(), "32 km: one day, ending at midnight");
    assert.equal(a3.vehicleUpdates.length, 1);
    assert.equal(a3.vehicleUpdates[0].reason, "FIRST_TIME");
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dFull.id } })).ewayBillNo, "331009876543", "number copied to the invoice's dispatch");
    rejected(await call(ewb.generateEwayBill(a.id, { ewbNo: "331009876543" }, staff)), 409, /already generated/);
    rejected(await call(ewb.updateEwayBill(a.id, { notes: "x" }, staff)), 409, /Only a draft/);
    rejected(await call(ewb.deleteEwayBill(a.id, staff)), 409, /cancel it/);

    // ── Part-B vehicle change ──
    rejected(await call(ewb.updateEwbVehicle(a.id, { vehicleNo: "MH12AB1234", reason: "BREAKDOWN", remarks: "x", fromPlace: "Chakan", fromStateCode: 27 }, staff)), 422, /already the vehicle/);
    rejected(await call(ewb.updateEwbVehicle(a.id, { vehicleNo: "MH14XY9876", fromPlace: "Chakan", fromStateCode: 27 }, staff)), 422, /why the vehicle changes/);
    rejected(await call(ewb.updateEwbVehicle(a.id, { vehicleNo: "MH14XY98", reason: "BREAKDOWN", remarks: "x", fromPlace: "Chakan", fromStateCode: 27 }, staff)), 422, /not in a format/);
    ok(await call(ewb.updateEwbVehicle(a.id, { vehicleNo: "MH14XY9876", reason: "BREAKDOWN", remarks: "Clutch failure", fromPlace: "Chakan", fromStateCode: 27 }, staff)));
    const a4 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: a.id }, include: { vehicleUpdates: { orderBy: { id: "asc" } } } });
    assert.equal(a4.vehicleNo, "MH14XY9876");
    assert.equal(a4.vehicleUpdates.length, 2);
    assert.equal(a4.vehicleUpdates[1].reason, "BREAKDOWN");
    assert.equal(a4.validUntil?.toISOString(), a3.validUntil?.toISOString(), "a vehicle change keeps the validity");

    // ── cancel (24-hour window) and regenerate ──
    rejected(await call(ewb.cancelEwayBill(a.id, { reason: "OTHERS" }, staff)), 422, /remarks/);
    ok(await call(ewb.cancelEwayBill(a.id, { reason: "DATA_ENTRY_MISTAKE", remarks: "Wrong vehicle" }, staff)));
    const a5 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: a.id } });
    assert.equal(a5.status, "CANCELLED");
    assert.equal(a5.cancelReason, "DATA_ENTRY_MISTAKE");
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: dFull.id } })).ewayBillNo, null, "cleared from the dispatch");
    rejected(await call(ewb.cancelEwayBill(a.id, { reason: "DUPLICATE" }, staff)), 409, /already cancelled/);
    rejected(await call(ewb.generateEwayBill(a.id, { ewbNo: "331009876544" }, staff)), 409, /cancelled/);
    const again = ok(await call(ewb.createEwayBill({ refType: "INVOICE", refId: inv1.id, distanceKm: 32, transMode: "ROAD", vehicleNo: "MH14XY9876" }, staff)));
    rejected(await call(ewb.generateEwayBill(again.id, { ewbNo: "331009876543" }, staff)), 409, /already recorded/);
    ok(await call(ewb.generateEwayBill(again.id, { ewbNo: "331009876550" }, staff)));
    const pAfter = await ewb.buildPrefill("INVOICE", inv1.id, staff);
    assert.equal(pAfter.active?.id, again.id, "the new bill blocks a third one");

    // manual bills for the window boundaries
    const manual = (docNo: string, extra: Record<string, unknown> = {}) => ewb.createEwayBill({
      refType: "OTHER", docType: "CHL", docNo, docDate: lib.addDays(todayISO(), -2), supplyType: "OUTWARD", subSupplyType: "OTHERS", subSupplyDesc: "Repair",
      toGstin: "27AAACR5055K1Z7", toName: "Deccan Thermal", toAddress1: "MIDC Area", toPlace: "Chakan", toPincode: "410501", toStateCode: 27,
      distanceKm: 40, transMode: "ROAD", vehicleNo: "MH12CD4321",
      items: [{ productName: "Pump casing for repair", hsnCode: "8413", qty: 2, uom: "NOS", taxableValue: 60000, cgstRate: 0, sgstRate: 0 }],
      ...extra,
    }, staff);
    const m1 = ok(await call(manual("RPR-1")));
    const m1row = await prisma.ewayBill.findUniqueOrThrow({ where: { id: m1.id } });
    assert.equal(Number(m1row.totalValue), 60000, "manual bills total their items");
    assert.equal(m1row.fromGstin, "27AAPFU0939F1ZV", "our GSTIN as consignor");
    ok(await call(ewb.generateEwayBill(m1.id, { ewbNo: "441000000001", ewbDate: new Date(now().getTime() - 23 * HOUR).toISOString() }, staff)));
    ok(await call(ewb.cancelEwayBill(m1.id, { reason: "ORDER_CANCELLED" }, staff))); // 23 hours after generation: inside the window
    const m2 = ok(await call(manual("RPR-2")));
    ok(await call(ewb.generateEwayBill(m2.id, { ewbNo: "441000000002", ewbDate: new Date(now().getTime() - 25 * HOUR).toISOString() }, staff)));
    rejected(await call(ewb.cancelEwayBill(m2.id, { reason: "ORDER_CANCELLED" }, staff)), 422, /within 24 hours/);
    rejected(await call(ewb.createEwayBill({ refType: "OTHER", docNo: "X-1", docDate: todayISO(), toName: "Someone", items: [{ itemId: 99999, productName: "Ghost" }] }, staff)), 422, /Item #99999/);
    rejected(await call(manual("RPR-2")), 409, /already covers CHL RPR-2/);

    // generated without Part-B: validity starts with the first vehicle entry
    const pb = ok(await call(manual("PB-1", { transMode: "", vehicleNo: "", transporterId: "27AAACR5055K1Z7" })));
    ok(await call(ewb.generateEwayBill(pb.id, { ewbNo: "441000000003", ewbDate: new Date(now().getTime() - 3 * HOUR).toISOString() }, staff)));
    const pb1 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: pb.id } });
    assert.equal(pb1.validUntil, null);
    assert.equal(lib.ewbDisplayStatus(pb1, now()), "PART_B_PENDING");
    rejected(await call(ewb.extendEwayBill(pb.id, { remainingKm: 10, reason: "OTHERS", remarks: "x", fromPlace: "Pune", fromPincode: "411026", fromStateCode: 27 }, staff)), 422, /Part-B/);
    const firstAt = new Date(now().getTime() - 2 * HOUR);
    const first = ok(await call(ewb.updateEwbVehicle(pb.id, { vehicleNo: "MH12GH4471", date: firstAt.toISOString() }, staff)));
    assert.equal(first.first, true);
    const pb2 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: pb.id }, include: { vehicleUpdates: true } });
    assert.equal(pb2.validUntil?.toISOString(), lib.validUntilFrom(firstAt, 40).toISOString(), "validity from the Part-B entry");
    assert.equal(pb2.vehicleUpdates[0].reason, "FIRST_TIME");
    assert.equal(pb2.vehicleUpdates[0].fromPlace, "Pune", "defaults to the dispatch place");

    // a cancelled bill frees the document: a new draft is allowed; a draft is deleted, not cancelled
    const m3 = ok(await call(manual("RPR-1")));
    rejected(await call(ewb.cancelEwayBill(m3.id, { reason: "DUPLICATE" }, staff)), 409, /delete it instead/);
    ok(await call(ewb.deleteEwayBill(m3.id, staff)));
    assert.equal(await prisma.ewayBill.count({ where: { id: m3.id } }), 0);
    assert.equal(await prisma.auditLog.count({ where: { entity: "EwayBill", entityId: m3.id, action: "DELETE" } }), 1);
    rejected(await call(ewb.cancelEwayBill(m3.id, { reason: "DUPLICATE" }, staff)), 404);

    // ── job-work challan: expiry, extension window, in-transit lists ──
    const job = ok(await call(ewb.createEwayBill({ refType: "DLC", refId: dlcJob.id, distanceKm: 150, toPincode: "360002" }, staff)));
    const jobGen = new Date(now().getTime() - 3 * 24 * HOUR);
    ok(await call(ewb.generateEwayBill(job.id, { ewbNo: "551000000001", ewbDate: jobGen.toISOString() }, staff)));
    const j1 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: job.id } });
    assert.equal(j1.validUntil?.toISOString(), lib.validUntilFrom(jobGen, 150).toISOString());
    assert.equal(lib.ewbDisplayStatus(j1, now()), "EXPIRED");
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: dlcJob.id } })).ewayBillNo, "551000000001");
    const expiry = j1.validUntil!;
    const extendBody = (at: Date, extra: Record<string, unknown> = {}) => ({
      remainingKm: 80, reason: "TRANSHIPMENT", remarks: "Truck changed at Vapi", consignmentStatus: "IN_MOVEMENT", vehicleNo: "GJ05TT4455",
      fromPlace: "Vapi", fromPincode: "396191", fromStateCode: 24, extendedAt: at.toISOString(), ...extra,
    });
    rejected(await call(ewb.extendEwayBill(job.id, extendBody(new Date(expiry.getTime() + 9 * HOUR)), staff)), 422, /window closed/);
    rejected(await call(ewb.extendEwayBill(job.id, extendBody(new Date(expiry.getTime() - 9 * HOUR)), staff)), 422, /8 hours before/);
    rejected(await call(ewb.extendEwayBill(job.id, extendBody(new Date(expiry.getTime() + 7 * HOUR), { remainingKm: 151 }), staff)), 422, /cannot exceed/);
    rejected(await call(ewb.cancelEwayBill(job.id, { reason: "DUPLICATE" }, staff)), 422, /within 24 hours/);
    rejected(await call(ewb.updateEwbVehicle(job.id, { vehicleNo: "GJ05TT4455", reason: "OTHERS", remarks: "x", fromPlace: "Vapi", fromStateCode: 24 }, staff)), 422, /expired/);
    const extAt = new Date(expiry.getTime() + 7 * HOUR);
    const extended = ok(await call(ewb.extendEwayBill(job.id, extendBody(extAt), staff)));
    assert.equal(extended.extensionCount, 1);
    const j2 = await prisma.ewayBill.findUniqueOrThrow({ where: { id: job.id }, include: { vehicleUpdates: { orderBy: { id: "asc" } } } });
    assert.equal(j2.validUntil?.toISOString(), lib.extendedValidUntil(extAt, 80, {}, jobGen).toISOString(), "new validity from the extension time");
    assert.equal(j2.vehicleNo, "GJ05TT4455");
    assert.ok(j2.vehicleUpdates.at(-1)?.remarks?.startsWith(ewb.EXTENSION_MARK));

    // dispatch without invoice: generated three days ago, still not delivered
    const loose = ok(await call(ewb.createEwayBill({ refType: "DISPATCH", refId: dLoose.id, distanceKm: 150, transMode: "ROAD", vehicleNo: "MH12EF5678" }, staff)));
    ok(await call(ewb.generateEwayBill(loose.id, { ewbNo: "661000000001", ewbDate: jobGen.toISOString() }, staff)));

    const att = await ewb.ewbAttention(now(), prisma, lib.DEFAULT_THRESHOLDS);
    assert.ok(att.expiredInTransit.some((r) => r.id === loose.id), "dispatch still DISPATCHED on an expired bill");
    assert.ok(!att.expiredInTransit.some((r) => r.id === job.id), "extended bill is valid again");
    const validJob = j2.validUntil!.getTime() - now().getTime();
    if (validJob <= 24 * HOUR) assert.ok(att.expiring.some((r) => r.id === job.id), "expires tonight");
    const missingKeys = att.missing.map((m) => m.key);
    assert.ok(!missingKeys.includes(`INVOICE:${invBig.id}`), "its goods moved on dispatch DC-T-2: listed once, as the dispatch lot");
    assert.ok(missingKeys.includes(`DLC:${dlcSupply.id}`), "₹53,100 supply challan without an e-way bill");
    assert.ok(!missingKeys.includes(`INVOICE:${invSmall.id}`), "below the limit");
    assert.ok(!missingKeys.includes(`INVOICE:${inv1.id}`), "has a generated bill");
    assert.ok(!missingKeys.includes(`DLC:${dlcJob.id}`), "has a generated bill");
    assert.ok(!missingKeys.includes(`DISPATCH:${dFull.id}`), "covered through its invoice");
    assert.ok(missingKeys.includes(`DISPATCH:${dPart.id}`), "a lot of a big invoice needs its own bill");
    assert.equal(att.counts.draft, 0);
    const panel = await ewb.ewbPanelData("INVOICE", invBig.id);
    assert.equal(panel.requirement?.required, true);
    assert.equal(panel.createHref, null, "the invoice moves in lots: no bill for the whole invoice");
    assert.equal(panel.lots[0]?.prepareHref, `/eway-bills/new?refType=DISPATCH&refId=${dPart.id}`, "the lot is offered instead");
    const panel1 = await ewb.ewbPanelData("INVOICE", inv1.id);
    assert.equal(panel1.createHref, null, "an active bill exists");
    assert.ok(panel1.bills.length >= 2);
    assert.equal((await ewb.ewbPanelData("DISPATCH", dLoose.id)).manualNo, null, "the number came from this module");
    await prisma.dispatchChallan.update({ where: { id: dPart.id }, data: { ewayBillNo: "7710 0000 0001" } });
    assert.equal((await ewb.ewbPanelData("DISPATCH", dPart.id)).manualNo, "7710 0000 0001", "typed by hand on the dispatch");
    assert.ok(!(await ewb.ewbAttention(now(), prisma, lib.DEFAULT_THRESHOLDS)).missing.some((m) => m.key === `DISPATCH:${dPart.id}`), "a typed number counts as covered");

    // ── bulk export of drafts ──
    const d1 = ok(await call(manual("BLK-1")));
    const d2 = ok(await call(manual("BLK-2", { toPincode: "41050" })));
    const d3 = ok(await call(manual("BLK-3")));
    const bulk = await ewb.exportEwayBills(`${d1.id},${d3.id}`, staff);
    assert.match(bulk.headers.get("content-disposition") ?? "", /attachment; filename="ewaybills-\d{8}-\d{4}-2\.json"/);
    const bulkJson = await bulk.json();
    assert.deepEqual(bulkJson.billLists.map((b: { docNo: string }) => b.docNo), ["BLK-1", "BLK-3"]);
    assert.equal(bulkJson.billLists[0].subSupplyType, 8);
    assert.equal(bulkJson.billLists[0].subSupplyDesc, "Repair");
    assert.equal(bulkJson.billLists[0].itemList[0].qtyUnit, "NOS");
    rejected(await call(ewb.exportEwayBills(`${d1.id},${d2.id}`, staff)), 422, /BLK-2|need fixing/);
    rejected(await call(ewb.exportEwayBills(`${d1.id},${m2.id}`, staff)), 409, /Only drafts/);
    rejected(await call(ewb.exportEwayBills("", staff)), 400);
    rejected(await call(ewb.exportEwayBills("999999", staff)), 404);
    rejected(await call(ewb.ewayBillJson(d2.id, false, staff)), 422, /PIN code/);
    const listed = ok(await call(ewb.listEwayBills(new Request("http://localhost/api/eway-bills?display=DRAFT"))));
    assert.deepEqual(listed.map((r: { number: string }) => r.number).sort(), [d1.number, d2.number, d3.number].sort());

    // audit trail of the lifecycle
    const actions = (await prisma.auditLog.findMany({ where: { entity: "EwayBill", entityId: a.id }, orderBy: { id: "asc" } })).map((l) => l.action);
    assert.deepEqual(actions, ["CREATE", "UPDATE", "EXPORT", "GENERATE", "UPDATE_VEHICLE", "CANCEL"]);
  } finally {
    await db.cleanup();
  }
});
