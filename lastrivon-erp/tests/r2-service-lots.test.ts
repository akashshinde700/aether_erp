import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// Round-2 wrap-up for service calls, lots and logistics:
//  - returning a lot-tracked spare hands the lots allocated beyond what stays issued back to their lots
//    (latest allocation first, dated never before the allocation line); serial-tracked spares, roles
//    without lot write and billed spares keep their 409;
//  - the service-call and delivery-challan pages show their lots, the challan page asks the e-way bill
//    module whether a bill is required, and a traced serial links to a new service call / AMC.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null | unknown>): Promise<CallResult> {
  try {
    const response = await promise;
    if (response instanceof Response) return { status: response.status, body: await response.json() };
    return { status: 200, body: response };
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

const appRoot = path.resolve(process.cwd(), "src");
const src = (...parts: string[]) => fs.readFileSync(path.join(appRoot, ...parts), "utf8");

it("service spare returns hand their lot allocations back; serials, roles without lot write and billed spares keep the 409", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const svc = await import("../src/server/api/serviceCalls");
    const lots = await import("../src/server/api/lots");
    const { MODULES } = await import("../src/lib/permissions");
    const { currentBalance, postMovement } = await import("../src/lib/stock");
    const { businessDay } = await import("../src/lib/format");
    const { SVC_NARRATION } = await import("../src/components/service/meta");

    for (const [code, name, type] of [
      ["1100", "Debtors", "ASSET"], ["1300", "Stock", "ASSET"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
      ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5000", "Expenses", "EXPENSE"], ["5050", "Cost of goods sold", "EXPENSE"],
    ] as const) await prisma.account.create({ data: { code, name, type } });
    await prisma.company.create({ data: { name: "Lot Return Service Co", gstin: "27AAAAA0000A1Z5", stateCode: 27, addressLine: "Plot 4", city: "Pune" } });
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const customer = await prisma.party.create({ data: { code: "C-1", name: "Riverside Pumps", type: "CUSTOMER", stateCode: 27, city: "Pune" } });
    const gasket = await prisma.item.create({ data: { code: "SP-GASKET", name: "Spiral wound gasket", type: "CONSUMABLE", uomId: nos.id, gstRate: 18, purchaseRate: 50, saleRate: 90, lotTracked: true } });
    const encoder = await prisma.item.create({ data: { code: "SP-ENC", name: "Shaft encoder", type: "CONSUMABLE", uomId: nos.id, gstRate: 18, purchaseRate: 1200, saleRate: 1800, serialTracked: true } });
    await prisma.item.create({ data: { code: "SRV-FIELD-SERVICE", name: "Field service charges", type: "SERVICE", gstRate: 18, hsnCode: "998719", saleRate: 800 } });
    const day = (n: number) => new Date(businessDay().getTime() + n * 86_400_000);
    const iso = (n: number) => day(n).toISOString().slice(0, 10);
    await postMovement({ itemId: gasket.id, warehouseId: main.id, date: day(-30), refType: "OPENING", qtyIn: 10 }, prisma);
    await postMovement({ itemId: encoder.id, warehouseId: main.id, date: day(-30), refType: "OPENING", qtyIn: 2 }, prisma);

    const mk = async (email: string, name: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name, role, passwordHash: "x" }, select: { id: true, email: true, name: true, role: true } });
      return { id: u.id, email: u.email, name: u.name, role: u.role };
    };
    const staff = await mk("lotret-staff@test", "Stores Desk", "STAFF");
    const pe = await mk("lotret-pe@test", "Field Engineer", "PROJECT_ENGINEER");

    const create = (body: Record<string, unknown>) => call(svc.createServiceCall(body, staff));
    const act = (id: number, action: string, body: Record<string, unknown> = {}, user: SessionUser = staff) => call(svc.serviceCallAction(id, action, body, user));
    const tx = <T>(fn: (t: typeof prisma) => Promise<T>) => call(prisma.$transaction((t) => fn(t as typeof prisma), { timeout: 30_000 }));
    const addSpare = (callId: number, body: Record<string, unknown>) => tx((t) => svc.addSpareTx(t, callId, body, staff));
    const issue = (callId: number, body: Record<string, unknown> = {}) => tx((t) => svc.issueSparesTx(t, callId, body, staff));
    const giveBack = (callId: number, partId: number, body: Record<string, unknown> = {}, user: SessionUser = staff) =>
      tx((t) => svc.returnSpareTx(t, callId, partId, body, user));
    const allocate = (refId: number, lines: Record<string, unknown>[]) => call(lots.allocateLots({ refType: "SERVICE", refId, lines }, staff));
    const gasketLine = (lotId: number, qty: number) => ({ itemId: gasket.id, warehouseId: main.id, lotId, qty });
    const lotRow = (id: number) => prisma.inventoryLot.findUniqueOrThrow({ where: { id } });
    const backOnCall = (refId: number) => prisma.lotMovement.findMany({ where: { refType: "SERVICE", refId, qtyIn: { gt: 0 } }, orderBy: { id: "asc" } });
    const spareRow = (id: number) => prisma.serviceSparePart.findUniqueOrThrow({ where: { id } });
    const deallocAudits = () => prisma.auditLog.count({ where: { entity: "InventoryLot", action: "DEALLOCATE_SERVICE" } });

    const opened = ok(await call(lots.openingLots({ itemId: gasket.id, warehouseId: main.id, date: iso(-30), lots: [{ qty: 4, lotNo: "GSK-A" }, { qty: 6, lotNo: "GSK-B" }] }, staff)));
    const lotA = opened.lots.find((l: Json) => l.lotNo === "GSK-A").id as number;
    const lotB = opened.lots.find((l: Json) => l.lotNo === "GSK-B").id as number;

    // ── 1. two lines of the item in the store: only the excess goes back, never dated before the line that stays ──
    // (runs first: a backdated allocation cannot draw from a lot that later movements already use)
    const c2 = ok(await create({ partyId: customer.id, issue: "Pump casing joint leaking", isChargeable: false, assignedToId: pe.id, openedAt: `${iso(-5)}T09:00` }));
    const x = ok(await addSpare(c2.id, { itemId: gasket.id, qty: 2, warehouseId: main.id, isChargeable: false }));
    ok(await issue(c2.id, { partIds: [x.id], date: iso(-3) }));
    const y = ok(await addSpare(c2.id, { itemId: gasket.id, qty: 3, warehouseId: main.id, isChargeable: false }));
    ok(await issue(c2.id, { partIds: [y.id], date: iso(-1) }));
    ok(await allocate(c2.id, [gasketLine(lotA, 4), gasketLine(lotB, 1)]));
    const back2 = ok(await giveBack(c2.id, x.id, { date: iso(-2) }));
    assert.deepEqual(back2.lotsReturned, [{ lotId: lotB, lotNo: "GSK-B", qty: 1 }, { lotId: lotA, lotNo: "GSK-A", qty: 1 }], "5 allocated, 3 stay issued: 2 go back, latest first");
    assert.deepEqual((await backOnCall(c2.id)).map((m) => [m.lotId, Number(m.qtyIn), m.date.toISOString().slice(0, 10)]), [[lotB, 1, iso(-1)], [lotA, 1, iso(-1)]],
      "the lot return is not dated before the allocation line of what stays issued (issued a day after the return date)");
    assert.ok((await backOnCall(c2.id)).every((m) => m.remarks === "Returned to lot: Spare returned"), "no reason given: the plain reason");
    const svcBack = await prisma.stockLedger.findFirstOrThrow({ where: { refType: "SVC_RETURN", refId: c2.id } });
    assert.equal(svcBack.date.toISOString().slice(0, 10), iso(-2), "the stock itself comes back on the return date");
    let doc2 = await lots.allocationDoc("SERVICE", c2.id, staff);
    assert.deepEqual(doc2.lines.map((l) => [l.required, l.allocated, l.over, l.remaining]), [[3, 3, 0, 0]], "what stays issued stays allocated");
    const back3 = ok(await giveBack(c2.id, y.id, {}));
    assert.deepEqual(back3.lotsReturned, [{ lotId: lotA, lotNo: "GSK-A", qty: 3 }]);
    doc2 = await lots.allocationDoc("SERVICE", c2.id, staff);
    assert.equal(doc2.lines.length, 0);
    assert.equal(await lots.lotBalance(prisma, lotA), 4);
    assert.equal(await lots.lotBalance(prisma, lotB), 6);
    assert.equal(await currentBalance(gasket.id, main.id, prisma), 10);

    // ── 2. one line, two lots: the whole allocation goes back with the spare, latest allocation first ──
    const c1 = ok(await create({ partyId: customer.id, issue: "Flange joint weeping at the outlet", isChargeable: false, assignedToId: pe.id }));
    const g1 = ok(await addSpare(c1.id, { itemId: gasket.id, qty: 5, warehouseId: main.id, isChargeable: false }));
    const issued1 = ok(await issue(c1.id));
    assert.equal(issued1.lotsToAllocate, true);
    assert.equal(issued1.cost, 250);
    ok(await allocate(c1.id, [gasketLine(lotA, 4), gasketLine(lotB, 1)]));
    assert.equal(await lots.lotBalance(prisma, lotA), 0);
    assert.equal((await lotRow(lotA)).status, "CONSUMED");
    assert.equal(await lots.lotBalance(prisma, lotB), 5);
    rejected(await giveBack(c1.id, g1.id, { reason: "Not used" }, pe), 403);
    const deallocBefore = await deallocAudits();
    const back1 = ok(await giveBack(c1.id, g1.id, { reason: "Gasket not needed" }));
    assert.equal(back1.returned, 5);
    assert.equal(back1.value, 250, "the issue cost is reversed");
    assert.deepEqual(back1.lotsReturned, [{ lotId: lotB, lotNo: "GSK-B", qty: 1 }, { lotId: lotA, lotNo: "GSK-A", qty: 4 }], "latest allocation first");
    assert.equal(await lots.lotBalance(prisma, lotA), 4);
    assert.equal(await lots.lotBalance(prisma, lotB), 6);
    const a1 = await lotRow(lotA);
    assert.equal(Number(a1.qtyAvailable), 4, "the lot cache is rewritten");
    assert.equal(a1.status, "RELEASED", "an emptied lot that gets quantity back is released again");
    assert.equal(await currentBalance(gasket.id, main.id, prisma), 10, "stock back in the store");
    const lotBack1 = await backOnCall(c1.id);
    assert.deepEqual(lotBack1.map((m) => [m.lotId, Number(m.qtyIn), m.date.toISOString().slice(0, 10)]), [[lotB, 1, iso(0)], [lotA, 4, iso(0)]]);
    assert.ok(lotBack1.every((m) => m.remarks === "Returned to lot: Spare returned — Gasket not needed" && m.createdById === staff.id));
    assert.equal((await lots.allocationDoc("SERVICE", c1.id, staff)).lines.length, 0, "nothing left allocated to or owed by the call");
    assert.deepEqual(await lots.untrackedQty(prisma, gasket.id, main.id), { ledger: 10, lots: 10, untracked: 0 }, "stock ledger and lots agree");
    assert.equal((await spareRow(g1.id)).issuedAt, null, "the line waits for stores again");
    const audit1 = await prisma.auditLog.findFirstOrThrow({ where: { entity: "ServiceCall", entityId: c1.id, action: "RETURN" } });
    assert.equal(audit1.userId, staff.id);
    const details1 = JSON.parse(audit1.details ?? "{}");
    assert.deepEqual(details1.lotsReturned, [{ lot: "GSK-B", qty: 1 }, { lot: "GSK-A", qty: 4 }]);
    assert.equal(details1.reason, "Gasket not needed");
    assert.equal(details1.value, 250);
    assert.equal(await deallocAudits() - deallocBefore, 2, "each lot records its own return");
    assert.equal(await prisma.journalEntry.count({ where: { narration: SVC_NARRATION.ret(c1.number, g1.id) } }), 1);

    // A line returned while what stays issued still carries its allocation hands nothing back.
    const c2b = ok(await create({ partyId: customer.id, issue: "Second gasket set for the standby pump", isChargeable: false, assignedToId: pe.id }));
    const p1 = ok(await addSpare(c2b.id, { itemId: gasket.id, qty: 1, warehouseId: main.id, isChargeable: false }));
    ok(await addSpare(c2b.id, { itemId: gasket.id, qty: 2, warehouseId: main.id, isChargeable: false }));
    ok(await issue(c2b.id));
    ok(await allocate(c2b.id, [gasketLine(lotB, 2)]));
    assert.deepEqual(ok(await giveBack(c2b.id, p1.id)).lotsReturned, [], "2 allocated, 2 stay issued");
    assert.equal(await lots.lotBalance(prisma, lotB), 4);

    // ── 3. serial-tracked spares keep the 409: the serials coming back must be picked ──
    const encLot = ok(await call(lots.openingLots({ itemId: encoder.id, warehouseId: main.id, date: iso(-30), lots: [{ qty: 2, lotNo: "ENC-L1", serialNos: ["ENC-0001", "ENC-0002"] }] }, staff)));
    const encLotId = encLot.lots[0].id as number;
    const s1 = await prisma.serialNumber.findFirstOrThrow({ where: { serialNo: "ENC-0001" } });
    const c3 = ok(await create({ partyId: customer.id, issue: "Speed reading jumps on the panel", isChargeable: false, assignedToId: pe.id }));
    const e1 = ok(await addSpare(c3.id, { itemId: encoder.id, qty: 1, warehouseId: main.id, isChargeable: false }));
    ok(await issue(c3.id));
    ok(await allocate(c3.id, [{ itemId: encoder.id, warehouseId: main.id, lotId: encLotId, qty: 1, serialIds: [s1.id] }]));
    assert.equal((await prisma.serialNumber.findUniqueOrThrow({ where: { id: s1.id } })).status, "IN_SERVICE");
    const movesBefore = await prisma.lotMovement.count();
    rejected(await giveBack(c3.id, e1.id), 409, /1 of SP-ENC is allocated to lots \/ serials on SC-.* serial numbers coming back must be picked: return 1 to the lot on the lot allocation page first/);
    assert.equal(await prisma.lotMovement.count(), movesBefore, "a refused return changes no lot");
    assert.notEqual((await spareRow(e1.id)).issuedAt, null, "and the spare stays issued");
    assert.equal(await currentBalance(encoder.id, main.id, prisma), 1);
    ok(await call(lots.deallocateLots({ refType: "SERVICE", refId: c3.id, lotId: encLotId, qty: 1, serialIds: [s1.id], reason: "Encoder not fitted" }, staff)));
    assert.deepEqual(ok(await giveBack(c3.id, e1.id)).lotsReturned, [], "the serial went back first: a plain return");
    assert.equal((await prisma.serialNumber.findUniqueOrThrow({ where: { id: s1.id } })).status, "IN_STOCK");
    assert.equal(await currentBalance(encoder.id, main.id, prisma), 2);

    // ── 4. a desk role without lot write keeps the 409 (the matrix gives every desk role lot write today) ──
    const c4 = ok(await create({ partyId: customer.id, issue: "Gland leak after the shutdown", isChargeable: false, assignedToId: pe.id }));
    const g4 = ok(await addSpare(c4.id, { itemId: gasket.id, qty: 1, warehouseId: main.id, isChargeable: false }));
    ok(await issue(c4.id));
    ok(await allocate(c4.id, [gasketLine(lotA, 1)]));
    const staffLots = MODULES.lots.STAFF;
    MODULES.lots.STAFF = "read";
    try {
      rejected(await giveBack(c4.id, g4.id), 409, /1 of SP-GASKET is allocated to lots \/ serials .* your role cannot change lot allocations: ask stores to return 1 to the lot on the lot allocation page first/);
    } finally {
      MODULES.lots.STAFF = staffLots;
    }
    assert.notEqual((await spareRow(g4.id)).issuedAt, null);
    assert.deepEqual(ok(await giveBack(c4.id, g4.id)).lotsReturned, [{ lotId: lotA, lotNo: "GSK-A", qty: 1 }]);

    // ── 5. a billed chargeable spare keeps its 409 before any lot moves ──
    const c5 = ok(await create({ partyId: customer.id, issue: "Replace the worn gasket and test", serviceCharge: 500, assignedToId: pe.id }));
    const g5 = ok(await addSpare(c5.id, { itemId: gasket.id, qty: 1, warehouseId: main.id, isChargeable: true, rate: 90 }));
    ok(await issue(c5.id));
    ok(await allocate(c5.id, [gasketLine(lotB, 1)]));
    ok(await act(c5.id, "resolve", { resolution: "Gasket replaced, joint tested at 10 bar", rootCause: "Wear and tear" }, pe));
    const bill = ok(await act(c5.id, "bill", {}));
    assert.ok(bill.invoiceId);
    rejected(await giveBack(c5.id, g5.id), 409, /billed on .* credit note/);
    assert.equal((await backOnCall(c5.id)).length, 0, "nothing went back to the lot");
    assert.equal(await lots.lotBalance(prisma, lotB), 3);

    // ── 6. two stores: a return gives back only the lots allocated in the store the spare goes back to ──
    const rmStore = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } });
    await postMovement({ itemId: gasket.id, warehouseId: rmStore.id, date: day(-30), refType: "OPENING", qtyIn: 4 }, prisma);
    const rmLot = ok(await call(lots.openingLots({ itemId: gasket.id, warehouseId: rmStore.id, date: iso(-30), lots: [{ qty: 4, lotNo: "GSK-RM" }] }, staff))).lots[0].id as number;
    const c6 = ok(await create({ partyId: customer.id, issue: "Gaskets from both stores for the twin pumps", isChargeable: false, assignedToId: pe.id }));
    ok(await addSpare(c6.id, { itemId: gasket.id, qty: 1, warehouseId: main.id, isChargeable: false }));
    const r6 = ok(await addSpare(c6.id, { itemId: gasket.id, qty: 2, warehouseId: rmStore.id, isChargeable: false }));
    ok(await issue(c6.id));
    ok(await allocate(c6.id, [gasketLine(lotB, 1), { itemId: gasket.id, warehouseId: rmStore.id, lotId: rmLot, qty: 2 }]));
    assert.deepEqual(ok(await giveBack(c6.id, r6.id, { reason: "Twin pump not opened" })).lotsReturned, [{ lotId: rmLot, lotNo: "GSK-RM", qty: 2 }]);
    assert.equal(await lots.lotBalance(prisma, rmLot), 4);
    assert.equal(await lots.lotBalance(prisma, lotB), 2, "the main-store lot stays with the line still issued there");
    assert.deepEqual((await lots.allocationDoc("SERVICE", c6.id, staff)).lines.map((l) => [l.warehouseCode, l.required, l.allocated, l.over]), [["WH-MAIN", 1, 1, 0]]);
    assert.deepEqual(await lots.untrackedQty(prisma, gasket.id, rmStore.id), { ledger: 4, lots: 4, untracked: 0 });

    // ── the books stay balanced ──
    const totals = await prisma.journalLine.aggregate({ _sum: { debit: true, credit: true } });
    assert.equal(Number(totals._sum.debit), Number(totals._sum.credit));
  } finally {
    await db.cleanup();
  }
});

