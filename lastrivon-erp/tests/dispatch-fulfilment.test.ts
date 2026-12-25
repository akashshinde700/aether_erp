import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// Round 3 · B9a dispatchFulfilment: dispatch create / dispatch / cancel rules, the pre-dispatch
// inspection, the sales-order completion rule, delivery-challan SO quantities and lot give-back.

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

const admin: SessionUser = { id: 1, email: "b9a-admin@test", name: "B9a Admin", role: "ADMIN" };
const staff: SessionUser = { id: 2, email: "b9a-staff@test", name: "B9a Staff", role: "STAFF" };
const pe: SessionUser = { id: 3, email: "b9a-pe@test", name: "B9a Engineer", role: "PROJECT_ENGINEER" };

// One database for the file: application modules bind @/lib/db's client on their first import,
// so every test here shares it (each test uses its own parties, items and documents).
let db: TestDb;
before(async () => {
  db = await setupPrismaTestDb();
  const { prisma } = db;
  for (const [code, name, type] of [
    ["1100", "Debtors", "ASSET"], ["1200", "Bank", "ASSET"], ["1300", "Stock", "ASSET"], ["1305", "Input GST", "ASSET"],
    ["2100", "Creditors", "LIABILITY"], ["2210", "Output CGST", "LIABILITY"], ["2220", "Output SGST", "LIABILITY"],
    ["2230", "Output IGST", "LIABILITY"], ["4100", "Sales", "INCOME"], ["5050", "COGS", "EXPENSE"], ["5100", "Purchases", "EXPENSE"],
  ] as const) await prisma.account.create({ data: { code, name, type } });
  await prisma.company.create({ data: { name: "Fulfilment Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
  await prisma.user.create({ data: { id: 1, email: admin.email, name: admin.name, role: "ADMIN", passwordHash: "x" } });
  await prisma.user.create({ data: { id: 2, email: staff.email, name: staff.name, role: "STAFF", passwordHash: "x" } });
  await prisma.user.create({ data: { id: 3, email: pe.email, name: pe.name, role: "PROJECT_ENGINEER", passwordHash: "x" } });
  await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
  await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
});
after(async () => {
  await db?.cleanup();
});

it("dispatch fulfilment: caps, store kinds, stock, ATP, inspection, SO status, cancel guard, DLC quantities, lots", async () => {
  const { prisma } = db;
  {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { postMovement, currentBalance } = await import("../src/lib/stock");
    const { recomputeSalesOrderStatus, invoicesWithUndeliveredQty, salesOrderFulfilment } = await import("../src/lib/fulfilment");
    const { recordDispatchInspection } = await import("../src/server/api/fulfilment");
    const { fulfilmentExt } = await import("../src/server/api/ext/fulfilment");
    const dlc = await import("../src/server/api/deliveryChallans");

    const company = await prisma.company.findFirstOrThrow();
    const cust = await prisma.party.create({ data: { code: "B9A-CUS", name: "Kesar Valley Traders", type: "CUSTOMER", stateCode: 27 } });
    const main = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-MAIN" } });
    const fg = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-FG" } });
    await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Production bay" } });
    const qcHold = await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC hold" } });
    const rej = await prisma.warehouse.create({ data: { code: "WH-REJ", name: "Rejected store" } });
    const pump = await prisma.item.create({ data: { code: "B9A-PUMP", name: "Pump set", type: "FINISHED", gstRate: 18, saleRate: 100, purchaseRate: 40 } });
    const spare = await prisma.item.create({ data: { code: "B9A-SEAL", name: "Seal kit", type: "RAW_MATERIAL", gstRate: 18, saleRate: 20, purchaseRate: 8 } });
    const opening = new Date("2026-12-01T00:00:00.000Z");
    const date = new Date("2026-12-20T00:00:00.000Z");
    await postMovement({ itemId: pump.id, warehouseId: fg.id, date: opening, refType: "OPENING", qtyIn: 100 }, prisma);
    await postMovement({ itemId: pump.id, warehouseId: qcHold.id, date: opening, refType: "OPENING", qtyIn: 10 }, prisma);
    await postMovement({ itemId: spare.id, warehouseId: main.id, date: opening, refType: "OPENING", qtyIn: 50 }, prisma);
    const so = await prisma.salesOrder.create({
      data: { number: "SO-B9A-1", date, partyId: cust.id, status: "CONFIRMED", lines: { create: [{ itemId: pump.id, description: "Pump set", qty: 10, rate: 100 }] } },
      include: { lines: true },
    });
    const dispatchBody = (extra: Record<string, unknown>, qty: number, itemId = pump.id) =>
      ({ partyId: cust.id, date: "2026-12-20", ...extra, lines: [{ itemId, qty }] });

    // ── kind guard: production bay keeps its message; QC hold and rejected stores refuse too ──
    const bay = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-BAY" } });
    rejected(await call(createDoc("dispatch", dispatchBody({ warehouseId: bay.id }, 1), admin)), 422, /production bay/);
    rejected(await call(createDoc("dispatch", dispatchBody({ warehouseId: qcHold.id }, 1), admin)), 422, /QC hold/);
    rejected(await call(createDoc("dispatch", dispatchBody({ warehouseId: rej.id }, 1), admin)), 422, /Rejected store/);

    // ── same-warehouse stock check: seals default to WH-MAIN, pumps to WH-FG ──
    rejected(await call(createDoc("dispatch", dispatchBody({ warehouseId: fg.id }, 5, spare.id), admin)), 409, /Not enough B9A-SEAL in Finished goods: 0 in stock/);
    const sealOnly = ok(await call(createDoc("dispatch", dispatchBody({}, 5, spare.id), admin)));
    ok(await call(runAction("dispatch", sealOnly.id, "cancel", undefined, {}, admin)));

    // ── draft-aware SO cap on the SO-only path; SO line linked ──
    const d1 = ok(await call(createDoc("dispatch", dispatchBody({ salesOrderId: so.id }, 6), admin)));
    rejected(await call(createDoc("dispatch", dispatchBody({ salesOrderId: so.id }, 5), admin)), 422, /on draft challans 6 .*4 left, requested 5/);
    const d1Line = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: d1.id } });
    assert.equal(d1Line.salesOrderLineId, so.lines[0].id, "the SO line is linked on create");
    assert.equal(d1Line.warehouseId, null, "no line warehouse unless one is given");

    // ── ATP: a foreign reservation holds stock in WH-FG ──
    await prisma.stockReservation.create({ data: { itemId: pump.id, warehouseId: fg.id, qty: 97, refType: "MANUAL", refId: 777, status: "ACTIVE" } });
    rejected(await call(createDoc("dispatch", dispatchBody({ salesOrderId: so.id }, 4), admin)), 409, /available to promise/);
    rejected(await call(runAction("dispatch", d1.id, "dispatch", undefined, {}, admin)), 409, /available to promise/);
    await prisma.stockReservation.updateMany({ where: { refType: "MANUAL", refId: 777 }, data: { status: "RELEASED" } });
    // The order's own reservation is not foreign: it is consumed by the dispatch.
    await prisma.stockReservation.create({ data: { itemId: pump.id, warehouseId: fg.id, qty: 6, refType: "SALES_ORDER", refId: so.id, status: "ACTIVE" } });
    ok(await call(runAction("dispatch", d1.id, "dispatch", undefined, {}, admin)));
    const soRes = await prisma.stockReservation.findFirstOrThrow({ where: { refType: "SALES_ORDER", refId: so.id } });
    assert.equal(soRes.status, "CONSUMED");
    assert.equal(Number((await prisma.salesOrderLine.findFirstOrThrow({ where: { id: so.lines[0].id } })).qtyDispatched), 6);
    assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "CONFIRMED", "partial keeps CONFIRMED");

    // ── SO recompute: full dispatch → DISPATCHED; plain SO invoice → COMPLETED; cancel → PROCESSING ──
    const d2 = ok(await call(createDoc("dispatch", dispatchBody({ salesOrderId: so.id }, 4), admin)));
    ok(await call(runAction("dispatch", d2.id, "dispatch", undefined, {}, admin)));
    assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "DISPATCHED");
    const soInv = await prisma.salesInvoice.create({
      data: { number: "INV-B9A-1", date, partyId: cust.id, salesOrderId: so.id, status: "ISSUED", lines: { create: [{ itemId: pump.id, description: "Pump set", qty: 10, rate: 100 }] } },
    });
    assert.equal(await recomputeSalesOrderStatus(prisma, so.id), "COMPLETED");
    const fulfil = await salesOrderFulfilment(so.id, prisma);
    assert.equal(fulfil?.lines[0].state, "COMPLETED");
    assert.equal(fulfil?.lines[0].dispatched, 10);
    ok(await call(runAction("dispatch", d2.id, "cancel", undefined, { reason: "Truck turned back" }, admin)));
    assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "PROCESSING", "partial after COMPLETED");
    assert.equal(Number((await prisma.salesOrderLine.findFirstOrThrow({ where: { id: so.lines[0].id } })).qtyDispatched), 6);

    // ── cancel guard: billed from the challan → 409; shipped against an invoice → cancellable ──
    await prisma.salesInvoice.create({
      data: { number: "INV-B9A-2", date, partyId: cust.id, dispatchId: d1.id, status: "ISSUED", lines: { create: [{ itemId: pump.id, description: "Pump set", qty: 6, rate: 100 }] } },
    });
    rejected(await call(runAction("dispatch", d1.id, "cancel", undefined, {}, admin)), 409, /Dispatch is invoiced — cancel or credit the invoice first/);
    const plainInv = await prisma.salesInvoice.create({
      data: { number: "INV-B9A-3", date, partyId: cust.id, status: "ISSUED", lines: { create: [{ itemId: pump.id, description: "Pump set", qty: 3, rate: 100 }] } },
    });
    const viaInv = ok(await call(createDoc("dispatch", dispatchBody({ invoiceId: plainInv.id }, 3), admin)));
    ok(await call(runAction("dispatch", viaInv.id, "dispatch", undefined, {}, admin)));
    ok(await call(runAction("dispatch", viaInv.id, "cancel", undefined, {}, admin)));
    void soInv;

    // ── service spares billed on an invoice cannot ship again; dispatch/new filter ──
    const spareInv = await prisma.salesInvoice.create({
      data: { number: "INV-B9A-4", date, partyId: cust.id, status: "ISSUED", lines: { create: [{ itemId: spare.id, description: "Seal kit", qty: 2, rate: 20 }] } },
    });
    const svc = await prisma.serviceCall.create({ data: { number: "SVC-B9A-1", partyId: cust.id, issue: "Leaking gland", invoiceId: spareInv.id } });
    await prisma.serviceSparePart.create({ data: { callId: svc.id, itemId: spare.id, qty: 2, isChargeable: true, issuedAt: date, warehouseId: main.id } });
    rejected(await call(createDoc("dispatch", dispatchBody({ invoiceId: spareInv.id }, 1, spare.id), admin)), 400, /already dispatched 2, requested 1/);
    const dlcInv = await prisma.salesInvoice.create({
      data: { number: "INV-B9A-5", date, partyId: cust.id, status: "ISSUED", lines: { create: [{ itemId: pump.id, description: "Pump set", qty: 4, rate: 100 }] } },
    });
    await prisma.deliveryChallan.create({
      data: { number: "DLC-B9A-0", date, partyId: cust.id, challanType: "NON_RETURNABLE", purpose: "SUPPLY", status: "INVOICED", invoiceId: dlcInv.id, lines: { create: [{ description: "Pump set", itemId: pump.id, qty: 4 }] } },
    });
    // IL-dlc-dispatch-double regression: goods a billed delivery challan delivered never ship twice.
    rejected(await call(createDoc("dispatch", dispatchBody({ invoiceId: dlcInv.id }, 1), admin)), 409, /was billed from delivery challan DLC-B9A-0.*nothing is left to dispatch/);
    const open = await invoicesWithUndeliveredQty([plainInv.id, spareInv.id, dlcInv.id], prisma);
    assert.deepEqual([...open], [plainInv.id], "only the invoice with goods left to deliver is offered");

    // ── pre-dispatch inspection (Company.requireDispatchInspection) ──
    await prisma.company.update({ where: { id: company.id }, data: { requireDispatchInspection: true } });
    const insp = ok(await call(createDoc("dispatch", dispatchBody({ salesOrderId: so.id }, 4), admin)));
    assert.ok(insp.qualityCheckId, "a PRE_DISPATCH QC is raised on create");
    rejected(await call(runAction("dispatch", insp.id, "dispatch", undefined, {}, admin)), 409, /not recorded yet/);
    const inspLine = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: insp.id } });
    assert.deepEqual(fulfilmentExt.permission?.("POST", ["dispatch", String(insp.id), "inspection"]), { kind: "module", module: "dispatch", action: "write" });
    assert.equal(fulfilmentExt.permission?.("POST", ["dispatch", "1", "status"]), undefined);
    rejected(await call(recordDispatchInspection(insp.id, { lines: [{ lineId: inspLine.id, accepted: 3, rejected: 1, notes: "Dent" }] }, staff)), 403);
    rejected(await call(recordDispatchInspection(insp.id, { lines: [{ lineId: inspLine.id, accepted: 3, rejected: 2, notes: "Dent" }] }, admin)), 422, /must equal the challan quantity 4/);
    rejected(await call(recordDispatchInspection(insp.id, { lines: [{ lineId: inspLine.id, accepted: 3, rejected: 1 }] }, admin)), 422, /reason/);
    const done = ok(await call(recordDispatchInspection(insp.id, { lines: [{ lineId: inspLine.id, accepted: 3, rejected: 1, notes: "Dented casing" }] }, admin)));
    assert.equal(done.status, "DRAFT");
    const afterInsp = await prisma.dispatchLine.findUniqueOrThrow({ where: { id: inspLine.id } });
    assert.deepEqual([Number(afterInsp.qty), Number(afterInsp.acceptedQty), Number(afterInsp.rejectedQty)], [3, 3, 1]);
    const qc = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: insp.qualityCheckId } });
    assert.equal(qc.result, "FAIL");
    assert.ok(qc.dispositionPostedAt, "the DISPATCH branch stamped the disposition");
    const fgBefore = await currentBalance(pump.id, fg.id, prisma);
    ok(await call(runAction("dispatch", insp.id, "dispatch", undefined, {}, admin)));
    assert.equal(await currentBalance(pump.id, fg.id, prisma), fgBefore - 3, "only the accepted quantity ships");
    const allRej = ok(await call(createDoc("dispatch", dispatchBody({ salesOrderId: so.id }, 1), admin)));
    const allRejLine = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: allRej.id } });
    const gone = ok(await call(recordDispatchInspection(allRej.id, { lines: [{ lineId: allRejLine.id, accepted: 0, rejected: 1, notes: "Cracked" }] }, admin)));
    assert.equal(gone.status, "CANCELLED", "everything rejected cancels the challan");
    await prisma.company.update({ where: { id: company.id }, data: { requireDispatchInspection: false } });

    // ── delivery challans: APPROVAL / SAMPLE against the SO move its dispatched quantity ──
    const soLineQty = async () => Number((await prisma.salesOrderLine.findFirstOrThrow({ where: { id: so.lines[0].id } })).qtyDispatched);
    const base = await soLineQty();
    const approval = await prisma.deliveryChallan.create({
      data: {
        number: "DLC-B9A-1", date, partyId: cust.id, challanType: "RETURNABLE", purpose: "APPROVAL", salesOrderId: so.id, warehouseId: fg.id,
        expectedReturnDate: new Date("2027-01-10T00:00:00.000Z"), lines: { create: [{ description: "Pump set", itemId: pump.id, qty: 1 }] },
      },
      include: { lines: true },
    });
    await prisma.$transaction((tx) => dlc.issueChallanTx(tx, approval.id, admin));
    assert.equal(await soLineQty(), base + 1);
    // 6 + 3 dispatched + 1 on approval = 10 out; INV-B9A-1 bills the order without a delivery link → COMPLETED.
    assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "COMPLETED");
    await prisma.$transaction((tx) => dlc.recordReturnTx(tx, approval.id, { lines: [{ lineId: approval.lines[0].id, qty: 1 }] } as never, admin, "DLR-B9A-1"));
    assert.equal(await soLineQty(), base, "the return gives the quantity back");
    assert.equal((await prisma.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, "PROCESSING");
    const sample = await prisma.deliveryChallan.create({
      data: { number: "DLC-B9A-2", date, partyId: cust.id, challanType: "NON_RETURNABLE", purpose: "SAMPLE", salesOrderId: so.id, warehouseId: fg.id, lines: { create: [{ description: "Pump set", itemId: pump.id, qty: 1 }] } },
    });
    await prisma.$transaction((tx) => dlc.issueChallanTx(tx, sample.id, admin));
    assert.equal(await soLineQty(), base + 1);
    await prisma.$transaction((tx) => dlc.cancelChallanTx(tx, sample.id, "Wrong model", admin));
    assert.equal(await soLineQty(), base, "the cancel gives the quantity back");
    const big = await prisma.deliveryChallan.create({
      data: { number: "DLC-B9A-3", date, partyId: cust.id, challanType: "NON_RETURNABLE", purpose: "SAMPLE", salesOrderId: so.id, warehouseId: fg.id, lines: { create: [{ description: "Pump set", itemId: pump.id, qty: 50 }] } },
    });
    await assert.rejects(prisma.$transaction((tx) => dlc.issueChallanTx(tx, big.id, admin)), /only .* left to deliver/);

    // ── lots: dispatch cancel, DLC cancel and a partial DLR return give allocations back ──
    const lot = await prisma.inventoryLot.create({ data: { lotNo: "LOT-B9A-1", itemId: pump.id, sourceType: "OPENING" } });
    await prisma.lotMovement.create({ data: { itemId: pump.id, lotId: lot.id, warehouseId: fg.id, date: opening, refType: "OPENING", qtyIn: 40 } });
    const netOf = async (refType: string, refId: number) => {
      const rows = await prisma.lotMovement.findMany({ where: { refType, refId, lotId: lot.id } });
      return rows.reduce((s, r) => s + Number(r.qtyOut) - Number(r.qtyIn), 0);
    };
    const lotDc = ok(await call(createDoc("dispatch", dispatchBody({}, 2), admin)));
    ok(await call(runAction("dispatch", lotDc.id, "dispatch", undefined, {}, admin)));
    await prisma.lotMovement.create({ data: { itemId: pump.id, lotId: lot.id, warehouseId: fg.id, date, refType: "DISPATCH", refId: lotDc.id, qtyOut: 2 } });
    ok(await call(runAction("dispatch", lotDc.id, "cancel", undefined, {}, admin)));
    assert.equal(await netOf("DISPATCH", lotDc.id), 0, "dispatch cancel returns the lot allocation");
    const lotDlc = await prisma.deliveryChallan.create({
      data: { number: "DLC-B9A-4", date, partyId: cust.id, challanType: "NON_RETURNABLE", purpose: "SUPPLY", warehouseId: fg.id, lines: { create: [{ description: "Pump set", itemId: pump.id, qty: 2 }] } },
    });
    await prisma.$transaction((tx) => dlc.issueChallanTx(tx, lotDlc.id, admin));
    await prisma.lotMovement.create({ data: { itemId: pump.id, lotId: lot.id, warehouseId: fg.id, date, refType: "DLC", refId: lotDlc.id, qtyOut: 2 } });
    await prisma.$transaction((tx) => dlc.cancelChallanTx(tx, lotDlc.id, "Customer cancelled", admin));
    assert.equal(await netOf("DLC", lotDlc.id), 0, "DLC cancel returns the lot allocation");
    const repair = await prisma.deliveryChallan.create({
      data: {
        number: "DLC-B9A-5", date, partyId: cust.id, challanType: "RETURNABLE", purpose: "REPAIR", warehouseId: fg.id,
        expectedReturnDate: new Date("2027-01-10T00:00:00.000Z"), lines: { create: [{ description: "Pump set", itemId: pump.id, qty: 5 }] },
      },
      include: { lines: true },
    });
    await prisma.$transaction((tx) => dlc.issueChallanTx(tx, repair.id, admin));
    await prisma.lotMovement.create({ data: { itemId: pump.id, lotId: lot.id, warehouseId: fg.id, date, refType: "DLC", refId: repair.id, qtyOut: 5 } });
    await assert.rejects(
      prisma.$transaction((tx) => dlc.recordReturnTx(tx, repair.id, { lines: [{ lineId: repair.lines[0].id, qty: 2 }] } as never, pe, "DLR-B9A-2")),
      /Lots are allocated to DLC-B9A-5 — return them at \/lots\/allocate\?refType=DLC&refId=/,
    );
    await prisma.$transaction((tx) => dlc.recordReturnTx(tx, repair.id, { lines: [{ lineId: repair.lines[0].id, qty: 2 }] } as never, admin, "DLR-B9A-3"));
    assert.equal(await netOf("DLC", repair.id), 3, "a partial return gives back only what came back");
  }
});