it("delivery challan e-way requirement comes from the e-way bill module (GST-inclusive value, job work to another state)", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const saved = { main: process.env.EWAY_BILL_THRESHOLD, intra: process.env.EWAY_BILL_INTRA_STATE_THRESHOLD };
  delete process.env.EWAY_BILL_THRESHOLD;
  delete process.env.EWAY_BILL_INTRA_STATE_THRESHOLD;
  try {
    const { ewbPanelData } = await import("../src/server/api/ewayBills");
    const { EWAY_BILL_THRESHOLD } = await import("../src/components/dc/meta");
    await prisma.company.create({ data: { name: "Challan Logistics Co", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const local = await prisma.party.create({ data: { code: "P-MH", name: "Local Job Shop", type: "BOTH", stateCode: 27 } });
    const outside = await prisma.party.create({ data: { code: "P-GJ", name: "Coastal Platers", type: "BOTH", stateCode: 24 } });
    const date = new Date("2026-12-01T00:00:00.000Z");
    let n = 0;
    const challan = (partyId: number, purpose: "SUPPLY" | "JOB_WORK" | "REPAIR", value: number, extra: Record<string, unknown> = {}) =>
      prisma.deliveryChallan.create({
        data: {
          number: `DLC-EWB-${++n}`, date, partyId, purpose, challanType: purpose === "SUPPLY" ? "NON_RETURNABLE" : "RETURNABLE", status: "ISSUED",
          totalValue: value, totalQty: 10, ...extra,
          lines: { create: [{ description: "Machined flanges", hsnCode: "7307", uom: "NOS", qty: 10, rate: value / 10, value, gstRate: 18 }] },
        },
      });
    // This file's second database: pass it explicitly (lib/db keeps the client of the first test).
    const required = async (id: number) => (await ewbPanelData("DLC", id, new Date(), prisma)).requirement;

    // A supply under ₹50,000 before GST but above it with GST: the old page check (value > threshold) missed it.
    const supply = await challan(local.id, "SUPPLY", 45000);
    assert.ok(45000 <= EWAY_BILL_THRESHOLD, "the form hint constant is untouched");
    const supplyReq = await required(supply.id);
    assert.equal(supplyReq?.required, true);
    assert.match(supplyReq?.message ?? "", /53,100/);
    // Job work to another state needs one whatever the value; within the state it follows the value.
    assert.equal((await required((await challan(outside.id, "JOB_WORK", 20000)).id))?.required, true);
    assert.match((await required((await challan(outside.id, "JOB_WORK", 1000)).id))?.message ?? "", /irrespective of value/);
    assert.equal((await required((await challan(local.id, "JOB_WORK", 20000)).id))?.required, false);
    // GST is not added for goods that are not supplied (repair): ₹48,000 stays under the limit.
    assert.equal((await required((await challan(local.id, "REPAIR", 48000)).id))?.required, false);
    // The ship-to state wins over the party's state.
    assert.equal((await required((await challan(local.id, "JOB_WORK", 20000, { shipToStateCode: 24 })).id))?.required, true);
    // A bill recorded against the challan number only writes nothing back on the challan, but the module
    // finds it: a draft does not cover the challan yet, a generated one does (the page reads the bills).
    const typedOnly = await challan(local.id, "REPAIR", 70000);
    const ewbBase = { refType: "OTHER" as const, docType: "CHL" as const, docNo: typedOnly.number, docDate: date, fromName: "Challan Logistics Co", toName: "Local Job Shop" };
    await prisma.ewayBill.create({ data: { ...ewbBase, number: "EWB-T-00001", status: "DRAFT" } });
    let panel = await ewbPanelData("DLC", typedOnly.id, new Date(), prisma);
    assert.equal(panel.requirement?.required, true);
    assert.deepEqual(panel.bills.map((b) => b.display), ["DRAFT"]);
    await prisma.ewayBill.create({
      data: { ...ewbBase, number: "EWB-T-00002", status: "GENERATED", ewbNo: "331000000017", ewbDate: new Date(), validUntil: new Date(Date.now() + 86_400_000) },
    });
    panel = await ewbPanelData("DLC", typedOnly.id, new Date(), prisma);
    assert.ok(panel.bills.some((b) => b.display === "ACTIVE" && b.ewbNo === "331000000017"), "the generated bill covers the challan");
    assert.equal((await prisma.deliveryChallan.findUniqueOrThrow({ where: { id: typedOnly.id } })).ewayBillNo, null, "nothing was written back");
    // A higher intra-state limit only applies within the state.
    process.env.EWAY_BILL_INTRA_STATE_THRESHOLD = "100000";
    const repair = await challan(local.id, "REPAIR", 60000);
    assert.equal((await required(repair.id))?.required, false, "₹60,000 within the state is under the ₹1,00,000 intra-state limit");
    assert.equal((await required((await challan(outside.id, "REPAIR", 60000)).id))?.required, true, "the inter-state limit stays ₹50,000");
  } finally {
    if (saved.main === undefined) delete process.env.EWAY_BILL_THRESHOLD; else process.env.EWAY_BILL_THRESHOLD = saved.main;
    if (saved.intra === undefined) delete process.env.EWAY_BILL_INTRA_STATE_THRESHOLD; else process.env.EWAY_BILL_INTRA_STATE_THRESHOLD = saved.intra;
    await db.cleanup();
  }
});

it("pages: service calls and delivery challans show their lots, the challan pages use the e-way rule, a traced serial links to service", () => {
  const callPage = src("app", "(dashboard)", "service-calls", "[id]", "page.tsx");
  assert.match(callPage, /import \{ DocLotsSection \} from "@\/components\/lots\/DocLotsSection"/);
  assert.match(callPage, /<DocLotsSection refType="SERVICE" refId=\{call\.id\} user=\{user\} \/>/);
  assert.ok(callPage.indexOf("<SparesPanel") < callPage.indexOf("<DocLotsSection"), "the lots section sits below the spares");
  const spares = src("components", "service", "SparesPanel.tsx");
  assert.match(spares, /href="#lots"/, "the spares panel points to the lots section instead of a second allocate button");
  assert.match(src("components", "lots", "DocLotsSection.tsx"), /<section id="lots"/, "the anchor the spares panel links to");
  assert.match(spares, /lotsReturned/, "the panel tells which lots the returned spare went back to");

  const dlcPage = src("app", "(dashboard)", "delivery-challans", "[id]", "page.tsx");
  assert.match(dlcPage, /<EwbPanel refType="DLC" refId=\{dc\.id\} user=\{user\} \/>/);
  assert.match(dlcPage, /<DocLotsSection refType="DLC" refId=\{dc\.id\} user=\{user\} \/>/);
  assert.match(dlcPage, /const ewb = await ewbPanelData\("DLC", dc\.id\);\s+const ewbReq = ewb\.requirement;/);
  assert.match(dlcPage, /const ewbGenerated = ewb\.bills\.find\(\(b\) => b\.display !== "DRAFT" && b\.display !== "CANCELLED"\)/);
  assert.match(dlcPage, /const ewayMissing = !!ewbReq\?\.required && !dc\.ewayBillNo && dc\.status !== "CANCELLED" && !ewbGenerated;/);
  assert.doesNotMatch(dlcPage, /EWAY_BILL_THRESHOLD/, "no local threshold check on the challan page");
  const dlcList = src("app", "(dashboard)", "delivery-challans", "page.tsx");
  assert.match(dlcList, /ewbThresholds\(process\.env\)/);
  assert.match(dlcList, /ewbRequirement\(/);
  assert.match(dlcList, /DLC_PURPOSE_SUB_TYPE/);
  assert.match(dlcList, /status: "GENERATED"/, "a generated bill found by challan or challan number clears the list flag");
  assert.match(dlcList, /const needsEway = !billNo && d\.status !== "CANCELLED" && ewbRequired\(d\)/);
  assert.doesNotMatch(dlcList, /EWAY_BILL_THRESHOLD/);
  assert.match(src("components", "dc", "meta.ts"), /export const EWAY_BILL_THRESHOLD/, "the form's hint constant stays exported");

  const trace = src("app", "(dashboard)", "lots", "trace", "page.tsx");
  assert.match(trace, /const canService = can\(user\.role, "service-calls", "write"\)/);
  assert.match(trace, /focus\.kind !== "LOT" && canService/);
  assert.match(trace, /href=\{`\/service-calls\/new\?serialId=\$\{focus\.id\}`\} label="Log service call"/);
  assert.match(trace, /href=\{`\/service-calls\/contracts\/new\?serialId=\$\{focus\.id\}`\} label="Add AMC"/);
  // Both targets prefill from ?serialId=.
  assert.match(src("app", "(dashboard)", "service-calls", "new", "page.tsx"), /sp\.serialId/);
  assert.match(src("app", "(dashboard)", "service-calls", "contracts", "new", "page.tsx"), /sp\.serialId/);
});