it("dispatch fulfilment review: mixed billing, reservation give-back, order lines, back orders, store re-check, quality-screen decisions, routes", async () => {
  const { prisma } = db;
  {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { postMovement, currentBalance } = await import("../src/lib/stock");
    const { salesOrderFulfilment, invoicesWithUndeliveredQty, undeliveredInvoiceQty, dispatchableInvoiceQty } = await import("../src/lib/fulfilment");
    const { recordDispatchInspection } = await import("../src/server/api/fulfilment");
    const { fulfilmentExt } = await import("../src/server/api/ext/fulfilment");
    const dlc = await import("../src/server/api/deliveryChallans");

    const company = await prisma.company.findFirstOrThrow();
    await prisma.company.update({ where: { id: company.id }, data: { requireDispatchInspection: false } });
    const cust = await prisma.party.create({ data: { code: "B9R-CUS", name: "Godavari Pump House", type: "CUSTOMER", stateCode: 27 } });
    const fg = await prisma.warehouse.findFirstOrThrow({ where: { code: "WH-FG" } });
    const dock = await prisma.warehouse.create({ data: { code: "WH-DOCK", name: "Dock store" } });
    const valve = await prisma.item.create({ data: { code: "B9R-VALVE", name: "Gate valve", type: "FINISHED", gstRate: 18, saleRate: 50, purchaseRate: 20 } });
    const opening = new Date("2026-12-01T00:00:00.000Z");
    const date = new Date("2026-12-20T00:00:00.000Z");
    await postMovement({ itemId: valve.id, warehouseId: fg.id, date: opening, refType: "OPENING", qtyIn: 300 }, prisma);
    await postMovement({ itemId: valve.id, warehouseId: dock.id, date: opening, refType: "OPENING", qtyIn: 10 }, prisma);
    const order = (number: string, qtys: number[]) =>
      prisma.salesOrder.create({
        data: { number, date, partyId: cust.id, status: "CONFIRMED", lines: { create: qtys.map((qty) => ({ itemId: valve.id, description: "Gate valve", qty, rate: 50 })) } },
        include: { lines: { orderBy: { id: "asc" } } },
      });
    const body = (extra: Record<string, unknown>, lines: Record<string, unknown>[]) => ({ partyId: cust.id, date: "2026-12-20", ...extra, lines });
    const v = (qty: number, extra: Record<string, unknown> = {}) => ({ itemId: valve.id, qty, ...extra });
    const create = async (extra: Record<string, unknown>, lines: Record<string, unknown>[]) => ok(await call(createDoc("dispatch", body(extra, lines), admin)));
    const ship = async (id: number) => ok(await call(runAction("dispatch", id, "dispatch", undefined, {}, admin)));
    const statusOf = async (id: number) => (await prisma.salesOrder.findUniqueOrThrow({ where: { id } })).status;

    // ── completion: invoice-first, every shipment against the order's invoice → COMPLETED ──
    const soA = await order("SO-B9R-A", [10]);
    const invA = await prisma.salesInvoice.create({
      data: { number: "INV-B9R-A", date, partyId: cust.id, salesOrderId: soA.id, status: "ISSUED", lines: { create: [{ itemId: valve.id, description: "Gate valve", qty: 10, rate: 50 }] } },
    });
    const againstInv = await create({ invoiceId: invA.id }, [v(6)]);
    assert.equal(againstInv.qualityCheckId, undefined, "flag off: no pre-dispatch QC is raised");
    assert.equal(await prisma.qualityCheck.count({ where: { dispatchId: againstInv.id } }), 0);
    await ship(againstInv.id);
    assert.equal(await statusOf(soA.id), "CONFIRMED");
    await ship((await create({ invoiceId: invA.id }, [v(4)])).id);
    assert.equal(await statusOf(soA.id), "COMPLETED");
    const fA = await salesOrderFulfilment(soA.id, prisma);
    assert.deepEqual([fA?.lines[0].invoiced, fA?.lines[0].invoicedDelivered, fA?.lines[0].state], [10, 10, "COMPLETED"]);
    // Round-2 pin (inventory-valuation): an invoice that tracks its deliveries counts only what was
    // shipped against it, so part against the invoice + part SO-only stays DISPATCHED.
    const soM = await order("SO-B9R-M", [5]);
    const invM = await prisma.salesInvoice.create({
      data: { number: "INV-B9R-M", date, partyId: cust.id, salesOrderId: soM.id, status: "ISSUED", lines: { create: [{ itemId: valve.id, description: "Gate valve", qty: 5, rate: 50 }] } },
    });
    await ship((await create({ invoiceId: invM.id }, [v(3)])).id);
    await ship((await create({ salesOrderId: soM.id }, [v(2)])).id);
    assert.equal(await statusOf(soM.id), "DISPATCHED");
    const fM = await salesOrderFulfilment(soM.id, prisma);
    assert.deepEqual([fM?.lines[0].invoiced, fM?.lines[0].invoicedDelivered, fM?.lines[0].state], [5, 3, "DISPATCHED"]);
    // dispatch/new: 2 of INV-B9R-M never shipped against it, but its order has nothing left to ship.
    assert.equal((await undeliveredInvoiceQty([invM.id], prisma)).get(invM.id)?.get(valve.id), 2);
    assert.equal((await dispatchableInvoiceQty([invM.id], prisma)).has(invM.id), false, "an invoice whose order is shipped in full is not offered");
    const soP = await order("SO-B9R-P", [4]);
    const invP = await prisma.salesInvoice.create({
      data: { number: "INV-B9R-P", date, partyId: cust.id, salesOrderId: soP.id, status: "ISSUED", lines: { create: [{ itemId: valve.id, description: "Gate valve", qty: 4, rate: 50 }] } },
    });
    assert.equal((await dispatchableInvoiceQty([invP.id], prisma)).get(invP.id)?.get(valve.id), 4);
    await ship((await create({ salesOrderId: soP.id }, [v(1)])).id);
    assert.equal((await dispatchableInvoiceQty([invP.id], prisma)).get(invP.id)?.get(valve.id), 3, "capped by what the order has left");
    // An invoice without the order link counts only up to what this order's challans carried.
    const soB = await order("SO-B9R-B", [5]);
    const soC = await order("SO-B9R-C", [5]);
    const shared = await prisma.salesInvoice.create({
      data: { number: "INV-B9R-S", date, partyId: cust.id, status: "ISSUED", lines: { create: [{ itemId: valve.id, description: "Gate valve", qty: 5, rate: 50 }] } },
    });
    await ship((await create({ invoiceId: shared.id, salesOrderId: soB.id }, [v(5)])).id);
    assert.equal(await statusOf(soB.id), "COMPLETED", "shipped against INV-B9R-S, which covers it");
    await ship((await create({ salesOrderId: soC.id }, [v(5)])).id);
    assert.equal(await statusOf(soC.id), "DISPATCHED", "INV-B9R-S belongs to another order's shipment");

    // ── service items never ship: refused on a challan, and an invoice's service lines are never "to deliver" ──
    const svc = await prisma.item.create({ data: { code: "B9R-SVC", name: "Site commissioning", type: "SERVICE", gstRate: 18, saleRate: 500 } });
    rejected(await call(createDoc("dispatch", body({}, [{ itemId: svc.id, qty: 1 }]), admin)), 422, /B9R-SVC is a service — only goods move on a dispatch challan/);
    const mixedInv = await prisma.salesInvoice.create({
      data: {
        number: "INV-B9R-V", date, partyId: cust.id, status: "ISSUED",
        lines: { create: [{ itemId: valve.id, description: "Gate valve", qty: 2, rate: 50 }, { itemId: svc.id, description: "Site commissioning", qty: 1, rate: 500 }] },
      },
    });
    assert.deepEqual([...(await invoicesWithUndeliveredQty([mixedInv.id], prisma))], [mixedInv.id]);
    await ship((await create({ invoiceId: mixedInv.id }, [v(2)])).id);
    assert.deepEqual([...(await invoicesWithUndeliveredQty([mixedInv.id], prisma))], [], "goods delivered: the service line keeps nothing open");

    // ── cancel gives back exactly the reservation share its dispatch consumed ──
    const soR = await order("SO-B9R-R", [10]);
    const resv = await prisma.stockReservation.create({ data: { itemId: valve.id, warehouseId: fg.id, qty: 5, refType: "SALES_ORDER", refId: soR.id, status: "ACTIVE" } });
    const resOf = async () => {
      const r = await prisma.stockReservation.findUniqueOrThrow({ where: { id: resv.id } });
      return [r.status, Number(r.consumedQty)];
    };
    const part = await create({ salesOrderId: soR.id }, [v(3)]);
    await ship(part.id);
    assert.deepEqual(await resOf(), ["ACTIVE", 3]);
    const rest = await create({ salesOrderId: soR.id }, [v(4)]);
    await ship(rest.id);
    assert.deepEqual(await resOf(), ["CONSUMED", 5]);
    rejected(await call(runAction("dispatch", rest.id, "cancel", undefined, { reason: "x".repeat(501) }, admin)), 422, /500 characters/);
    rejected(await call(runAction("dispatch", rest.id, "cancel", undefined, { reason: 42 }, admin)), 422, /as text/);
    ok(await call(runAction("dispatch", rest.id, "cancel", undefined, { reason: "Wrong delivery address" }, admin)));
    assert.deepEqual(await resOf(), ["ACTIVE", 3], "only the 2 this dispatch consumed are held again");
    ok(await call(runAction("dispatch", part.id, "cancel", undefined, {}, admin)));
    assert.deepEqual(await resOf(), ["ACTIVE", 0]);
    const cancelRow = await prisma.auditLog.findFirstOrThrow({ where: { entity: "DispatchChallan", entityId: part.id, action: "CANCEL" } });
    assert.deepEqual(JSON.parse(cancelRow.details ?? "{}").reservationsRestored, [[resv.id, 3]]);
    // A closed order keeps its holds released: nothing is held again.
    const late = await create({ salesOrderId: soR.id }, [v(2)]);
    await ship(late.id);
    await prisma.salesOrder.update({ where: { id: soR.id }, data: { status: "COMPLETED", closedAt: new Date() } });
    await prisma.stockReservation.update({ where: { id: resv.id }, data: { status: "RELEASED" } });
    ok(await call(runAction("dispatch", late.id, "cancel", undefined, {}, admin)));
    assert.deepEqual(await resOf(), ["RELEASED", 2]);

    // ── order lines: several lines of one item must be named; a named line is capped and moved ──
    const soL = await order("SO-B9R-L", [3, 2]);
    const [lineOne, lineTwo] = soL.lines;
    rejected(await call(createDoc("dispatch", body({ salesOrderId: soL.id }, [v(2)]), admin)), 422, /SO-B9R-L has 2 lines for B9R-VALVE — choose the order line for dispatch line 1/);
    rejected(await call(createDoc("dispatch", body({}, [v(1, { salesOrderLineId: lineTwo.id })]), admin)), 422, /Line 1: an order line is given but the challan has no sales order/);
    rejected(await call(createDoc("dispatch", body({ salesOrderId: soL.id }, [v(1, { salesOrderLineId: soA.lines[0].id })]), admin)), 422, /is not on sales order SO-B9R-L/);
    rejected(await call(createDoc("dispatch", body({ salesOrderId: soL.id }, [v(3, { salesOrderLineId: lineTwo.id })]), admin)), 422, /exceeds order line #\d+ of SO-B9R-L .*2 left, requested 3/);
    const named = await create({ salesOrderId: soL.id }, [v(2, { salesOrderLineId: lineTwo.id })]);
    assert.equal((await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: named.id } })).salesOrderLineId, lineTwo.id);
    await ship(named.id);
    const lineQty = async (id: number) => Number((await prisma.salesOrderLine.findUniqueOrThrow({ where: { id } })).qtyDispatched);
    assert.deepEqual([await lineQty(lineOne.id), await lineQty(lineTwo.id)], [0, 2]);
    const fL = await salesOrderFulfilment(soL.id, prisma);
    assert.deepEqual(fL?.lines.map((l) => l.state), ["PENDING", "DISPATCHED"]);

    // ── back orders follow delivery-challan quantities on the order ──
    const soK = await order("SO-B9R-K", [5]);
    await ship((await create({ salesOrderId: soK.id }, [v(2)])).id);
    const backOrder = async () => {
      const bo = await prisma.backOrder.findFirstOrThrow({ where: { salesOrderId: soK.id } });
      return [bo.status, Number(bo.qtyShipped), Number(bo.qtyShort)];
    };
    assert.deepEqual(await backOrder(), ["OPEN", 2, 3]);
    const approval = await prisma.deliveryChallan.create({
      data: {
        number: "DLC-B9R-1", date, partyId: cust.id, challanType: "RETURNABLE", purpose: "APPROVAL", salesOrderId: soK.id, warehouseId: fg.id,
        expectedReturnDate: new Date("2027-01-10T00:00:00.000Z"), lines: { create: [{ description: "Gate valve", itemId: valve.id, qty: 1 }] },
      },
      include: { lines: true },
    });
    await prisma.$transaction((tx) => dlc.issueChallanTx(tx, approval.id, admin));
    assert.deepEqual(await backOrder(), ["OPEN", 3, 2], "the approval challan ships against the back order");
    await prisma.$transaction((tx) => dlc.recordReturnTx(tx, approval.id, { lines: [{ lineId: approval.lines[0].id, qty: 1 }] } as never, admin, "DLR-B9R-1"));
    assert.deepEqual(await backOrder(), ["OPEN", 2, 3], "the return puts it back");
    const sample = await prisma.deliveryChallan.create({
      data: { number: "DLC-B9R-2", date, partyId: cust.id, challanType: "NON_RETURNABLE", purpose: "SAMPLE", salesOrderId: soK.id, warehouseId: fg.id, lines: { create: [{ description: "Gate valve", itemId: valve.id, qty: 3 }] } },
    });
    await prisma.$transaction((tx) => dlc.issueChallanTx(tx, sample.id, admin));
    assert.deepEqual(await backOrder(), ["FULFILLED", 5, 0]);
    assert.equal(await statusOf(soK.id), "DISPATCHED");
    const over = await prisma.deliveryChallan.create({
      data: { number: "DLC-B9R-3", date, partyId: cust.id, challanType: "NON_RETURNABLE", purpose: "SAMPLE", salesOrderId: soK.id, warehouseId: fg.id, lines: { create: [{ description: "Gate valve", itemId: valve.id, qty: 1 }] } },
    });
    await assert.rejects(prisma.$transaction((tx) => dlc.issueChallanTx(tx, over.id, admin)), /only 0 left to deliver — reduce the quantity, or send goods beyond the order on a challan without the sales-order link/);

    // ── dispatch re-checks the store: kind changed or store deactivated since the draft ──
    const kindDraft = await create({ warehouseId: dock.id }, [v(2)]);
    await prisma.warehouse.update({ where: { id: dock.id }, data: { kind: "QC_HOLD" } });
    rejected(await call(runAction("dispatch", kindDraft.id, "dispatch", undefined, {}, admin)), 422, /cannot be dispatched from Dock store \(QC hold\)/);
    await prisma.warehouse.update({ where: { id: dock.id }, data: { kind: "STORE" } });
    const lineDraft = await create({}, [v(1, { warehouseId: dock.id })]);
    await prisma.warehouse.update({ where: { id: dock.id }, data: { isActive: false } });
    rejected(await call(runAction("dispatch", lineDraft.id, "dispatch", undefined, {}, admin)), 409, /Line 1: its dispatch warehouse is missing or inactive/);
    await prisma.warehouse.update({ where: { id: dock.id }, data: { isActive: true } });
    assert.equal(await currentBalance(valve.id, dock.id, prisma), 10, "nothing left the re-checked store");

    // ── pre-dispatch inspection decided on the quality screen (DISPATCH branch, posted lazily) ──
    const soQ = await order("SO-B9R-Q", [20]);
    const early = await create({ salesOrderId: soQ.id }, [v(4)]);
    await prisma.company.update({ where: { id: company.id }, data: { requireDispatchInspection: true } });
    const lazy = await call(runAction("dispatch", early.id, "dispatch", undefined, {}, admin));
    rejected(lazy, 409, /needs its pre-dispatch inspection first/);
    assert.equal(lazy.body.qualityCheckIds?.length, 1, "a draft from before the switch gets its QC now");
    rejected(await call(runAction("dispatch", early.id, "dispatch", undefined, {}, admin)), 409, /not recorded yet/);
    const decide = (id: number, accepted: number, rejectedQty: number) =>
      prisma.qualityCheck.update({
        where: { id },
        data: { result: rejectedQty > 0 ? "FAIL" : "PASS", inspectedQty: accepted + rejectedQty, acceptedQty: accepted, rejectedQty, decidedAt: new Date(), decidedById: admin.id },
      });
    await decide(lazy.body.qualityCheckIds[0], 3, 1);
    const fgBefore = await currentBalance(valve.id, fg.id, prisma);
    await ship(early.id);
    assert.equal(await currentBalance(valve.id, fg.id, prisma), fgBefore - 3, "a single-line partial ships the accepted quantity");
    const earlyLine = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: early.id } });
    assert.deepEqual([Number(earlyLine.qty), Number(earlyLine.acceptedQty), Number(earlyLine.rejectedQty)], [3, 3, 1]);
    assert.ok((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: lazy.body.qualityCheckIds[0] } })).dispositionPostedAt);
    const multi = await create({ salesOrderId: soQ.id }, [v(2), v(3)]);
    assert.ok(multi.qualityCheckId, "flag on: the QC is raised on create");
    await decide(multi.qualityCheckId, 4, 1);
    rejected(await call(runAction("dispatch", multi.id, "dispatch", undefined, {}, admin)), 409, /Record the per-line accepted \/ rejected split/);
    const multiLines = await prisma.dispatchLine.findMany({ where: { challanId: multi.id }, orderBy: { id: "asc" } });
    rejected(await call(recordDispatchInspection(multi.id, { lines: [{ lineId: multiLines[0].id, accepted: 2, rejected: 0 }, { lineId: multiLines[1].id, accepted: 3, rejected: 0 }] }, admin)), 422, /must add up to that/);
    ok(await call(recordDispatchInspection(multi.id, { lines: [{ lineId: multiLines[0].id, accepted: 2, rejected: 0 }, { lineId: multiLines[1].id, accepted: 2, rejected: 1, notes: "Scored seat" }] }, admin)));
    await ship(multi.id);
    assert.equal(await lineQty(soQ.lines[0].id), 7, "3 + 4 accepted shipped against the order");
    const allBad = await create({ salesOrderId: soQ.id }, [v(1)]);
    await decide(allBad.qualityCheckId, 0, 1);
    rejected(await call(runAction("dispatch", allBad.id, "dispatch", undefined, {}, admin)), 409, /was rejected at pre-dispatch inspection .* and is cancelled/);
    assert.equal((await prisma.dispatchChallan.findUniqueOrThrow({ where: { id: allBad.id } })).status, "CANCELLED");
    assert.equal(await lineQty(soQ.lines[0].id), 7);
    // A result recorded without quantities (PASS = everything inspected accepted) still takes the split.
    const bare = await create({ salesOrderId: soQ.id }, [v(2)]);
    await prisma.qualityCheck.update({ where: { id: bare.qualityCheckId }, data: { result: "PASS", decidedAt: new Date(), decidedById: admin.id } });
    const bareLine = await prisma.dispatchLine.findFirstOrThrow({ where: { challanId: bare.id } });
    ok(await call(recordDispatchInspection(bare.id, { lines: [{ lineId: bareLine.id, accepted: 2, rejected: 0 }] }, admin)));
    await ship(bare.id);
    assert.equal(await lineQty(soQ.lines[0].id), 9);
    await prisma.company.update({ where: { id: company.id }, data: { requireDispatchInspection: false } });

    // ── fulfilment: QC-approved through the production batch of the order's work order ──
    const jc = await prisma.jobcard.create({
      data: { number: "JC-B9R-1", date, itemId: valve.id, itemDescription: "Gate valve", qtyOrdered: 20, qtyProduced: 6, status: "IN_PROGRESS", salesOrderLineId: soQ.lines[0].id },
    });
    const batch = await prisma.productionBatch.create({ data: { number: "PB-B9R-1", date, jobcardId: jc.id, itemId: valve.id, qtyPlanned: 6 } });
    await prisma.qualityCheck.create({
      data: { number: "QC-B9R-F1", date, refType: "PRODUCTION", refNo: batch.number, productionBatchId: batch.id, stage: "FINAL", result: "PASS", inspectedQty: 6, acceptedQty: 5 },
    });
    const fQ = await salesOrderFulfilment(soQ.id, prisma);
    assert.deepEqual([fQ?.lines[0].produced, fQ?.lines[0].qcApproved, fQ?.lines[0].dispatched], [6, 5, 9]);

    // ── routes: declared permissions and the GET handlers ──
    assert.deepEqual(fulfilmentExt.permission?.("GET", ["sales-orders", String(soA.id), "fulfilment"]), { kind: "module", module: "sales-orders", action: "read" });
    assert.deepEqual(fulfilmentExt.permission?.("GET", ["dispatch", String(multi.id), "inspection"]), { kind: "module", module: "dispatch", action: "read" });
    assert.equal(fulfilmentExt.permission?.("PUT", ["dispatch", String(multi.id), "inspection"]), undefined);
    assert.equal(fulfilmentExt.permission?.("GET", ["sales-orders", String(soA.id)]), undefined, "the built-in sales-order routes are untouched");
    const viaRoute = ok(await call(fulfilmentExt.get!({} as never, ["sales-orders", String(soA.id), "fulfilment"], admin)));
    assert.equal(viaRoute.totals.invoiced, 10);
    rejected(await call(fulfilmentExt.get!({} as never, ["sales-orders", "999999", "fulfilment"], admin)), 404);
    const inspView = ok(await call(fulfilmentExt.get!({} as never, ["dispatch", String(multi.id), "inspection"], admin)));
    assert.deepEqual(inspView.lines.map((l: Json) => [l.acceptedQty, l.rejectedQty]), [[2, 0], [2, 1]]);
  }
});
